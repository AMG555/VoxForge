import React, { useState, useEffect, useRef } from 'react';
import {
  Mic,
  Square,
  Sparkles,
  Copy,
  Check,
  Trash2,
  X,
  Keyboard,
  Activity,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ArrowRight,
} from 'lucide-react';
import { api, isAbortError } from '../../services/api';
import { normalizeDetectedLanguageCode } from '../../services/languageDetector';
import { AudioProcessor } from '../../services/audioProcessor';

interface DictationBarProps {
  isOpen: boolean;
  onClose: () => void;
  onOpen?: () => void;
  onSendToVoiceLab?: (text: string) => void;
}

export const DictationBar: React.FC<DictationBarProps> = ({
  isOpen,
  onClose,
  onOpen,
  onSendToVoiceLab,
}) => {
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordingDurationSec, setRecordingDurationSec] = useState<number>(0);
  const [rmsLevel, setRmsLevel] = useState<number>(0);
  const [rawTranscript, setRawTranscript] = useState<string>('');
  const [refinedTranscript, setRefinedTranscript] = useState<string>('');
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [statusTone, setStatusTone] = useState<'idle' | 'info' | 'busy' | 'success' | 'error'>('idle');
  const [copied, setCopied] = useState<boolean>(false);

  // Refinement settings
  const [removeFillers, setRemoveFillers] = useState<boolean>(true);
  const [fixRepetitions, setFixRepetitions] = useState<boolean>(true);
  const [removedCount, setRemovedCount] = useState<number>(0);
  const [aecEnabled, setAecEnabled] = useState<boolean>(true);

  // Audio Recording Refs
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const recognitionRef = useRef<any>(null);
  const liveSpeechTextRef = useRef<string>('');
  const transcriptLanguageRef = useRef<string | undefined>(undefined);
  const requestAbortRef = useRef<AbortController | null>(null);

  const isMountedRef = useRef<boolean>(true);

  const updateStatus = (
    message: string,
    tone: 'idle' | 'info' | 'busy' | 'success' | 'error' = 'info'
  ) => {
    if (!isMountedRef.current) return;
    setStatusMessage(message);
    setStatusTone(message ? tone : 'idle');
  };

  // Latest state/handlers for the global hotkey listener, which is registered once.
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;
  const startRecordingRef = useRef<() => void>(() => {});
  const stopRecordingRef = useRef<() => void>(() => {});

  // Stop recording and cancel in-flight work if the bar closes.
  useEffect(() => {
    if (!isOpen) {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      if (isRecording) {
        stopRecording();
      }
    }
  }, [isOpen, isRecording]);

  // Global hotkey listener. Ctrl+Shift+D opens the bar when it is closed, and
  // toggles recording only while the bar is actually open, so a hidden bar can no
  // longer record invisibly. Registered once (deps `[]`): it reads the latest state
  // through refs. It must never depend on `isRecording`/`isOpen`, because a dependency
  // change re-runs the effect cleanup the instant recording starts and would stop the
  // MediaRecorder we just started.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Toggle dictation with Ctrl+Shift+D
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') {
        e.preventDefault();
        if (!isOpenRef.current) {
          onOpenRef.current?.();
          return;
        }
        if (isRecordingRef.current) {
          stopRecordingRef.current();
        } else {
          startRecordingRef.current();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Tear down the recorder, timer, animation frame and audio context only on unmount.
  // Running this cleanup on ordinary state changes would abort an in-flight recording.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort?.();
        } catch (err) {
          console.warn('Failed to abort dictation recognition during teardown', err);
        }
        recognitionRef.current = null;
      }
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stream.getTracks().forEach((t) => t.stop());
          mediaRecorderRef.current.stop();
        } catch (err) {
          console.warn('Failed to stop dictation recorder during teardown', err);
        }
      }
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch((err) => console.warn('Failed to close dictation audio context', err));
      }
    };
  }, []);

  const startRecording = async () => {
    try {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      transcriptLanguageRef.current = undefined;
      updateStatus('Accessing studio microphone...', 'busy');
      audioChunksRef.current = [];
      liveSpeechTextRef.current = '';

      if (!navigator.mediaDevices?.getUserMedia) {
        updateStatus('Microphone API unavailable in this environment.', 'error');
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: aecEnabled,
          noiseSuppression: true,
        },
      });

      // Start Web Speech API live recognizer alongside recording as a zero-Python fallback
      const SpeechRec =
        (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (SpeechRec) {
        try {
          const rec = new SpeechRec();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang =
            (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
          let finalized = '';
          rec.onresult = (evt: any) => {
            let interim = '';
            for (let i = evt.resultIndex; i < evt.results.length; i++) {
              const seg = evt.results[i][0]?.transcript || '';
              if (evt.results[i].isFinal) {
                finalized = `${finalized} ${seg}`.trim();
              } else {
                interim = `${interim} ${seg}`.trim();
              }
            }
            const combined = `${finalized} ${interim}`.trim();
            liveSpeechTextRef.current = combined;
            if (isMountedRef.current && combined) {
              setRefinedTranscript(combined);
            }
          };
          rec.onerror = (evt: any) => {
            console.warn('Dictation browser speech recognition error:', evt?.error || evt);
            updateStatus('Browser live speech hit an error — server transcription will be used.', 'info');
          };
          rec.start();
          recognitionRef.current = rec;
        } catch (err) {
          console.warn('Dictation browser speech recognition could not start:', err);
          recognitionRef.current = null;
        }
      }

      // Set up WebAudio analyser for live RMS waveform meter
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const audioCtx = new AudioCtx();
      audioContextRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const updateLevel = () => {
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        const avg = sum / dataArray.length;
        setRmsLevel(Math.min(100, Math.round((avg / 128) * 100)));
        animFrameRef.current = requestAnimationFrame(updateLevel);
      };
      updateLevel();

      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
        stream.getTracks().forEach((t) => t.stop());
        if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
          audioContextRef.current
            .close()
            .catch((err) => console.warn('Failed to close dictation audio context', err));
        }
        setRmsLevel(0);
        await processRecordedAudio();
      };

      mediaRecorder.start(250);
      setIsRecording(true);
      setRecordingDurationSec(0);
      updateStatus('Listening & recording speech...', 'busy');

      timerIntervalRef.current = setInterval(() => {
        setRecordingDurationSec((prev) => prev + 0.1);
      }, 100);
    } catch (err: any) {
      console.error('Microphone error:', err);
      updateStatus(`Microphone error: ${err.message || 'Permission denied'}`, 'error');
      setIsRecording(false);
    }
  };

  const stopRecording = () => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch (e) {
        console.warn('Failed to stop dictation recognition', e);
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  // Publish the handlers for the once-registered global hotkey listener.
  startRecordingRef.current = startRecording;
  stopRecordingRef.current = stopRecording;

  const applyRefinement = async (draftText: string, signal?: AbortSignal) => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    updateStatus('Cleaning verbal fillers & loops...', 'busy');
    const detectedLanguage = transcriptLanguageRef.current;
    const refinement = await api.refineText(trimmed, {
      remove_fillers: removeFillers,
      fix_repetitions: fixRepetitions,
      punctuation_pass: true,
      language:
        detectedLanguage && detectedLanguage !== 'AUTO' ? detectedLanguage : undefined,
      signal,
    });
    if (signal?.aborted || !isMountedRef.current) return;
    setRefinedTranscript(refinement.refined_text);
    setRemovedCount((refinement.removed_fillers || 0) + (refinement.cleaned_repetitions || 0));
    updateStatus('Refinement complete! Copy or click "Send to Voice Lab".', 'success');
  };

  const handleManualRefine = async () => {
    const current = refinedTranscript || rawTranscript;
    if (!current.trim() || isProcessing) return;
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    try {
      setIsProcessing(true);
      await applyRefinement(current, controller.signal);
    } catch (err: any) {
      if (isAbortError(err) || controller.signal.aborted || !isMountedRef.current) return;
      updateStatus(`Refinement error: ${err?.message || 'Failed to clean text'}`, 'error');
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
      if (isMountedRef.current) {
        setIsProcessing(false);
      }
    }
  };

  const processRecordedAudio = async () => {
    if (audioChunksRef.current.length === 0) return;
    if (!isOpenRef.current) return;

    const controller = new AbortController();
    requestAbortRef.current?.abort();
    requestAbortRef.current = controller;

    try {
      setIsProcessing(true);
      updateStatus('Transcribing speech...', 'busy');
      const rawBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });

      let text = '';
      let serverError: string | null = null;
      try {
        const preprocessed = await AudioProcessor.preprocessForCloning(rawBlob);
        if (controller.signal.aborted) return;
        const transcription = await api.transcribeAudio(
          preprocessed.wavBase64,
          'whisper-base',
          undefined,
          { signal: controller.signal }
        );
        if (controller.signal.aborted || !isMountedRef.current) return;
        const source = transcription.source;
        if (source === 'local-mock-fallback') {
          console.warn('Dictation server transcription fell back to local mock (sidecar offline).');
          serverError = 'Neural Whisper sidecar is offline';
        } else if (transcription.text?.trim()) {
          text = transcription.text.trim();
          const normalizedLanguage = normalizeDetectedLanguageCode(transcription.language);
          if (normalizedLanguage && normalizedLanguage !== 'AUTO') {
            transcriptLanguageRef.current = normalizedLanguage;
          }
        }
      } catch (err: any) {
        if (isAbortError(err) || controller.signal.aborted) return;
        console.warn('Dictation server transcription failed:', err);
        serverError = err?.message || 'server transcription failed';
      }

      if (controller.signal.aborted || !isMountedRef.current) return;

      if (!text) {
        text = liveSpeechTextRef.current.trim();
      }

      setRawTranscript(text);

      if (!text) {
        updateStatus(
          serverError
            ? `Transcription failed (${serverError}). Browser live speech captured no words — type below or start the neural sidecar.`
            : 'No speech detected. Try again or type your draft below.',
          'error'
        );
        return;
      }

      await applyRefinement(text, controller.signal);
      if (controller.signal.aborted || !isMountedRef.current) return;
      if (serverError) {
        updateStatus(
          `Refined from browser live draft — server transcription failed: ${serverError}.`,
          'info'
        );
      }
    } catch (err: any) {
      if (isAbortError(err) || controller.signal.aborted || !isMountedRef.current) return;
      console.error('Dictation processing error:', err);
      updateStatus(`Error: ${err.message || 'Processing failed'}`, 'error');
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
      if (isMountedRef.current) {
        setIsProcessing(false);
      }
    }
  };

  const handleCopy = async () => {
    const textToCopy = refinedTranscript || rawTranscript;
    if (!textToCopy) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(textToCopy);
      if (!isMountedRef.current) return;
      setCopied(true);
      setTimeout(() => {
        if (isMountedRef.current) setCopied(false);
      }, 2000);
    } catch (err: any) {
      console.warn('Dictation copy failed:', err);
      updateStatus(
        `Copy failed: ${err?.message || 'clipboard unavailable'}. Select the text and copy manually.`,
        'error'
      );
    }
  };

  const handleClear = () => {
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    setRawTranscript('');
    setRefinedTranscript('');
    setRemovedCount(0);
    transcriptLanguageRef.current = undefined;
    setIsProcessing(false);
    updateStatus('', 'idle');
  };

  const handleClose = () => {
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    if (isRecording) {
      stopRecording();
    }
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 w-full max-w-2xl px-4 animate-in fade-in slide-in-from-bottom-4 duration-200">
      <div className="bg-surface backdrop-blur-md border border-line rounded-2xl shadow-2xl p-5 text-content">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-line">
          <div className="flex items-center space-x-2.5">
            <div className={`p-1.5 rounded-lg ${isRecording ? 'bg-danger/20 text-danger animate-pulse' : 'bg-brand/10 text-brand'}`}>
              <Mic className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-xs font-bold tracking-wider text-content">
                  VOXFORGE DICTATION & PUSH-TO-TALK
                </h3>
                  <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-elevated text-content-secondary border border-line flex items-center space-x-1">
                  <Keyboard className="w-2.5 h-2.5" />
                  <span>Ctrl+Shift+D</span>
                </span>
              </div>
                <p className="text-2xs text-content-secondary font-mono">
                Speak into mic -&gt; clean verbal fillers -&gt; copy or send into Voice Lab
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close dictation"
            className="text-content-secondary hover:text-content p-1 rounded-lg hover:bg-elevated transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Live Audio Monitor & Controls */}
        <div className="mt-4 flex items-center justify-between bg-app px-4 py-3 rounded-xl border border-line">
          <div className="flex items-center space-x-4">
            <button
              onClick={isRecording ? stopRecording : startRecording}
              disabled={isProcessing}
              className={`flex items-center space-x-2 px-4 py-2 rounded-xl text-xs font-bold transition-all shadow-lg ${
                isRecording
                  ? 'bg-danger hover:bg-danger text-content animate-pulse'
                  : 'bg-brand hover:bg-brand text-ink-1000'
              }`}
            >
              {isRecording ? (
                <>
                  <Square className="w-4 h-4 fill-current" />
                  <span>Stop Dictating</span>
                </>
              ) : (
                <>
                  <Mic className="w-4 h-4" />
                  <span>Start Push-to-Talk</span>
                </>
              )}
            </button>

            {/* Live VU / RMS Meter */}
            <div className="flex items-center space-x-2">
              <span className="text-2xs font-mono text-content-secondary">
                {recordingDurationSec.toFixed(1)}s
              </span>
                <div className="w-32 h-2.5 bg-elevated rounded-full overflow-hidden flex items-center p-0.5">
                <div
                className="h-full rounded-full transition-all duration-75 bg-brand"
                  style={{ width: `${rmsLevel}%` }}
                />
              </div>
            </div>
          </div>

          {/* Quick Refinement Toggles */}
          <div className="flex items-center space-x-3 text-xs font-mono">
            <label className="flex items-center space-x-1.5 cursor-pointer text-content-secondary hover:text-content">
              <input
                type="checkbox"
                checked={removeFillers}
                onChange={(e) => setRemoveFillers(e.target.checked)}
                className="rounded border-line-strong bg-elevated text-brand focus:ring-0"
              />
              <span>Strip Um/Uh</span>
            </label>

              <label className="flex items-center space-x-1.5 cursor-pointer text-content-secondary hover:text-content">
              <input
                type="checkbox"
                checked={fixRepetitions}
                onChange={(e) => setFixRepetitions(e.target.checked)}
                className="rounded border-line-strong bg-elevated text-brand focus:ring-0"
              />
              <span>Anti-Loop</span>
            </label>

            <button
              type="button"
              onClick={() => setAecEnabled(!aecEnabled)}
              className={`flex items-center space-x-1 px-2 py-0.5 rounded text-2xs font-mono border transition-colors ${
                aecEnabled
                  ? 'bg-success/10 text-success border-success/30'
                  : 'bg-surface text-content-muted border-line'
              }`}
              title="Acoustic Echo Cancellation: eliminates feedback from speakers"
            >
              <Activity className="w-3 h-3" />
              <span>AEC {aecEnabled ? 'ON' : 'OFF'}</span>
            </button>
          </div>
        </div>

        {/* Status Message */}
        {statusMessage && (
          <div
            className={`mt-2 text-2xs font-mono flex items-start space-x-1.5 ${
              statusTone === 'error'
                ? 'text-danger'
                : statusTone === 'success'
                ? 'text-success'
                : statusTone === 'info'
                ? 'text-content-secondary'
                : 'text-brand'
            }`}
            role={statusTone === 'error' ? 'alert' : 'status'}
            aria-live={statusTone === 'error' ? 'assertive' : 'polite'}
          >
            {statusTone === 'error' ? (
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
            ) : statusTone === 'success' ? (
              <CheckCircle2 className="w-3 h-3 shrink-0 mt-0.5" />
            ) : statusTone === 'busy' ? (
              <Loader2 className="w-3 h-3 shrink-0 mt-0.5 animate-spin" />
            ) : (
              <Activity className="w-3 h-3 shrink-0 mt-0.5" />
            )}
            <span>{statusMessage}</span>
          </div>
        )}

        {/* Refined Output Box */}
        <div className="mt-4 space-y-2">
          <div className="flex items-center justify-between text-2xs text-content-secondary font-mono">
            <span className="flex items-center space-x-1 text-content">
              <Sparkles className="w-3.5 h-3.5 text-brand" />
              <span>Transcript &amp; Cleanup Draft:</span>
              {removedCount > 0 && (
                <span className="text-2xs text-success bg-success/10 px-1.5 py-0.5 rounded border border-success/20">
                  Cleaned {removedCount} fillers/loops
                </span>
              )}
            </span>
            <span>{(refinedTranscript || rawTranscript).split(/\s+/).filter(Boolean).length} words</span>
          </div>

          <textarea
            rows={3}
            value={refinedTranscript || rawTranscript}
            onChange={(e) => setRefinedTranscript(e.target.value)}
            className="w-full bg-app p-3.5 rounded-xl border border-line focus:border-brand focus:outline-none text-sm text-content leading-relaxed font-sans resize-none"
            placeholder="Speak with Push-to-Talk above, or paste/type rough speech text here and click Clean Fillers..."
          />

          {/* Actions Toolbar */}
          <div className="flex items-center justify-between pt-2">
            <div className="flex items-center space-x-2">
              <button
                type="button"
                onClick={handleManualRefine}
                disabled={isProcessing || !(refinedTranscript || rawTranscript).trim()}
                className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-success/15 hover:bg-success/25 disabled:opacity-40 text-success border border-success/30 text-xs font-medium transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Clean Fillers</span>
              </button>

              <button
                type="button"
                onClick={handleCopy}
                disabled={!(refinedTranscript || rawTranscript).trim()}
                className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-brand/10 hover:bg-brand/20 disabled:opacity-40 text-brand border border-brand/30 text-xs font-medium transition-colors"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? 'Copied!' : 'Copy'}</span>
              </button>

              {onSendToVoiceLab && (
                <button
                  type="button"
                  disabled={!(refinedTranscript || rawTranscript).trim()}
                  onClick={() => onSendToVoiceLab(refinedTranscript || rawTranscript)}
                  className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-elevated hover:bg-line disabled:opacity-40 text-content-secondary hover:text-content text-xs font-medium transition-colors"
                >
                  <span>Send to Voice Lab</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleClear}
              className="text-content-secondary hover:text-danger p-1.5 rounded-lg hover:bg-elevated transition-colors"
              title="Clear transcript"
              aria-label="Clear transcript"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
