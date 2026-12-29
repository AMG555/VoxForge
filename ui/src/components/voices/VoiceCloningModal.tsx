import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eraser,
  Globe,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { RuntimeEndpointStatus, RuntimeStatusResponse, Voice } from '../../types';
import { api, isAbortError } from '../../services/api';
import { useAppDispatch } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';
import { getEngineBackendDisplayName } from '../../services/engineMetadata';
import {
  StudioAudioDeck,
  StudioFader,
  StudioSelect,
  StudioSelectOption,
  VuMeter,
} from '../common/StudioControls';
import { AudioProcessor, AudioQualityAssessment } from '../../services/audioProcessor';
import { generateCryptoSafeId } from '../../utils/voiceHelpers';
import { ALL_646_LANGUAGES, normalizeDetectedLanguageCode } from '../../services/languageDetector';
import {
  getCalibrationScript,
  getCalibrationScripts,
  isBuiltInCalibrationScript,
} from '../../services/calibrationScripts';

const detectedLanguageOption = (code: string) => {
  return ALL_646_LANGUAGES.find((lang) => lang.code.toLowerCase() === code.toLowerCase());
};

function formatFriendlyCloneError(raw: string): {
  summary: string;
  detail: string | null;
  suggestSetup: boolean;
} {
  const low = raw.toLowerCase();
  if (
    low.includes('winerror 448') ||
    low.includes('untrusted mount point')
  ) {
    return {
      summary:
        'Windows blocked reading a cached model symlink. Restart the updated app so VoxForge can load the weights without symlinks, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('no file named model.safetensors') ||
    low.includes('no file named pytorch_model.bin') ||
    low.includes('safetensorserror') ||
    low.includes('header too small') ||
    low.includes('eof while parsing')
  ) {
    return {
      summary:
        'Cached voice cloning weights appear incomplete or missing. Restart the sidecar to repair and re-download, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('timed out after') ||
    low.includes('operation timed out') ||
    low.includes('request timed out') ||
    low.includes('timed out waiting')
  ) {
    return {
      summary:
        'Voice cloning timed out before the neural sidecar returned audio. CPU cloning can take over 30 minutes — re-run Runtime Setup to enable CUDA, retry with a shorter clip, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('winerror 10053') ||
    low.includes('os error 10053') ||
    low.includes('connectionabortederror') ||
    low.includes('connection aborted') ||
    low.includes('connection reset') ||
    low.includes('broken pipe') ||
    low.includes('connection closed before message completed') ||
    low.includes('unexpected eof')
  ) {
    return {
      summary:
        'Connection to the neural sidecar dropped before cloning finished. The sidecar may still be busy or crashed — check its status/log, restart it from Runtime Setup, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('allow_tone_match') ||
    low.includes('cloning-capable neural sidecar') ||
    low.includes('neural sidecar at')
  ) {
    return {
      summary:
        'Voice cloning engine is not ready yet. Wait for loading to finish, open Runtime Setup to start or repair it, or turn on instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  return { summary: raw, detail: null, suggestSetup: false };
}
export interface VoiceCloningModalProps {
  isOpen: boolean;
  initialLanguage: string;
  onClose: () => void;
  onOpenTips: () => void;
  onVoiceCloned: (voice: Voice, warning?: string) => void;
  onToast: (message: string, isError?: boolean) => void;
  refinementSteps: number;
  onRefinementStepsChange: (steps: number) => void;
  audioPrecision: 16 | 24 | 32;
  onAudioPrecisionChange: (precision: 16 | 24 | 32) => void;
  runtimeStatus: RuntimeStatusResponse | null;
  runtimeStatusError: string | null;
  runtimeActionBusy: string | null;
  neuralSidecar: RuntimeEndpointStatus | null;
  neuralRunning: boolean;
  neuralReady: boolean;
  neuralStarting: boolean;
  neuralBackendLabel: string;
  neuralDeviceDetail: string;
  onStartSidecarQuick: (backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro', port: number) => void;
  onRestartSidecarQuick: () => void;
  simpleMode?: boolean;
}

export const VoiceCloningModal: React.FC<VoiceCloningModalProps> = ({
  isOpen,
  initialLanguage,
  onClose,
  onOpenTips,
  onVoiceCloned,
  onToast,
  refinementSteps,
  onRefinementStepsChange,
  audioPrecision,
  onAudioPrecisionChange,
  runtimeStatus,
  runtimeStatusError,
  runtimeActionBusy,
  neuralSidecar,
  neuralRunning,
  neuralReady,
  neuralStarting,
  neuralBackendLabel,
  neuralDeviceDetail,
  onStartSidecarQuick,
  onRestartSidecarQuick,
  simpleMode = false,
}) => {
  const dispatch = useAppDispatch();
  const cloneDetectionAbortRef = useRef<AbortController | null>(null);

  // Reference Audio Quality Assessment state
  const [cloneAssessment, setCloneAssessment] = useState<{
    duration_seconds: number;
    sample_rate: number;
    channels: number;
    peak_dbfs: number;
    rms_dbfs: number;
    snr_estimate_db: number;
    clipping_detected: boolean;
    is_silent: boolean;
    clarity_rating: 'excellent' | 'good' | 'fair' | 'noisy';
    recommendations: string[];
  } | null>(null);
  const [isAssessingQuality, setIsAssessingQuality] = useState<boolean>(false);

  // Non-destructive reference auto-clean preview state
  const [cleanPreview, setCleanPreview] = useState<{
    audio_base64: string;
    sample_rate: number;
    original_metrics: {
      duration_seconds: number; sample_rate: number; channels: number;
      peak_dbfs: number; rms_dbfs: number; snr_estimate_db: number;
      clipping_detected: boolean; is_silent: boolean;
    };
    cleaned_metrics: {
      duration_seconds: number; sample_rate: number; channels: number;
      peak_dbfs: number; rms_dbfs: number; snr_estimate_db: number;
      clipping_detected: boolean; is_silent: boolean;
    };
    changes: string[];
    trimmed_seconds: number;
    gain_db: number;
    original_preserved: boolean;
  } | null>(null);
  const [cleanPreviewUrl, setCleanPreviewUrl] = useState<string | null>(null);
  const cleanPreviewUrlRef = useRef<string | null>(null);
  const cleanPreviewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [isCleanPreviewPlaying, setIsCleanPreviewPlaying] = useState<boolean>(false);
  const [isCleaningReference, setIsCleaningReference] = useState<boolean>(false);
  const [cleanAppliedResult, setCleanAppliedResult] = useState<typeof cleanPreview>(null);
  const [preCleanSnapshot, setPreCleanSnapshot] = useState<{
    audioBase64: string;
    cloneFileName: string;
    assessment: typeof cloneAssessment;
    audioQuality: AudioQualityAssessment | null;
  } | null>(null);

  const [cloneMode, setCloneMode] = useState<'record' | 'upload' | 'url'>('record');
  const [cloneCaptureStyle, setCloneCaptureStyle] = useState<'guided' | 'freeform'>('guided');
  const [calibrationScriptIdx, setCalibrationScriptIdx] = useState<number>(0);
  const [calibrationTranscriptSynced, setCalibrationTranscriptSynced] = useState<boolean>(false);
  const [showCloneTranscriptEditor, setShowCloneTranscriptEditor] = useState<boolean>(false);
  const [showCloneAdvanced, setShowCloneAdvanced] = useState<boolean>(false);
  const cloneAdvancedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (simpleMode && cloneMode === 'url') {
      setCloneMode('record');
    }
  }, [simpleMode, cloneMode]);
  useEffect(() => {
    if (!showCloneAdvanced) return;
    const id = window.requestAnimationFrame(() => {
      cloneAdvancedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [showCloneAdvanced]);
  const [cloneSourceUrl, setCloneSourceUrl] = useState<string>('');
  const [isFetchingUrl, setIsFetchingUrl] = useState<boolean>(false);
  const [cloneName, setCloneName] = useState<string>('');
  const [cloneTranscript, setCloneTranscript] = useState<string>('');
  const [cloneGender, setCloneGender] = useState<'male' | 'female' | 'neutral'>('neutral');
  const [cloneLanguage, setCloneLanguage] = useState<string>('AUTO');
  const [cloneAllowToneMatch, setCloneAllowToneMatch] = useState<boolean>(false);
  const [cloneAudioBase64, setCloneAudioBase64] = useState<string>('');
  const [cloneFileName, setCloneFileName] = useState<string>('');
  const [isCloning, setIsCloning] = useState<boolean>(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [isServerTranscribing, setIsServerTranscribing] = useState<boolean>(false);
  const [isDetectingCloneLanguage, setIsDetectingCloneLanguage] = useState<boolean>(false);
  const [detectedCloneLanguage, setDetectedCloneLanguage] = useState<{ code: string; probability?: number } | null>(null);
  const [cloneDetectNotice, setCloneDetectNotice] = useState<string | null>(null);
  const [cloneOpElapsedSecs, setCloneOpElapsedSecs] = useState<number>(0);
  const cloneModalRef = useRef<HTMLDivElement | null>(null);
  const [audioQuality, setAudioQuality] = useState<AudioQualityAssessment | null>(null);
  const [isAutoTranscribing, setIsAutoTranscribing] = useState<boolean>(false);
  const cloneLanguageRef = useRef<string>(cloneLanguage);
  cloneLanguageRef.current = cloneLanguage;
  const cloneTranscriptRef = useRef<string>(cloneTranscript);
  cloneTranscriptRef.current = cloneTranscript;
  const calibrationTranscriptSyncedRef = useRef<boolean>(calibrationTranscriptSynced);
  calibrationTranscriptSyncedRef.current = calibrationTranscriptSynced;
  const neuralReadyRef = useRef<boolean>(neuralReady);
  neuralReadyRef.current = neuralReady;
  const autoDetectedLanguageRef = useRef<string | null>(null);
  const autoDetectionAttemptRef = useRef<string | null>(null);
  const cloneDetectionSeqRef = useRef<number>(0);
  const cloneOpActive = isCloning || isServerTranscribing || isDetectingCloneLanguage;
  useEffect(() => {
    if (!cloneOpActive) {
      setCloneOpElapsedSecs(0);
      return;
    }
    setCloneOpElapsedSecs(0);
    const id = window.setInterval(() => {
      setCloneOpElapsedSecs((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [cloneOpActive]);

  const [additionalSamples, setAdditionalSamples] = useState<{ id: string; name: string; base64: string }[]>([]);
  const additionalSampleInputRef = useRef<HTMLInputElement | null>(null);

  // Microphone recording & preview state
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const [recordedAudioUrl, setRecordedAudioUrl] = useState<string | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicDeviceId, setSelectedMicDeviceId] = useState<string>('');
  const [micLevel, setMicLevel] = useState<number>(0);
  const [micSilentWarning, setMicSilentWarning] = useState<boolean>(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const speechRecognitionRef = useRef<any>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<any>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micPeakSeenRef = useRef<boolean>(false);
  const recordingSecondsRef = useRef<number>(0);

  const cleanupMicMonitoring = () => {
    if (micRafRef.current !== null) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (micAudioCtxRef.current) {
      micAudioCtxRef.current.close().catch((e) => console.warn('Failed to close mic audio context', e));
      micAudioCtxRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    setMicLevel(0);
  };

  const refreshMicDevices = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      setMicDevices(inputs);
    } catch {
      // Non-fatal if device enumeration denied
    }
  };


  const prevOpenRef = useRef<boolean>(false);
  useEffect(() => {
    if (isOpen && !prevOpenRef.current) {
      cloneDetectionAbortRef.current?.abort();
      cloneDetectionAbortRef.current = null;
      cloneDetectionSeqRef.current += 1;
      autoDetectedLanguageRef.current = null;
      autoDetectionAttemptRef.current = null;
      setDetectedCloneLanguage(null);
      setCloneDetectNotice(null);
      setIsDetectingCloneLanguage(false);
      setCloneLanguage(initialLanguage);
      cloneLanguageRef.current = initialLanguage;
      setCalibrationScriptIdx(0);
      setCalibrationTranscriptSynced(false);
      if (calibrationTranscriptSyncedRef.current || isBuiltInCalibrationScript(cloneTranscriptRef.current)) {
        setCloneTranscript('');
        cloneTranscriptRef.current = '';
        setShowCloneTranscriptEditor(false);
      }
      void refreshMicDevices();
    }
    prevOpenRef.current = isOpen;
  }, [isOpen, initialLanguage]);

  const runCloneTranscription = async (audioBase64: string, auto: boolean) => {
    if (!audioBase64) return;
    cloneDetectionAbortRef.current?.abort();
    const controller = new AbortController();
    cloneDetectionAbortRef.current = controller;
    const seq = cloneDetectionSeqRef.current + 1;
    cloneDetectionSeqRef.current = seq;
    const requested = cloneLanguageRef.current;
    const explicitLanguage = requested && requested !== 'AUTO' ? requested : undefined;
    setCloneDetectNotice(null);
    if (auto) {
      setIsDetectingCloneLanguage(true);
    } else {
      setIsServerTranscribing(true);
      setCloneError(null);
    }
    try {
      const res = await api.transcribeAudio(audioBase64, 'whisper-base', explicitLanguage, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || cloneDetectionSeqRef.current !== seq) return;
      if (res?.source === 'local-mock-fallback') {
        if (auto) {
          console.warn('[VoiceLab] Auto language detection skipped: neural Whisper sidecar is offline.');
          setCloneDetectNotice(
            'Language auto-detect needs the neural Whisper sidecar. Choose the language manually or start the sidecar.'
          );
        } else {
          setCloneError(
            'Neural Whisper sidecar is offline — automatic speech-to-text requires the Neural Sidecar (scripts/start-sidecar.bat). Start the sidecar or type your reference transcript manually.'
          );
        }
        return;
      }
      const detectedCode = normalizeDetectedLanguageCode(res?.language);
      if (detectedCode && detectedCode !== 'AUTO') {
        const option = detectedLanguageOption(detectedCode);
        const resolvedCode = option?.code || detectedCode;
        setDetectedCloneLanguage({
          code: resolvedCode,
          probability:
            typeof res?.language_probability === 'number' && Number.isFinite(res.language_probability)
              ? res.language_probability
              : undefined,
        });
        if (cloneLanguageRef.current === 'AUTO' && option) {
          autoDetectedLanguageRef.current = resolvedCode;
          cloneLanguageRef.current = resolvedCode;
          setCloneLanguage(resolvedCode);
          setCalibrationScriptIdx(0);
        }
      } else if (auto) {
        setCloneDetectNotice(
          'Could not detect a language from this clip. Choose the language manually or type a reference transcript.'
        );
      }
      const nextText = res?.text?.trim() || '';
      if (nextText) {
        const shouldFill =
          !cloneTranscriptRef.current.trim() ||
          calibrationTranscriptSyncedRef.current ||
          isBuiltInCalibrationScript(cloneTranscriptRef.current);
        if (shouldFill) {
          calibrationTranscriptSyncedRef.current = false;
          cloneTranscriptRef.current = nextText;
          setCalibrationTranscriptSynced(false);
          setCloneTranscript(nextText);
        }
      } else if (!auto && detectedCode) {
        setCloneError(
          `Language detected from the clip, but no reference transcript could be validated${
            res?.warning ? ` (${res.warning})` : ''
          }. Type the transcript manually.`
        );
      } else if (!auto) {
        setCloneError(
          res?.warning
            ? `No speech transcript detected (${res.warning}). Type the transcript manually.`
            : 'No speech detected in the uploaded reference clip.'
        );
      }
      if (!nextText) {
        const rejectDetail = res?.warning ? ` (${res.warning})` : '';
        if (auto) {
          setCloneDetectNotice(
            detectedCode && detectedCode !== 'AUTO'
              ? `Language detected as ${detectedCode}, but the automatic transcript was rejected${rejectDetail}. Type the reference transcript manually or retry.`
              : `No valid reference transcript was produced${rejectDetail}. Choose the language manually and type the reference transcript.`
          );
        }
      }
    } catch (err: any) {
      if (isAbortError(err) || controller.signal.aborted || cloneDetectionSeqRef.current !== seq) return;
      if (auto) {
        console.warn('[VoiceLab] Auto language detection failed:', err?.message || err);
        setCloneDetectNotice(
          `Language auto-detect failed (${err?.message || 'request failed'}). Choose the language manually.`
        );
      } else {
        setCloneError(err?.message || 'Automatic transcription failed.');
      }
    } finally {
      if (cloneDetectionAbortRef.current === controller) {
        cloneDetectionAbortRef.current = null;
      }
      if (cloneDetectionSeqRef.current === seq) {
        if (auto) {
          setIsDetectingCloneLanguage(false);
        } else {
          setIsServerTranscribing(false);
        }
      }
    }
  };

  const armCloneReferenceDetection = () => {
    cloneDetectionAbortRef.current?.abort();
    cloneDetectionAbortRef.current = null;
    cloneDetectionSeqRef.current += 1;
    const previousAuto = autoDetectedLanguageRef.current;
    if (previousAuto && cloneLanguageRef.current === previousAuto) {
      cloneLanguageRef.current = 'AUTO';
      setCloneLanguage('AUTO');
    }
    autoDetectedLanguageRef.current = null;
    autoDetectionAttemptRef.current = null;
    setDetectedCloneLanguage(null);
    setCloneDetectNotice(null);
    setIsDetectingCloneLanguage(false);
    setIsServerTranscribing(false);
  };

  // Auto-detect the clip language as soon as a reference is ready while the
  // user left the selector on AUTO and the Whisper sidecar is online. The
  // server repeats this during cloning for direct API/MCP/CLI callers.
  useEffect(() => {
    if (!isOpen || !cloneAudioBase64) return;
    if (cloneLanguage !== 'AUTO' || cloneLanguageRef.current !== 'AUTO') return;
    if (!neuralReady) {
      if (!isDetectingCloneLanguage && !detectedCloneLanguage) {
        setCloneDetectNotice(
          'Language auto-detect needs the neural Whisper sidecar. Choose a language manually or start the sidecar.'
        );
      }
      return;
    }
    if (autoDetectionAttemptRef.current === cloneAudioBase64) return;
    if (isDetectingCloneLanguage || isServerTranscribing || detectedCloneLanguage) return;
    autoDetectionAttemptRef.current = cloneAudioBase64;
    void runCloneTranscription(cloneAudioBase64, true);
  }, [
    isOpen,
    cloneAudioBase64,
    neuralReady,
    cloneLanguage,
    isDetectingCloneLanguage,
    isServerTranscribing,
    detectedCloneLanguage,
  ]);

  const calibrationScriptsForLang = getCalibrationScripts(cloneLanguage);
  const activeCalibrationScript = getCalibrationScript(cloneLanguage, calibrationScriptIdx);

  // Keep Reference Transcript synchronized with the active guided reading script
  // whenever the user hasn't typed custom prose and switches away from guided mic cleanly.
  useEffect(() => {
    if (!isOpen) return;
    if (cloneMode === 'record' && cloneCaptureStyle === 'guided') {
      if (
        !cloneTranscript.trim() ||
        calibrationTranscriptSynced ||
        isBuiltInCalibrationScript(cloneTranscript)
      ) {
        if (cloneTranscript !== activeCalibrationScript.text || !calibrationTranscriptSynced) {
          setCloneTranscript(activeCalibrationScript.text);
          setCalibrationTranscriptSynced(true);
        }
      }
    } else if (calibrationTranscriptSynced || isBuiltInCalibrationScript(cloneTranscript)) {
      setCloneTranscript('');
      setCalibrationTranscriptSynced(false);
    }
  }, [
    isOpen,
    cloneMode,
    cloneCaptureStyle,
    cloneLanguage,
    calibrationScriptIdx,
    activeCalibrationScript.text,
    calibrationTranscriptSynced,
  ]);

  useEffect(() => {
    if (previewAudioRef.current && recordedAudioUrl) {
      previewAudioRef.current.load();
    }
    setIsPreviewPlaying(false);
  }, [recordedAudioUrl]);

  useEffect(() => () => { if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl); }, [recordedAudioUrl]);

  useEffect(() => {
    return () => {
      cloneDetectionAbortRef.current?.abort();
      if (cleanPreviewUrlRef.current) {
        URL.revokeObjectURL(cleanPreviewUrlRef.current);
        cleanPreviewUrlRef.current = null;
      }
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      if (speechRecognitionRef.current) {
        try {
          speechRecognitionRef.current.stop();
        } catch (e) {
          console.warn('Failed to stop speech recognition during teardown', e);
        }
      }
      cleanupMicMonitoring();
    };
  }, []);

  const assessReferenceClip = async (b64: string) => {
    if (!b64 || b64.length < 50) {
      setCloneAssessment(null);
      return;
    }
    try {
      setIsAssessingQuality(true);
      const res = await api.assessAudio(b64);
      setCloneAssessment(res);
    } catch (err) {
      console.warn('Reference audio quality assessment error:', err);
    } finally {
      setIsAssessingQuality(false);
    }
  };

  // Microphone audio capture with live VU monitoring and device selection
  const startRecording = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCloneError('Microphone capture is not supported in this browser context.');
      return;
    }
    try {
      cleanupMicMonitoring();
      audioChunksRef.current = [];
      setCloneError(null);
      setPreviewError(null);
      setMicSilentWarning(false);
      micPeakSeenRef.current = false;
      recordingSecondsRef.current = 0;

      const baseConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: selectedMicDeviceId
            ? { ...baseConstraints, deviceId: { exact: selectedMicDeviceId } }
            : baseConstraints,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      micStreamRef.current = stream;
      refreshMicDevices();

      // Live Web Audio AnalyserNode for instant mic signal VU feedback
      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        micAudioCtxRef.current = ctx;

        const dataBuf = new Uint8Array(analyser.fftSize);
        const tickMeter = () => {
          analyser.getByteTimeDomainData(dataBuf);
          let peakAbs = 0;
          for (let i = 0; i < dataBuf.length; i++) {
            const dev = Math.abs((dataBuf[i] - 128) / 128);
            if (dev > peakAbs) peakAbs = dev;
          }
          if (peakAbs > 0.015) {
            micPeakSeenRef.current = true;
            setMicSilentWarning(false);
          }
          setMicLevel(Math.min(100, Math.round(peakAbs * 220)));
          micRafRef.current = requestAnimationFrame(tickMeter);
        };
        micRafRef.current = requestAnimationFrame(tickMeter);
      } catch {
        // Non-fatal if AudioContext VU fails
      }

      // Cross-browser MIME type check
      const supportedMime = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/mp4',
      ].find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) || '';

      const recorderOptions = supportedMime ? { mimeType: supportedMime } : undefined;
      const mediaRecorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = mediaRecorder;

      // Sync exact calibration transcript when Guided Script recording starts;
      // use browser SpeechRecognition only in Freeform mode so native scripts aren't overwritten.
      if (cloneMode === 'record' && cloneCaptureStyle === 'guided') {
        if (
          !cloneTranscript.trim() ||
          calibrationTranscriptSynced ||
          isBuiltInCalibrationScript(cloneTranscript)
        ) {
          setCloneTranscript(activeCalibrationScript.text);
          setCalibrationTranscriptSynced(true);
        }
      } else if (typeof window !== 'undefined') {
        const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (SpeechRec) {
          try {
            const recognizer = new SpeechRec();
            recognizer.continuous = true;
            recognizer.interimResults = true;
            recognizer.lang =
              cloneLanguage !== 'AUTO' ? normalizeDetectedLanguageCode(cloneLanguage) || 'en-US' : 'en-US';
            recognizer.onresult = (event: any) => {
              let transcript = '';
              for (let i = 0; i < event.results.length; i++) {
                transcript += event.results[i][0].transcript + ' ';
              }
              if (transcript.trim()) {
                setCalibrationTranscriptSynced(false);
                setCloneTranscript(transcript.trim());
              }
            };
            recognizer.onerror = () => setIsAutoTranscribing(false);
            recognizer.onend = () => setIsAutoTranscribing(false);
            recognizer.start();
            speechRecognitionRef.current = recognizer;
            setIsAutoTranscribing(true);
          } catch (e) {
            console.warn('Auto-transcription could not start', e);
          }
        }
      }

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const chosenMime = mediaRecorder.mimeType || supportedMime || 'audio/webm';
        const rawBlob = new Blob(audioChunksRef.current, { type: chosenMime });
        cleanupMicMonitoring();

        if (rawBlob.size === 0) {
          setCloneError('No audio data captured from microphone. Check permissions or input device.');
          return;
        }

        try {
          clearCleanState();
          // Preprocess: 80Hz rumble cut, silence gating, -1.0 dBFS normalization, 24kHz 16-bit WAV
          const result = await AudioProcessor.preprocessForCloning(rawBlob);
          if (recordedAudioUrl) {
            URL.revokeObjectURL(recordedAudioUrl);
          }
          const url = URL.createObjectURL(result.wavBlob);
          setRecordedAudioUrl(url);
          armCloneReferenceDetection();
          setCloneAudioBase64(result.wavBase64);
          assessReferenceClip(result.wavBase64);
          setAudioQuality(result.metrics);
          setCloneFileName(`Enhanced Studio WAV (${result.durationFormatted})`);
          if (result.metrics.isSilent) {
            setCloneError(
              'Captured audio is completely silent (-96 dBFS). Verify the selected microphone is unmuted and speaks live on the VU meter before recording.'
            );
          }
        } catch {
          // Fallback to direct raw blob if Web Audio decode is unsupported
          if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
          const url = URL.createObjectURL(rawBlob);
          setRecordedAudioUrl(url);
          const reader = new FileReader();
          reader.onloadend = () => {
            const base64data = reader.result;
            if (typeof base64data !== 'string') {
              setCloneError('Failed to read the recorded audio. Try recording again.');
              return;
            }
            const base64 = base64data.includes(',') ? base64data.split(',')[1] : base64data;
            if (!base64) {
              setCloneError('No audio data captured. Try recording again.');
              return;
            }
            armCloneReferenceDetection();
            setCloneAudioBase64(base64);
            assessReferenceClip(base64);
            setCloneFileName(`Microphone Sample (${recordingSecondsRef.current}s)`);
          };
          reader.onerror = () => setCloneError('Failed to read the recorded audio. Try recording again.');
          reader.readAsDataURL(rawBlob);
        }
      };

      mediaRecorder.start(250);
      setIsRecording(true);
      setRecordingSeconds(0);

      timerRef.current = setInterval(() => {
        recordingSecondsRef.current += 1;
        setRecordingSeconds(recordingSecondsRef.current);
      }, 1000);
    } catch (err: any) {
      cleanupMicMonitoring();
      setCloneError(`Microphone access error: ${err.message}`);
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch (e) {
        console.warn('Failed to stop speech recognition', e);
      }
      speechRecognitionRef.current = null;
    }
    setIsAutoTranscribing(false);
    setIsRecording(false);
  };

  useEffect(() => {
    if (isRecording && recordingSeconds >= 20) {
      stopRecording();
    } else if (isRecording && recordingSeconds >= 2 && !micPeakSeenRef.current) {
      setMicSilentWarning(true);
    }
  }, [isRecording, recordingSeconds]);

  const wavBase64ToObjectUrl = (b64: string): string => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  };

  const releaseCleanPreviewUrl = () => {
    if (cleanPreviewUrlRef.current) {
      URL.revokeObjectURL(cleanPreviewUrlRef.current);
      cleanPreviewUrlRef.current = null;
    }
    setCleanPreviewUrl(null);
    setIsCleanPreviewPlaying(false);
  };

  const clearCleanPreview = () => {
    releaseCleanPreviewUrl();
    setCleanPreview(null);
  };

  const clearCleanState = () => {
    clearCleanPreview();
    setCleanAppliedResult(null);
    setPreCleanSnapshot(null);
  };

  const handleCleanReference = async () => {
    if (!cloneAudioBase64 || isCleaningReference) return;
    setIsCleaningReference(true);
    setCloneError(null);
    setIsCleanPreviewPlaying(false);
    try {
      const res = await api.cleanReferenceAudio({ audio_base64: cloneAudioBase64 });
      releaseCleanPreviewUrl();
      const url = wavBase64ToObjectUrl(res.audio_base64);
      cleanPreviewUrlRef.current = url;
      setCleanPreviewUrl(url);
      setCleanPreview(res);
    } catch (err: any) {
      setCloneError(err?.message || 'Auto-clean failed. Try again or keep the original clip.');
    } finally {
      setIsCleaningReference(false);
    }
  };

  const handleApplyCleanReference = () => {
    if (!cleanPreview || !cleanPreviewUrlRef.current) return;
    const cleanedUrl = cleanPreviewUrlRef.current;
    // Transfer ownership of the preview URL to the active reference; the
    // original clip is snapshotted first so Restore is always lossless.
    cleanPreviewUrlRef.current = null;
    setCleanPreviewUrl(null);
    setIsCleanPreviewPlaying(false);
    setPreCleanSnapshot({
      audioBase64: cloneAudioBase64,
      cloneFileName,
      assessment: cloneAssessment,
      audioQuality,
    });
    if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
    const cleaned = cleanPreview;
    const m = cleaned.cleaned_metrics;
    const rating: 'excellent' | 'good' | 'fair' | 'noisy' = m.clipping_detected
      ? 'fair'
      : m.snr_estimate_db >= 25
        ? 'excellent'
        : m.snr_estimate_db >= 15
          ? 'good'
          : 'fair';
    setRecordedAudioUrl(cleanedUrl);
    setCloneAudioBase64(cleaned.audio_base64);
    autoDetectionAttemptRef.current = cleaned.audio_base64;
    setCloneFileName(`${cloneFileName ? cloneFileName.replace(/ \(Auto-cleaned\)$/, '') : 'Reference clip'} (Auto-cleaned)`);
    setCleanAppliedResult(cleaned);
    setCleanPreview(null);
    setCloneAssessment({
      duration_seconds: m.duration_seconds,
      sample_rate: m.sample_rate,
      channels: m.channels,
      peak_dbfs: m.peak_dbfs,
      rms_dbfs: m.rms_dbfs,
      snr_estimate_db: m.snr_estimate_db,
      clipping_detected: m.clipping_detected,
      is_silent: m.is_silent,
      clarity_rating: rating,
      recommendations: cleaned.changes,
    });
    setAudioQuality({
      durationSeconds: m.duration_seconds,
      durationQuality: m.duration_seconds < 5 ? 'short' : m.duration_seconds > 20 ? 'long' : 'optimal',
      durationMessage: `${m.duration_seconds.toFixed(1)}s cleaned reference`,
      peakDbfs: m.peak_dbfs,
      rmsDbfs: m.rms_dbfs,
      snrEstimateDb: m.snr_estimate_db,
      clarityRating: rating,
      clarityMessage: 'Auto-cleaned reference clip',
      clippingDetected: m.clipping_detected,
      isSilent: m.is_silent,
      sampleRate: m.sample_rate,
      channelCount: m.channels,
    });
  };

  const handleRestoreCleanReference = () => {
    if (!preCleanSnapshot) return;
    const snap = preCleanSnapshot;
    if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
    // Blob URLs are revoked on apply, so rebuild a fresh object URL from the
    // snapshotted original WAV bytes instead of resurrecting a dead URL.
    setRecordedAudioUrl(wavBase64ToObjectUrl(snap.audioBase64));
    setCloneAudioBase64(snap.audioBase64);
    autoDetectionAttemptRef.current = snap.audioBase64;
    setCloneFileName(snap.cloneFileName);
    setCloneAssessment(snap.assessment);
    setAudioQuality(snap.audioQuality);
    setPreCleanSnapshot(null);
    setCleanAppliedResult(null);
    setCleanPreview(null);
    setIsCleanPreviewPlaying(false);
  };

  const resetRecording = () => {
    clearCleanState();
    cleanupMicMonitoring();
    if (recordedAudioUrl) {
      URL.revokeObjectURL(recordedAudioUrl);
    }
    armCloneReferenceDetection();
    setRecordedAudioUrl(null);
    setPreviewError(null);
    setIsPreviewPlaying(false);
    setCloneAudioBase64('');
    setCloneAssessment(null);
    setCloneError(null);
    setMicSilentWarning(false);
    setCloneFileName('');
    setAudioQuality(null);
    setRecordingSeconds(0);
    recordingSecondsRef.current = 0;
    if (speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch (e) {
        console.warn('Failed to stop speech recognition', e);
      }
      speechRecognitionRef.current = null;
    }
    setIsAutoTranscribing(false);
  };

  const closeCloneModal = (clearSamples = false) => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      stopRecording();
    }
    cloneDetectionAbortRef.current?.abort();
    cloneDetectionAbortRef.current = null;
    cloneDetectionSeqRef.current += 1;
    setIsDetectingCloneLanguage(false);
    setIsServerTranscribing(false);
    setCloneDetectNotice(null);
    setCloneError(null);
    if (clearSamples) setAdditionalSamples([]);
    onClose();
  };

  // Modal keyboard accessibility: focus the dialog on open, Escape closes,
  // Tab stays inside the dialog, and focus returns to the opener on close.
  useEffect(() => {
    if (!isOpen) return;
    const modal = cloneModalRef.current;
    const previousActive = document.activeElement as HTMLElement | null;
    modal?.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCloneModal(false);
        return;
      }
      if (e.key !== 'Tab' || !modal) return;
      const focusable = modal.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === modal)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previousActive?.focus?.();
    };
  }, [isOpen]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 25 * 1024 * 1024) {
        onToast("Selected audio file exceeds 25MB limit. Please choose a shorter reference sample (3-15 seconds recommended).", true);
        return;
      }
      const allowedExts = ['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.webm', '.aac'];
      const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
      if (!file.type.startsWith('audio/') && !allowedExts.includes(ext)) {
        onToast("Please upload a valid audio file (.wav, .mp3, .m4a, .ogg, .flac).", true);
        return;
      }

      clearCleanState();
      setCloneFileName(file.name);
      setCloneError(null);
      setPreviewError(null);
      try {
        const result = await AudioProcessor.preprocessForCloning(file);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(result.wavBase64);
        assessReferenceClip(result.wavBase64);
        setAudioQuality(result.metrics);
        setCloneFileName(`${file.name} (Enhanced 24kHz Studio WAV)`);
        if (result.metrics.isSilent) {
          setCloneError('Uploaded audio file appears silent. Select a file with clear speech.');
        }
      } catch {
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(file));
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result;
          if (typeof result !== 'string') {
            setCloneError('Failed to read the selected audio file. Try another file.');
            return;
          }
          const base64 = result.includes(',') ? result.split(',')[1] : result;
          if (!base64) {
            setCloneError('The selected audio file is empty. Choose a file with speech.');
            return;
          }
          armCloneReferenceDetection();
          setCloneAudioBase64(base64);
          assessReferenceClip(base64);
        };
        reader.onerror = () => setCloneError('Failed to read the selected audio file. Try another file.');
        reader.readAsDataURL(file);
      }
    }
  };


  const handleFetchCloneUrl = async () => {
    const trimmed = cloneSourceUrl.trim();
    if (!trimmed || isFetchingUrl) return;
    setIsFetchingUrl(true);
    setCloneError(null);
    setPreviewError(null);
    try {
      const fetched = await api.fetchRemoteAudioUrl(trimmed);
      const byteString = atob(fetched.audio_base64);
      const bytes = new Uint8Array(byteString.length);
      for (let i = 0; i < byteString.length; i++) {
        bytes[i] = byteString.charCodeAt(i);
      }
      const rawBlob = new Blob([bytes], { type: fetched.content_type || 'audio/wav' });
      clearCleanState();
      try {
        const result = await AudioProcessor.preprocessForCloning(rawBlob);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(result.wavBase64);
        assessReferenceClip(result.wavBase64);
        setAudioQuality(result.metrics);
        setCloneFileName(`${fetched.filename} (Enhanced 24kHz Studio WAV)`);
      } catch {
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(rawBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(fetched.audio_base64);
        assessReferenceClip(fetched.audio_base64);
        setCloneFileName(fetched.filename);
      }
    } catch (err: any) {
      setCloneError(err?.message || 'Failed fetching audio from URL.');
    } finally {
      setIsFetchingUrl(false);
    }
  };

  const handleServerTranscribeClone = async () => {
    if (!cloneAudioBase64 || isServerTranscribing || isDetectingCloneLanguage) return;
    autoDetectionAttemptRef.current = cloneAudioBase64;
    await runCloneTranscription(cloneAudioBase64, false);
  };

  const handleCloneSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneName || !cloneAudioBase64) return;
    setIsCloning(true);
    setCloneError(null);
    try {
      // "Auto-detect" means the *reference clip*, so the server decides from the
      // reference transcript. It used to inherit the language of whatever text
      // happened to be in the main synthesis box, which mislabelled the profile.
      const resolvedLang = cloneLanguage;

      const isGuidedCalibration = cloneMode === 'record' && cloneCaptureStyle === 'guided';
      const res = await api.cloneVoice({
        name: cloneName,
        engine_id: 'qwen3-tts',
        reference_audio_base64: cloneAudioBase64,
        reference_transcript: cloneTranscript || undefined,
        additional_reference_audio_base64: additionalSamples.length > 0
          ? additionalSamples.map((s) => s.base64)
          : undefined,
        gender: cloneGender,
        language: resolvedLang,
        allow_tone_match: cloneAllowToneMatch,
        metadata: {
          num_step: refinementSteps.toString(),
          precision: audioPrecision.toString(),
          calibration_mode: isGuidedCalibration ? 'guided-script' : cloneCaptureStyle,
          ...(isGuidedCalibration ? { calibration_script_id: activeCalibrationScript.id } : {}),
        },
      });

      const isToneMatchProfile =
        res.metadata?.cloning_mode === 'tone-match' || res.metadata?.zero_shot === 'false';
      const sampleLabel =
        additionalSamples.length > 0
          ? `${1 + additionalSamples.length} reference samples`
          : 'reference sample';
      const newVoice: Voice = {
        id: res.id,
        name: `${cloneName} (Cloned)`,
        engine_id: 'qwen3-tts',
        language: res.language || resolvedLang,
        gender: cloneGender,
        sample_rate_hz: 24000,
        tags: isToneMatchProfile
          ? ['cloned', 'tone-match', 'non-neural', 'cross-lingual']
          : ['cloned', 'reference-conditioned', 'cross-lingual'],
        description: isToneMatchProfile
          ? `Non-neural Tone Match profile (Edge-TTS + DSP heuristics, not neural cloning) generated from ${sampleLabel} (${res.language || resolvedLang})`
          : `Neural reference-conditioned voice profile generated from ${sampleLabel} (${res.language || resolvedLang})`,
        similarity_score: res.similarity_score,
        version: res.version,
        sample_count: res.sample_count,
      };
      onVoiceCloned(newVoice, res.metadata?.cloning_warning);
      onClose();
      setCloneDetectNotice(null);
      setCloneName('');
      setCloneTranscript('');
      setCloneAudioBase64('');
      setCloneSourceUrl('');
      setCloneFileName('');
      setCloneLanguage('AUTO');
      setCloneAllowToneMatch(false);
      setCalibrationScriptIdx(0);
      setCalibrationTranscriptSynced(false);
      setAdditionalSamples([]);
      resetRecording();
    } catch (err: any) {
      console.error('Cloning error:', err);
      setCloneError(err?.message || 'Voice cloning failed. Verify the backend server and audio sample.');
    } finally {
      setIsCloning(false);
    }
  };

  const handleLoadDemoSample = async (type: 'broadcaster' | 'dispatcher') => {
    try {
      setCloneError(null);
      setPreviewError(null);
      clearCleanState();
      const demo = await AudioProcessor.createDemoReferenceSample(type);
      if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
      setRecordedAudioUrl(URL.createObjectURL(demo.wavBlob));
      armCloneReferenceDetection();
      setCloneAudioBase64(demo.wavBase64);
      assessReferenceClip(demo.wavBase64);
      setAudioQuality(demo.metrics);
      // Only suggest a name from the demo when the user has not typed one —
      // loading a reference clip must not silently replace their choice.
      if (!cloneName.trim()) setCloneName(demo.name);
      setCalibrationTranscriptSynced(false);
      setCloneTranscript(demo.transcript);
      setCloneFileName(`${demo.name} (Enhanced 24kHz Reference WAV)`);
      setCloneMode('upload');
    } catch (err) {
      console.error(err);
    }
  };

  if (!isOpen) return null;

  return (
        <div
          ref={cloneModalRef}
          tabIndex={-1}
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-md p-4 sm:p-6 overflow-y-auto focus:outline-none"
          role="dialog"
          aria-modal="true"
          aria-label="Voice Cloning Studio"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeCloneModal(false);
          }}
        >
          <div className="bg-surface border border-line-strong rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col shadow-xl animate-in fade-in zoom-in-95 duration-150 overflow-hidden">
            {/* Header: shrink-0 */}
            <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 rounded-lg bg-elevated border border-line text-content-muted">
                  <Mic className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content">
                    {simpleMode ? 'Create a voice' : 'Voice Cloning Studio'}
                  </h3>
                  <p className="text-2xs text-content-secondary">
                    {simpleMode
                      ? 'Record or upload a short, clear clip of any voice.'
                      : 'Record or upload a clean voice clip to clone any voice offline.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => onOpenTips()}
                  className="vf-btn h-7 px-2.5 text-2xs font-mono group"
                  title="Reference Audio & 100% Realism Tips"
                >
                <div className="w-3.5 h-3.5 rounded-full bg-elevated border border-line flex items-center justify-center text-2xs font-bold text-content-secondary">
                    i
                  </div>
                  <span>Clone Tips</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeCloneModal(false)}
                  aria-label="Close Voice Cloning Studio"
                  className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Form: flex-1 flex flex-col min-h-0 */}
            <form onSubmit={handleCloneSubmit} className="flex-1 flex flex-col min-h-0">
              {/* Scrollable Body */}
              <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1 vf-scroll">
                {/* Step 1: Identity & Target Language */}
                <div className="bg-well border border-line rounded-lg p-3 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div className="sm:col-span-5">
                      <label htmlFor="vox-clone-name-input" className="block text-2xs font-semibold text-content-secondary mb-1">
                        Voice Name *
                      </label>
                      <input
                        id="vox-clone-name-input"
                        type="text"
                        required
                        value={cloneName}
                        onChange={(e) => setCloneName(e.target.value)}
                        placeholder="e.g. Rachel Nova"
                        className="vf-input w-full h-9 px-3 text-xs"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-2xs font-semibold text-content-secondary mb-1">
                        Voice Profile
                      </label>
                      <div className="grid grid-cols-3 gap-1 h-9 bg-surface border border-line rounded-lg p-0.5">
                        {(['neutral', 'female', 'male'] as const).map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => setCloneGender(g)}
                            className={`rounded-md text-2xs font-medium capitalize transition-colors ${
                              cloneGender === g
                                ? 'bg-elevated text-content font-semibold'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            {g}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sm:col-span-4">
                      <label htmlFor="vox-clone-lang-select" className="block text-2xs font-semibold text-content-secondary mb-1">
                        Language
                      </label>
                      <StudioSelect
                        id="vox-clone-lang-select"
                        aria-label="Reference language"
                        value={cloneLanguage}
                        searchable
                        searchPlaceholder={`Filter ${ALL_646_LANGUAGES.length} languages…`}
                        onChange={(nextLanguage) => {
                          cloneDetectionAbortRef.current?.abort();
                          cloneDetectionAbortRef.current = null;
                          cloneDetectionSeqRef.current += 1;
                          setIsDetectingCloneLanguage(false);
                          setIsServerTranscribing(false);
                          autoDetectedLanguageRef.current = null;
                          autoDetectionAttemptRef.current = null;
                          cloneLanguageRef.current = nextLanguage;
                          setDetectedCloneLanguage(null);
                          setCloneDetectNotice(null);
                          setCloneLanguage(nextLanguage);
                          setCalibrationScriptIdx(0);
                        }}
                        options={ALL_646_LANGUAGES.map((lang): StudioSelectOption<string> => ({
                          value: lang.code,
                          label: lang.name,
                          badge: lang.code,
                        }))}
                      />
                    </div>
                  </div>

                  {isDetectingCloneLanguage && (
                    <div className="flex items-center gap-1.5 text-2xs font-mono text-content" role="status">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span>Detecting language from reference clip…</span>
                    </div>
                  )}

                  {cloneDetectNotice && !isDetectingCloneLanguage && (
                    <div className="flex items-start gap-1.5 text-2xs font-mono text-content-secondary" role="status">
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-content" />
                      <span>{cloneDetectNotice}</span>
                    </div>
                  )}

                  {detectedCloneLanguage && !isDetectingCloneLanguage && (() => {
                    const option = detectedLanguageOption(detectedCloneLanguage.code);
                    const label = option ? `${option.flag} ${option.name}` : detectedCloneLanguage.code;
                    const confidence =
                      typeof detectedCloneLanguage.probability === 'number'
                        ? ` · ${Math.round(detectedCloneLanguage.probability * 100)}% confidence`
                        : '';
                    return (
                      <div className="flex items-center gap-1.5 text-2xs font-mono text-content-secondary" role="status">
                        <CheckCircle2 className="w-3 h-3 shrink-0 text-success" />
                        <span>
                          Detected from clip: {label} ({detectedCloneLanguage.code}){confidence}
                        </span>
                      </div>
                    );
                  })()}

                  {runtimeStatusError && !runtimeStatus && (
                    <div
                      role="alert"
                      className="pt-1.5 border-t border-line/60 text-2xs font-mono text-danger"
                    >
                      Runtime status unavailable: {runtimeStatusError}. Retrying…
                    </div>
                  )}

                  {runtimeStatus?.python_warning && (
                    <div
                      role="alert"
                      className="pt-1.5 border-t border-line/60 text-2xs text-danger space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>{runtimeStatus.python_warning}</span>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn h-6 px-2 text-2xs shrink-0 text-content"
                        >
                          Open Runtime Setup
                        </button>
                      </div>
                    </div>
                  )}

                  {!neuralRunning && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line/60 text-2xs text-content-secondary">
                      <span>
                        {neuralStarting
                          ? simpleMode
                            ? 'Preparing voice cloning… you can finish this as soon as it’s ready.'
                            : 'Sidecar loading OmniVoice weights… neural cloning activates automatically when ready.'
                          : simpleMode
                          ? runtimeStatus?.python_packages.omnivoice
                            ? 'Voice cloning isn’t running yet. Start it below, or use the quick online option.'
                            : 'Voice cloning isn’t installed yet. Turn on the quick online option below or open Setup.'
                          : `Sidecar offline · neural cloning unavailable${runtimeStatus?.python_packages.omnivoice ? '; start sidecar for OmniVoice, or opt in to non-neural Tone Match.' : '; enable Tone Match opt-in for Edge-TTS + DSP.'}`}
                      </span>
                      {!neuralStarting && runtimeStatus?.python_packages.omnivoice && (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => onStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn h-7 px-2.5 text-2xs font-mono shrink-0"
                        >
                          {runtimeActionBusy === 'start-omnivoice'
                            ? 'Starting…'
                            : simpleMode
                            ? 'Start cloning'
                            : 'Start Sidecar'}
                        </button>
                      )}
                    </div>
                  )}
                  {neuralRunning && neuralReady && (
                    <div className="pt-1.5 border-t border-line/60 text-2xs text-content-secondary space-y-1">
                      <div className="font-mono">
                        Local voice engine ready: {neuralBackendLabel || getEngineBackendDisplayName(neuralSidecar?.backend)}
                        {neuralDeviceDetail ? ` · ${neuralDeviceDetail}` : ''} · {neuralSidecar?.cloning_capable ? 'voice cloning ready' : 'cloning unsupported by current engine'}
                      </div>
                      {String(neuralSidecar?.device || '').toLowerCase() === 'cpu' && (
                        <p className="text-content-muted">
                          {neuralSidecar?.device_fallback
                            ? 'GPU load failed; running on CPU fallback. '
                            : 'Running on CPU. '}
                          Short clips usually take 15–60s. Pick Fast (16) under Quality options for quicker previews.
                        </p>
                      )}
                    </div>
                  )}
                  {neuralRunning && !neuralReady && neuralSidecar?.error && (() => {
                    const friendly = formatFriendlyCloneError(neuralSidecar.error);
                    if (
                      cloneError &&
                      formatFriendlyCloneError(cloneError).summary === friendly.summary
                    ) {
                      return null;
                    }
                    return (
                      <div className="pt-1.5 border-t border-line/60 text-2xs text-danger space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>{friendly.summary}</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={runtimeActionBusy !== null}
                              onClick={() => onRestartSidecarQuick()}
                              className="vf-btn vf-btn-primary h-6 px-2 text-2xs shrink-0"
                            >
                              {runtimeActionBusy === 'start-omnivoice' ? 'Restarting…' : 'Restart Engine'}
                            </button>
                            {friendly.suggestSetup && (
                              <button
                                type="button"
                                onClick={() => dispatch(setWizardOpen(true))}
                                className="vf-btn h-6 px-2 text-2xs shrink-0"
                              >
                                Open Runtime Setup
                              </button>
                            )}
                          </div>
                        </div>
                        {friendly.detail && (
                          <details className="text-content-muted">
                            <summary className="cursor-pointer select-none hover:text-content-secondary">
                              Technical details
                            </summary>
                            <p className="font-mono break-all pt-1">{friendly.detail}</p>
                          </details>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Step 2: Reference Capture */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center bg-ink-900 p-0.5 rounded-lg border border-line text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setCloneMode('record');
                          resetRecording();
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                          cloneMode === 'record'
                            ? 'bg-elevated text-content font-semibold shadow-elev1'
                            : 'text-content-muted hover:text-content'
                        }`}
                      >
                        <Mic className="w-3.5 h-3.5" />
                        <span>Microphone</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCloneMode('upload');
                          resetRecording();
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                          cloneMode === 'upload'
                            ? 'bg-elevated text-content font-semibold shadow-elev1'
                            : 'text-content-muted hover:text-content'
                        }`}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload File</span>
                      </button>
                      {!simpleMode && (
                        <button
                          type="button"
                          onClick={() => {
                            setCloneMode('url');
                            resetRecording();
                          }}
                          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                            cloneMode === 'url'
                              ? 'bg-elevated text-content font-semibold shadow-elev1'
                              : 'text-content-muted hover:text-content'
                          }`}
                        >
                          <Globe className="w-3.5 h-3.5" />
                          <span>From URL</span>
                        </button>
                      )}
                    </div>

                    {!simpleMode && (
                      <div className="flex items-center gap-1.5 text-2xs font-mono">
                        <span className="text-content-muted">Demo:</span>
                        <button
                          type="button"
                          onClick={() => handleLoadDemoSample('broadcaster')}
                          className="vf-btn h-7 px-2.5 text-2xs"
                        >
                          Host (5.5s)
                        </button>
                        <button
                          type="button"
                          onClick={() => handleLoadDemoSample('dispatcher')}
                          className="vf-btn h-7 px-2.5 text-2xs"
                        >
                          Dispatch (4.8s)
                        </button>
                      </div>
                    )}
                  </div>

                  {cloneMode === 'record' ? (
                    <div className="border border-line bg-well rounded-lg p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1 bg-surface p-0.5 rounded-lg border border-line text-2xs">
                          <button
                            type="button"
                            disabled={isRecording}
                            onClick={() => {
                              setCloneCaptureStyle('guided');
                              setShowCloneTranscriptEditor(false);
                            }}
                            className={`px-2 py-1 rounded-md font-medium transition-colors ${
                              cloneCaptureStyle === 'guided'
                                ? 'bg-elevated text-content border border-line'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            Guided Script
                          </button>
                          <button
                            type="button"
                            disabled={isRecording}
                            onClick={() => {
                              setCloneCaptureStyle('freeform');
                              setShowCloneTranscriptEditor(true);
                              if (calibrationTranscriptSynced) {
                                setCloneTranscript('');
                                setCalibrationTranscriptSynced(false);
                              }
                            }}
                            className={`px-2 py-1 rounded-md font-medium transition-colors ${
                              cloneCaptureStyle === 'freeform'
                                ? 'bg-elevated text-content shadow-elev1'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            Freeform
                          </button>
                        </div>

                        {cloneCaptureStyle === 'guided' && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-2xs font-mono text-content-secondary bg-surface border border-line px-2 py-0.5 rounded">
                              {activeCalibrationScript.langLabel} · {activeCalibrationScript.targetSecondsRange[0]}–{activeCalibrationScript.targetSecondsRange[1]}s
                            </span>
                            {calibrationScriptsForLang.length > 1 && (
                              <button
                                type="button"
                                disabled={isRecording}
                                onClick={() => setCalibrationScriptIdx((idx) => idx + 1)}
                                className="vf-btn h-7 px-2.5 text-2xs font-mono disabled:opacity-40"
                                title="Load an alternate calibration passage in this language"
                              >
                                <RefreshCw className="w-3 h-3" />
                                <span>Next passage</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {cloneCaptureStyle === 'guided' ? (
                        <div className="space-y-1.5">
                          <div
                            dir="auto"
                            className={`rounded-lg border p-3 text-sm leading-relaxed text-content select-text transition-colors ${
                              isRecording
                                ? 'bg-ink-900 border-line-strong shadow-inner'
                                : 'bg-surface border-line'
                            }`}
                          >
                            {activeCalibrationScript.text}
                          </div>
                          {(cloneLanguage === 'AUTO' || activeCalibrationScript.isFallbackEnglish) && (
                            <p className="text-2xs text-content-muted font-mono">
                              {cloneLanguage === 'AUTO'
                                ? 'Tip: choose your spoken language above to read in native script.'
                                : 'Native script unavailable for this dialect — English passage shown (or switch to Freeform).'}
                            </p>
                          )}
                        </div>
                      ) : (
                        <p className="text-2xs text-content-secondary">
                          Speak naturally for 8–18 seconds at a steady distance from your microphone.
                        </p>
                      )}

                      {!recordedAudioUrl && micDevices.length > 0 && (
                        <div className="flex items-center gap-2">
                          <span className="text-2xs font-mono text-content-secondary shrink-0">Mic:</span>
                          <StudioSelect
                            id="vox-mic-device"
                            aria-label="Microphone device"
                            size="sm"
                            searchable={false}
                            value={selectedMicDeviceId}
                            onChange={setSelectedMicDeviceId}
                            disabled={isRecording}
                            className="flex-1 min-w-0"
                            options={[
                              { value: '', label: 'System Default Microphone' },
                              ...micDevices.map((d, idx) => ({
                                value: d.deviceId,
                                label: d.label || `Microphone ${idx + 1}`,
                              })),
                            ]}
                          />
                        </div>
                      )}

                      {isRecording ? (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-line/70">
                          <div className="flex-1 space-y-2 min-w-0">
                            <div className="flex items-center gap-2 font-mono text-xs font-bold">
                              <span className="flex items-center gap-1.5 text-danger vf-tnum">
                                <span className="w-2 h-2 rounded-full bg-danger" />
                                <span>00:{recordingSeconds.toString().padStart(2, '0')} / 00:20</span>
                              </span>
                              <span
                                className={`text-2xs px-2 py-0.5 rounded border ${
                                  recordingSeconds >= 8
                                    ? 'bg-success/15 text-success border-success/40'
                                    : 'bg-elevated text-content border-line'
                                }`}
                              >
                                {recordingSeconds >= 8
                                  ? 'Optimal range (8–18s)'
                                  : cloneCaptureStyle === 'guided'
                                  ? 'Read passage aloud…'
                                  : 'Keep speaking (8–15s)…'}
                              </span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-center">
                              <div className="h-2.5 bg-well border border-line rounded-[3px] overflow-hidden relative">
                                <div
                                  className="absolute inset-y-0 bg-success/20 border-x border-success/40"
                                  style={{ left: '40%', width: '50%' }}
                                />
                                <div
                                  className={`h-full transition-all duration-300 relative z-10 ${
                                    recordingSeconds >= 8 ? 'bg-success' : 'bg-brand'
                                  }`}
                                  style={{ width: `${Math.min(100, (recordingSeconds / 20) * 100)}%` }}
                                />
                              </div>
                              <VuMeter level={micLevel / 100} label="In" showDbScale />
                            </div>
                            {micSilentWarning && (
                              <p className="text-2xs text-content font-mono">
                                No mic audio detected yet — verify input isn&apos;t muted.
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={stopRecording}
                            className="vf-btn vf-tint-danger h-9 px-4 text-xs shrink-0"
                          >
                            <Square className="w-3.5 h-3.5 fill-current" />
                            <span>Stop Recording</span>
                          </button>
                        </div>
                      ) : !recordedAudioUrl ? (
                        <div className="flex items-center justify-between gap-3 pt-2 border-t border-line/70">
                          <span className="text-2xs text-content-muted font-mono">
                            {cloneCaptureStyle === 'guided'
                              ? 'Press Record and read the passage aloud clearly.'
                              : 'Speak 8–15 seconds clearly into your microphone.'}
                          </span>
                          <button
                            type="button"
                            onClick={startRecording}
                            className="vf-btn vf-tint-danger h-8 px-4 text-xs shrink-0 font-medium"
                          >
                            <span className="w-2 h-2 rounded-full bg-danger shrink-0" aria-hidden />
                            <span>Start recording</span>
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between text-xs text-content-secondary pt-2 border-t border-line/70">
                          <span className="flex items-center space-x-1.5 text-success font-mono">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Recording Ready ({recordingSeconds}s)</span>
                          </span>
                          <button
                            type="button"
                            onClick={resetRecording}
                            className="flex items-center space-x-1 text-xs text-content-secondary hover:text-content transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Record Again</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : cloneMode === 'url' ? (
                    <div className="border border-line bg-well rounded-lg p-3.5 space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="url"
                          value={cloneSourceUrl}
                          onChange={(e) => setCloneSourceUrl(e.target.value)}
                          placeholder="https://example.com/voice-sample.wav or public video/audio URL"
                          className="vf-input flex-1 h-8 px-3 text-xs"
                        />
                        <button
                          type="button"
                          onClick={handleFetchCloneUrl}
                          disabled={isFetchingUrl || !cloneSourceUrl.trim()}
                          className="vf-btn vf-btn-primary h-8 px-3 text-xs disabled:opacity-50"
                        >
                          {isFetchingUrl ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>Fetching...</span>
                            </>
                          ) : (
                            <>
                              <Globe className="w-3.5 h-3.5" />
                              <span>Fetch Audio</span>
                            </>
                          )}
                        </button>
                      </div>
                      <p className="text-2xs text-content-muted font-mono">
                        {cloneFileName ? `Loaded: ${cloneFileName}` : 'Direct .wav/.mp3/.flac/.ogg links or clean speech media'}
                      </p>
                    </div>
                  ) : (
                    <label className="flex flex-col items-center justify-center border border-dashed border-line hover:border-line-strong bg-app rounded-lg p-5 cursor-pointer transition-colors group">
                      <Upload className="w-6 h-6 text-content-muted group-hover:text-content mb-2 transition-colors" />
                      <span className="text-xs text-content-secondary group-hover:text-content font-medium">
                        {cloneFileName ? cloneFileName : 'Select WAV, MP3, or FLAC reference audio'}
                      </span>
                      <span className="text-2xs text-content-muted font-mono mt-1">5–15 seconds clean speech recommended</span>
                      <input
                        type="file"
                        accept="audio/*"
                        onChange={handleFileChange}
                        className="hidden"
                      />
                    </label>
                  )}

                  {/* Shared Audio Sample Preview Player */}
                  {recordedAudioUrl && (
                    <div className="space-y-2 bg-surface p-3 rounded-lg border border-line">
                      <div className="flex items-center justify-between text-2xs font-mono text-content-secondary">
                        <span className="truncate text-success">
                          Reference Preview{cloneFileName ? `: ${cloneFileName}` : ''}
                        </span>
                        <button
                          type="button"
                          onClick={resetRecording}
                          className="flex items-center space-x-1 text-content-secondary hover:text-danger shrink-0 ml-2"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Clear</span>
                        </button>
                      </div>

                      <audio
                        ref={previewAudioRef}
                        src={recordedAudioUrl}
                        preload="metadata"
                        onPlay={() => setIsPreviewPlaying(true)}
                        onPause={() => setIsPreviewPlaying(false)}
                        onEnded={() => setIsPreviewPlaying(false)}
                        onError={() => {
                          setIsPreviewPlaying(false);
                          setPreviewError('Browser could not decode this audio preview format.');
                        }}
                        className="hidden"
                      />

                      <StudioAudioDeck
                        audioElement={previewAudioRef.current}
                        src={recordedAudioUrl}
                        isPlaying={isPreviewPlaying}
                        compact
                      />

                      {previewError && (
                        <div className="text-2xs text-danger font-mono">
                          {previewError}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Single Unified Audio Quality Summary Strip (merges client + neural check cleanly) */}
                  {(isAssessingQuality || cloneAssessment || audioQuality) && (
                    <div className="bg-well border border-line rounded-lg px-3 py-2.5 text-2xs font-mono space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-content-secondary">
                          {isAssessingQuality ? (
                            <span className="inline-flex items-center gap-1.5 text-content animate-pulse">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              <span>Analyzing signal clarity…</span>
                            </span>
                          ) : cloneAssessment ? (
                            <>
                              <span
                                className={`px-1.5 py-0.5 rounded border font-semibold capitalize ${
                                  cloneAssessment.clarity_rating === 'excellent'
                                    ? 'text-success bg-success/10 border-success/25'
                                    : cloneAssessment.clarity_rating === 'good'
                                    ? 'text-content-secondary bg-elevated border-line'
                                    : cloneAssessment.clarity_rating === 'fair'
                                    ? 'text-content bg-elevated border-line'
                                    : 'text-danger bg-danger/10 border-danger/25'
                                }`}
                              >
                                {cloneAssessment.clarity_rating}
                              </span>
                              {audioQuality && <span>{audioQuality.durationSeconds}s</span>}
                              <span>· SNR {cloneAssessment.snr_estimate_db.toFixed(1)} dB</span>
                              <span>· {cloneAssessment.clipping_detected ? 'Clipped' : 'Clean headroom'}</span>
                            </>
                          ) : audioQuality ? (
                            <>
                              <span className="text-success font-semibold capitalize">{audioQuality.clarityRating}</span>
                              <span>· {audioQuality.durationSeconds}s</span>
                              <span>· ~{audioQuality.snrEstimateDb} dB SNR</span>
                              <span>· Peak {audioQuality.peakDbfs} dBFS</span>
                            </>
                          ) : null}
                        </div>
                        <span className="text-content-muted">24kHz WAV ready</span>
                      </div>
                      {cloneAssessment?.recommendations?.[0] && (
                        <div className="text-content-muted truncate">
                          Tip: {cloneAssessment.recommendations[0]}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Non-destructive server-side Auto-Clean preview/apply */}
                  {cloneAudioBase64 && (
                    <div
                      data-testid="auto-clean-panel"
                      className="bg-well border border-line rounded-lg px-3 py-2.5 text-2xs font-mono space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-content-secondary">
                          <Eraser className="w-3.5 h-3.5 text-content" />
                          <span className="text-content font-semibold">Auto-clean reference</span>
                          <span className="text-content-muted hidden sm:inline">· rumble cut, silence trim, peak normalize</span>
                        </div>
                        {!cleanPreview && !preCleanSnapshot && (
                          <button
                            type="button"
                            data-testid="auto-clean-reference"
                            onClick={() => void handleCleanReference()}
                            disabled={isCleaningReference}
                            className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-50"
                          >
                            {isCleaningReference ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                <span>Cleaning…</span>
                              </>
                            ) : (
                              <>
                                <Eraser className="w-3 h-3" />
                                <span>Preview clean</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>

                      {cleanPreview && cleanPreviewUrl && (
                        <div
                          data-testid="auto-clean-preview"
                          className="rounded-md border border-line bg-surface p-2.5 space-y-2"
                        >
                          <div className="text-content-secondary">
                            Preview only — original clip stays untouched until you apply.
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-0.5 text-content-muted">
                            <span>
                              Before: {cleanPreview.original_metrics.duration_seconds.toFixed(2)}s · peak{' '}
                              {cleanPreview.original_metrics.peak_dbfs.toFixed(1)} dBFS · SNR{' '}
                              {cleanPreview.original_metrics.snr_estimate_db.toFixed(1)} dB
                            </span>
                            <span className="text-content-secondary">
                              After: {cleanPreview.cleaned_metrics.duration_seconds.toFixed(2)}s · peak{' '}
                              {cleanPreview.cleaned_metrics.peak_dbfs.toFixed(1)} dBFS · SNR{' '}
                              {cleanPreview.cleaned_metrics.snr_estimate_db.toFixed(1)} dB
                            </span>
                          </div>
                          {cleanPreview.changes.length > 0 && (
                            <ul className="space-y-0.5 text-content-secondary">
                              {cleanPreview.changes.map((change, idx) => (
                                <li key={idx}>· {change}</li>
                              ))}
                            </ul>
                          )}
                          <audio
                            ref={cleanPreviewAudioRef}
                            src={cleanPreviewUrl}
                            preload="metadata"
                            onPlay={() => setIsCleanPreviewPlaying(true)}
                            onPause={() => setIsCleanPreviewPlaying(false)}
                            onEnded={() => setIsCleanPreviewPlaying(false)}
                            onError={() => setIsCleanPreviewPlaying(false)}
                            className="hidden"
                          />
                          <StudioAudioDeck
                            audioElement={cleanPreviewAudioRef.current}
                            src={cleanPreviewUrl}
                            isPlaying={isCleanPreviewPlaying}
                            compact
                          />
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={clearCleanPreview}
                              className="vf-btn h-7 px-2.5 text-2xs"
                            >
                              Discard preview
                            </button>
                            <button
                              type="button"
                              data-testid="auto-clean-apply"
                              onClick={handleApplyCleanReference}
                              className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                            >
                              <Check className="w-3 h-3" />
                              <span>Use cleaned reference</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {preCleanSnapshot && cleanAppliedResult && (
                        <div
                          data-testid="auto-clean-applied"
                          className="rounded-md border border-success/25 bg-success/5 p-2.5 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-success">
                              Cleaned clip is active. Original clip is kept in memory until you restore or load a new reference.
                            </span>
                            <button
                              type="button"
                              data-testid="auto-clean-restore"
                              onClick={handleRestoreCleanReference}
                              className="vf-btn h-7 px-2.5 text-2xs shrink-0"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Restore original</span>
                            </button>
                          </div>
                          {cleanAppliedResult.changes.length > 0 && (
                            <div className="text-content-muted">
                              {cleanAppliedResult.changes.join(' · ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Step 3: Transcript Sync (Collapsed 1-liner when auto-matched to Guided Script) */}
                {cloneMode === 'record' &&
                cloneCaptureStyle === 'guided' &&
                calibrationTranscriptSynced &&
                !showCloneTranscriptEditor ? (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-success/10 border border-success/25 text-2xs font-mono text-success">
                    <span className="flex items-center gap-1.5 truncate">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        Reference transcript auto-matched to guided script ({activeCalibrationScript.wordCount} words)
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowCloneTranscriptEditor(true)}
                      className="text-content-secondary hover:text-content underline shrink-0"
                    >
                      Edit
                    </button>
                  </div>
                ) : (
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                      <label htmlFor="vox-clone-transcript" className="block text-2xs font-semibold text-content-secondary">
                        Reference Transcript{' '}
                        {isAutoTranscribing ? (
                          <span className="text-content font-mono animate-pulse">(Transcribing…)</span>
                        ) : cloneTranscript ? (
                          <span className="text-success font-mono">(Ready)</span>
                        ) : (
                          <span className="text-content-muted font-normal">(recommended)</span>
                        )}
                      </label>
                      <div className="flex items-center gap-2">
                        {calibrationTranscriptSynced && cloneMode === 'record' && cloneCaptureStyle === 'guided' && (
                          <button
                            type="button"
                            onClick={() => setShowCloneTranscriptEditor(false)}
                            className="text-2xs font-mono text-content-muted hover:text-content"
                          >
                            Hide
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleServerTranscribeClone}
                          disabled={!cloneAudioBase64 || isServerTranscribing || isDetectingCloneLanguage}
                          className="flex items-center space-x-1 px-2 py-0.5 rounded bg-surface hover:bg-raised border border-line hover:border-line-strong text-2xs font-mono text-content disabled:opacity-40 transition-colors"
                          title="Transcribe reference audio via backend Whisper sidecar and detect its language"
                        >
                          {isServerTranscribing || isDetectingCloneLanguage ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3 h-3" />
                          )}
                          <span>
                            {isDetectingCloneLanguage
                              ? 'Detecting...'
                              : isServerTranscribing
                              ? 'Transcribing...'
                              : 'Auto-Transcribe'}
                          </span>
                        </button>
                      </div>
                    </div>
                    <textarea
                      id="vox-clone-transcript"
                      dir="auto"
                      rows={2}
                      value={cloneTranscript}
                      onChange={(e) => {
                        setCalibrationTranscriptSynced(false);
                        setCloneTranscript(e.target.value);
                      }}
                      placeholder="What was spoken in the reference audio sample..."
                      className="vf-input w-full h-auto p-2.5 text-xs resize-none leading-relaxed"
                    />
                  </div>
                )}

                {/* Collapsible Advanced Controls (Steps, Precision, Extra Clips) */}
                {!simpleMode && (
                <div ref={cloneAdvancedRef} className="bg-well border border-line rounded-lg overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowCloneAdvanced((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-elevated/50 transition-colors"
                    aria-expanded={showCloneAdvanced}
                  >
                    <div className="flex items-center gap-2 text-xs font-medium text-content-secondary">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-content" />
                      <span>Quality &amp; Multi-Clip Options</span>
                    </div>
                    <div className="flex items-center gap-2 text-2xs font-mono text-content-muted">
                      <span>
                        {refinementSteps <= 16 ? 'Fast' : refinementSteps < 32 ? 'Balanced' : 'Studio'} ({refinementSteps}) · {audioPrecision}-bit
                        {additionalSamples.length > 0 ? ` · +${additionalSamples.length} clips` : ''}
                      </span>
                      {showCloneAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    </div>
                  </button>

                  {showCloneAdvanced && (
                    <div className="px-3.5 pb-3.5 pt-2 border-t border-line space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-2xs font-semibold text-content-secondary">Refinement Speed</span>
                        <div className="flex items-center gap-1 bg-surface p-0.5 rounded-lg border border-line text-2xs font-mono">
                          {[
                            { steps: 16, label: 'Fast (16)' },
                            { steps: 24, label: 'Balanced (24)' },
                            { steps: 32, label: 'Studio (32)' },
                            { steps: 48, label: 'Max (48)' },
                          ].map((preset) => (
                            <button
                              key={preset.steps}
                              type="button"
                              onClick={() => onRefinementStepsChange(preset.steps)}
                              className={`px-2 py-0.5 rounded transition-colors ${
                                refinementSteps === preset.steps
                                  ? 'bg-elevated text-content font-semibold'
                                  : 'text-content-muted hover:text-content'
                              }`}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <StudioFader
                        label="Custom steps"
                        min={8}
                        max={64}
                        step={4}
                        defaultValue={24}
                        value={refinementSteps}
                        onChange={onRefinementStepsChange}
                        valueDisplay={`${refinementSteps} steps`}
                      />

                      <div>
                        <label className="block text-2xs text-content-secondary font-semibold mb-1">
                          WAV Export Precision
                        </label>
                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { bits: 16, label: '16-bit', desc: 'Standard' },
                            { bits: 24, label: '24-bit', desc: 'Editing' },
                            { bits: 32, label: '32-bit float', desc: 'Archival' },
                          ].map((p) => (
                            <button
                              key={p.bits}
                              type="button"
                              onClick={() => onAudioPrecisionChange(p.bits as 16 | 24 | 32)}
                              className={`p-2 rounded-lg border text-left transition-all ${
                                audioPrecision === p.bits
                                  ? 'bg-elevated border-brand text-content font-semibold'
                                  : 'bg-surface border-line text-content-secondary hover:border-line-strong'
                              }`}
                            >
                              <div className="text-2xs font-medium">{p.label}</div>
                              <div className="text-2xs text-content-muted font-mono">{p.desc}</div>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-2xs font-semibold text-content-secondary">
                            Extra Reference Clips (optional, up to 7)
                          </span>
                          {additionalSamples.length > 0 && (
                            <span className="text-2xs font-mono text-content">
                              {additionalSamples.length} / 7 added
                            </span>
                          )}
                        </div>
                        {additionalSamples.length > 0 && (
                          <div className="space-y-1 mb-2">
                            {additionalSamples.map((s) => (
                              <div
                                key={s.id}
                                className="flex items-center justify-between bg-surface border border-line rounded-lg px-2.5 py-1.5"
                              >
                                <span className="text-2xs font-mono text-content-secondary truncate flex-1 mr-2">{s.name}</span>
                                <button
                                  type="button"
                                  onClick={() => setAdditionalSamples((prev) => prev.filter((x) => x.id !== s.id))}
                                  className="p-0.5 rounded text-content-muted hover:text-danger transition-colors shrink-0"
                                  aria-label={`Remove sample ${s.name}`}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        {additionalSamples.length < 7 && (
                          <button
                            type="button"
                            onClick={() => additionalSampleInputRef.current?.click()}
                            className="w-full flex items-center justify-center space-x-1.5 py-1.5 px-3 rounded-lg bg-surface border border-dashed border-line-strong hover:border-line-strong text-content-muted hover:text-content text-2xs font-mono transition-colors"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Add extra reference clip</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <input
                    ref={additionalSampleInputRef}
                    type="file"
                    accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      try {
                        const result = await AudioProcessor.preprocessForCloning(file);
                        setAdditionalSamples((prev) => [
                          ...prev,
                          { id: generateCryptoSafeId('clip'), name: file.name, base64: result.wavBase64 },
                        ]);
                      } catch {
                        const reader = new FileReader();
                        reader.onloadend = () => {
                          const r = reader.result;
                          if (typeof r !== 'string') {
                            setCloneError(`Could not read ${file.name}. Try another clip.`);
                            return;
                          }
                          const b64 = r.includes(',') ? r.split(',')[1] : r;
                          if (!b64) {
                            setCloneError(`${file.name} is empty. Choose a clip with speech.`);
                            return;
                          }
                          setAdditionalSamples((prev) => [
                            ...prev,
                            { id: generateCryptoSafeId('clip'), name: file.name, base64: b64 },
                          ]);
                        };
                        reader.onerror = () => setCloneError(`Could not read ${file.name}. Try another clip.`);
                        reader.readAsDataURL(file);
                      }
                      if (e.target) e.target.value = '';
                    }}
                  />
                </div>
                )}
              </div>

              {/* Sticky Modal Footer */}
              <div className="p-4 border-t border-line bg-ink-900 shrink-0">
                {cloneOpActive && (
                  <div
                    role="status"
                    className="mb-2.5 px-3 py-2 rounded-lg bg-surface border border-line text-content-secondary text-xs flex items-center gap-2 font-mono"
                  >
                    <Loader2 className="w-4 h-4 animate-spin shrink-0 text-content" />
                    <span className="vf-tnum">
                      {isCloning
                        ? `Extracting voice profile… ${cloneOpElapsedSecs}s`
                        : isDetectingCloneLanguage
                        ? `Detecting reference language with Whisper… ${cloneOpElapsedSecs}s`
                        : `Transcribing reference clip with Whisper… ${cloneOpElapsedSecs}s`}
                    </span>
                  </div>
                )}
                {cloneError && (() => {
                  const friendly = formatFriendlyCloneError(cloneError);
                  return (
                    <div
                      role="alert"
                      className="mb-2.5 px-3 py-2 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertTriangle className="w-4 h-4 shrink-0 text-danger mt-0.5" />
                          <span>{friendly.summary}</span>
                        </div>
                        {friendly.suggestSetup && (
                          <button
                            type="button"
                            onClick={() => dispatch(setWizardOpen(true))}
                            className="vf-btn h-7 px-2.5 text-2xs shrink-0 text-content"
                          >
                            Runtime Setup
                          </button>
                        )}
                      </div>
                      {friendly.detail && (
                        <details className="pl-6 text-2xs text-content-muted">
                          <summary className="cursor-pointer select-none hover:text-content-secondary">
                            Technical details
                          </summary>
                          <p className="font-mono break-all pt-1">{friendly.detail}</p>
                        </details>
                      )}
                    </div>
                  );
                })()}
                {additionalSamples.length > 0 && (
                  <p className="text-2xs font-mono text-content mb-2 text-right">
                    Using {1 + additionalSamples.length} reference samples — embedding centroid will be averaged for higher accuracy.
                  </p>
                )}
                <div className="mb-2.5 rounded-lg border border-line bg-surface px-3 py-2 text-2xs">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cloneAllowToneMatch}
                      onChange={(e) => setCloneAllowToneMatch(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span className="text-content-secondary">
                      {simpleMode ? (
                        <>
                          <strong className="text-content">Use quick online voice match</strong> — works right away while offline cloning isn&apos;t ready.
                        </>
                      ) : (
                        <>
                          <strong className="text-content">Use instant Tone Match fallback (cloud Edge-TTS + tuning)</strong> — works immediately when the local voice cloning engine is not ready.
                        </>
                      )}
                    </span>
                  </label>
                  {cloneAllowToneMatch && (
                    <p role="note" className="mt-1.5 pl-5 text-2xs text-content-muted leading-snug">
                      {simpleMode
                        ? 'Uses Microsoft’s online voice service to approximate this voice (text is sent online).'
                        : "Edge cloud disclosure: Tone Match is not neural voice cloning. It synthesizes with Microsoft Edge online TTS (text is sent to Microsoft's online relay) and applies local DSP timbre/prosody matching."}
                    </p>
                  )}
                </div>
                {!simpleMode && (
                  <p className="text-2xs text-content-muted mb-2 text-right leading-snug">
                    Record or upload clean speech without background music for best voice similarity. Enable vocal isolation in Synthesis if your clip has music.
                  </p>
                )}
                <div className="flex items-center justify-end space-x-3">
                <button
                  type="button"
                  onClick={() => closeCloneModal(true)}
                  className="vf-btn h-8 px-3"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isCloning ||
                    !cloneName ||
                    !cloneAudioBase64 ||
                    Boolean(audioQuality?.isSilent || cloneAssessment?.is_silent)
                  }
                  title={
                    audioQuality?.isSilent || cloneAssessment?.is_silent
                      ? 'Reference clip is silent — record or upload audible speech first'
                      : undefined
                  }
                  className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
                >
                  {isCloning ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{simpleMode ? 'Creating voice…' : 'Extracting Profile...'}</span>
                    </>
                  ) : (
                    <>
                      <Mic className="w-3.5 h-3.5" />
                      <span>
                        {simpleMode
                          ? 'Create voice'
                          : `Clone Profile${additionalSamples.length > 0 ? ` (${1 + additionalSamples.length} samples)` : ''}`}
                      </span>
                    </>
                  )}
                </button>
                </div>
              </div>
            </form>
          </div>
        </div>
  );
};
