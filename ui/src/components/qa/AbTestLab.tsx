import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Award, Loader2, Scale, Eye, EyeOff, Star, ShieldCheck, Upload, FileAudio, Square, X } from 'lucide-react';
import { AbTestComparison, Voice } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
import { StudioAudioDeck, StudioFader, StudioSelect, StudioSelectOption } from '../common/StudioControls';
import { api, isAbortError } from '../../services/api';
import { getEngineDisplayName } from '../../services/engineMetadata';
import { useAppSelector } from '../../store';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';
import { getVoiceFallbackDisplayName } from '../../utils/voiceHelpers';

interface AbTestLabProps {
  voices: Voice[];
}

/** Backend caps base64 payloads at 32 MB characters (~24 MiB of raw audio). */
const MAX_WATERMARK_FILE_BYTES = 24 * 1024 * 1024;
const PREFERRED_A = ['en-US-AriaNeural', 'en-US-JennyNeural'];
const PREFERRED_B = ['en-US-GuyNeural', 'en-US-RyanNeural'];

function pickInitialVoices(list: Voice[]): { a: string; b: string } {
  const usable = list.filter((v) => v.engine_id !== 'mock-tts');
  const pool = usable.length > 0 ? usable : list;
  const ids = new Set(pool.map((v) => v.id));
  const a = PREFERRED_A.find((id) => ids.has(id)) ?? pool[0]?.id ?? 'en-US-AriaNeural';
  const b =
    PREFERRED_B.find((id) => ids.has(id) && id !== a) ??
    pool.find((v) => v.id !== a)?.id ??
    (a === 'en-US-GuyNeural' ? 'en-US-AriaNeural' : 'en-US-GuyNeural');
  return { a, b };
}

function base64ToWavBlob(encoded: string): Blob {
  const clean = encoded.includes(';base64,')
    ? encoded.slice(encoded.indexOf(';base64,') + 8)
    : encoded;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

export const AbTestLab: React.FC<AbTestLabProps> = ({ voices }) => {
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const [text, setText] = useState<string>(
    '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.'
  );

  const initialVoices = useMemo(() => pickInitialVoices(voices), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [voiceA, setVoiceA] = useState<string>(initialVoices.a);
  const [voiceB, setVoiceB] = useState<string>(initialVoices.b);
  const [speedA, setSpeedA] = useState<number>(1.0);
  const [speedB, setSpeedB] = useState<number>(1.0);
  const [pitchA, setPitchA] = useState<number>(0.0);
  const [pitchB, setPitchB] = useState<number>(0.0);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const abAbortRef = useRef<AbortController | null>(null);
  const [comparison, setComparison] = useState<AbTestComparison | null>(null);
  const [audioUrlA, setAudioUrlA] = useState<string | null>(null);
  const [audioUrlB, setAudioUrlB] = useState<string | null>(null);

  // Double-Blind QA Trial Mode State
  const [isBlindTest, setIsBlindTest] = useState<boolean>(false);
  const [isUnblinded, setIsUnblinded] = useState<boolean>(false);
  const [blindSwap, setBlindSwap] = useState<boolean>(false);
  const [ratingAlpha, setRatingAlpha] = useState<number>(0);
  const [ratingBeta, setRatingBeta] = useState<number>(0);
  const [syncVariant, setSyncVariant] = useState<'A' | 'B'>('A');
  const [syncAudioEl, setSyncAudioEl] = useState<HTMLAudioElement | null>(null);
  const [alphaAudioEl, setAlphaAudioEl] = useState<HTMLAudioElement | null>(null);
  const [betaAudioEl, setBetaAudioEl] = useState<HTMLAudioElement | null>(null);
  const syncAudioRef = useRef<HTMLAudioElement | null>(null);
  const attachSyncAudio = (el: HTMLAudioElement | null) => {
    syncAudioRef.current = el;
    setSyncAudioEl(el);
  };

  const usableVoices = useMemo(() => voices.filter((v) => v.engine_id !== 'mock-tts'), [voices]);
  const resolveVoiceLabel = (voiceId: string): string => {
    const match = voices.find((voice) => voice.id === voiceId);
    const name = match?.name?.trim();
    return name || getVoiceFallbackDisplayName(voiceId);
  };
  const voiceOptions = useMemo<StudioSelectOption<string>[]>(
    () =>
      sortVoicesFavoritesFirst(usableVoices.length > 0 ? usableVoices : voices, favoriteVoiceIds).map((v) => ({
        value: v.id,
        label: v.name,
        badge: v.language,
        keywords: `${v.engine_id} ${v.language}`,
        favorite: favoriteVoiceIds.includes(v.id),
      })),
    [usableVoices, voices, favoriteVoiceIds]
  );

  // Keep selections valid if the voice catalog loads asynchronously or changes.
  useEffect(() => {
    const pool = usableVoices.length > 0 ? usableVoices : voices;
    if (pool.length === 0) return;
    const ids = new Set(pool.map((v) => v.id));
    if (!ids.has(voiceA) || !ids.has(voiceB)) {
      const fallback = pickInitialVoices(pool);
      if (!ids.has(voiceA)) setVoiceA(fallback.a);
      if (!ids.has(voiceB)) {
        const nextA = ids.has(voiceA) ? voiceA : fallback.a;
        const nextB =
          fallback.b !== nextA || ids.size <= 1
            ? fallback.b
            : pool.find((v) => v.id !== nextA)?.id ?? fallback.b;
        setVoiceB(nextB);
      }
    }
  }, [voices, usableVoices, voiceA, voiceB]);

  const switchSyncDeckVariant = (next: 'A' | 'B') => {
    if (next === syncVariant) return;
    const el = syncAudioRef.current;
    const prevTime = el?.currentTime || 0;
    const wasPlaying = el ? !el.paused && !el.ended : false;
    setSyncVariant(next);
    window.requestAnimationFrame(() => {
      const audio = syncAudioRef.current;
      if (!audio) return;
      const resume = () => {
        const duration =
          Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : prevTime;
        audio.currentTime = Math.min(prevTime, Math.max(0, duration - 0.05));
        if (wasPlaying) {
          audio.play().catch(() => {
            // Autoplay may be blocked after a source swap; the user can press play again.
          });
        }
      };
      if (audio.readyState >= 1) {
        resume();
      } else {
        audio.addEventListener('loadedmetadata', resume, { once: true });
      }
    });
  };

  // Audio Provenance & Watermark Verification State
  const [verifyingWatermark, setVerifyingWatermark] = useState<boolean>(false);
  const [watermarkResult, setWatermarkResult] = useState<{
    is_detected: boolean;
    confidence: number;
    payload?: number;
    signature_match: boolean;
    sample_rate: number;
    duration_seconds: number;
  } | null>(null);
  const [watermarkFileName, setWatermarkFileName] = useState<string>('');
  const [watermarkError, setWatermarkError] = useState<string>('');
  const [abError, setAbError] = useState<string>('');

  const handleVerifyWatermarkFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (verifyingWatermark) {
      e.target.value = '';
      return;
    }
    if (file.size === 0) {
      setWatermarkResult(null);
      setWatermarkError('The selected audio file is empty.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_WATERMARK_FILE_BYTES) {
      setWatermarkResult(null);
      setWatermarkError('Audio file exceeds the 24 MB WAV verification limit.');
      e.target.value = '';
      return;
    }
    const isWavName = /\.wav$/i.test(file.name);
    const isWavType =
      file.type === 'audio/wav' || file.type === 'audio/x-wav' || file.type === 'audio/wave';
    if (!isWavName && !isWavType) {
      setWatermarkResult(null);
      setWatermarkError('Watermark verification supports uncompressed WAV files only.');
      e.target.value = '';
      return;
    }
    setWatermarkError('');
    setWatermarkResult(null);

    try {
      setVerifyingWatermark(true);
      setWatermarkFileName(file.name);
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunkSize = 16384;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
      }
      const base64 = btoa(binary);
      const res = await api.verifyWatermark(base64);
      setWatermarkResult(res);
    } catch (err: any) {
      console.error('Watermark verification failed:', err);
      setWatermarkError(
        err?.message || 'Watermark detection failed. Check that the file is a valid PCM WAV file.'
      );
    } finally {
      setVerifyingWatermark(false);
      if (e.target) e.target.value = '';
    }
  };

  // Revoke each object URL only after React has swapped the audio element away from it.
  useEffect(() => {
    return () => {
      if (audioUrlA) URL.revokeObjectURL(audioUrlA);
    };
  }, [audioUrlA]);

  useEffect(() => {
    return () => {
      if (audioUrlB) URL.revokeObjectURL(audioUrlB);
    };
  }, [audioUrlB]);

  useEffect(() => {
    return () => {
      abAbortRef.current?.abort();
    };
  }, []);

  // Any change to the test configuration invalidates the previous report/audio.
  useEffect(() => {
    setComparison(null);
    setAudioUrlA(null);
    setAudioUrlB(null);
    setAbError('');
    setIsUnblinded(false);
    setRatingAlpha(0);
    setRatingBeta(0);
    setSyncVariant('A');
  }, [text, voiceA, voiceB, speedA, speedB, pitchA, pitchB]);

  const handleCancelEvaluation = () => {
    if (abAbortRef.current) {
      abAbortRef.current.abort();
      abAbortRef.current = null;
    }
    setIsRunning(false);
  };

  const handleRunEvaluation = async () => {
    if (!text.trim() || isRunning) return;
    abAbortRef.current?.abort();
    const controller = new AbortController();
    abAbortRef.current = controller;
    setIsRunning(true);
    setAbError('');
    setIsUnblinded(false);
    setRatingAlpha(0);
    setRatingBeta(0);
    setBlindSwap(Math.random() > 0.5);
    setSyncVariant('A');
    setComparison(null);
    setAudioUrlA(null);
    setAudioUrlB(null);

    try {
      // The API synthesizes each variant once and can return the exact WAVs used for metrics.
      const result = await api.runAbTest(
        {
          name: 'Interactive Voice QA Comparison',
          text,
          variant_a: { voice_id: voiceA, speed: speedA, pitch: pitchA },
          variant_b: { voice_id: voiceB, speed: speedB, pitch: pitchB },
        },
        controller.signal,
        { includeAudio: true }
      );
      if (abAbortRef.current !== controller || controller.signal.aborted) return;

      let blobA: Blob | null = null;
      let blobB: Blob | null = null;
      if (result.audio_a_base64) {
        try {
          blobA = base64ToWavBlob(result.audio_a_base64);
        } catch (err) {
          console.error('Failed to decode Variant A audio from A/B response:', err);
        }
      }
      if (result.audio_b_base64) {
        try {
          blobB = base64ToWavBlob(result.audio_b_base64);
        } catch (err) {
          console.error('Failed to decode Variant B audio from A/B response:', err);
        }
      }

      if (!blobA || !blobB) {
        // Backward-compatible fallback for older servers without include_audio support.
        const [fallbackA, fallbackB] = await Promise.all([
          blobA
            ? Promise.resolve(blobA)
            : api.synthesizeDirect({
                input: text,
                voice: voiceA,
                speed: speedA,
                pitch: pitchA,
                signal: controller.signal,
              }),
          blobB
            ? Promise.resolve(blobB)
            : api.synthesizeDirect({
                input: text,
                voice: voiceB,
                speed: speedB,
                pitch: pitchB,
                signal: controller.signal,
              }),
        ]);
        blobA = fallbackA;
        blobB = fallbackB;
      }
      if (abAbortRef.current !== controller || controller.signal.aborted) return;

      setComparison(result);
      setAudioUrlA(URL.createObjectURL(blobA));
      setAudioUrlB(URL.createObjectURL(blobB));
    } catch (err: any) {
      if (!isAbortError(err) && !controller.signal.aborted && abAbortRef.current === controller) {
        console.error('A/B evaluation failed:', err);
        setAbError(err?.message || 'A/B evaluation failed. Check engine status and try again.');
      }
    } finally {
      if (abAbortRef.current === controller) {
        abAbortRef.current = null;
        setIsRunning(false);
      }
    }
  };

  const canRun = text.trim().length > 0 && !isRunning;
  const hasAudio = Boolean(audioUrlA && audioUrlB);
  const totalClipping = comparison
    ? comparison.variant_a.metrics.clipping_samples_count +
      comparison.variant_b.metrics.clipping_samples_count
    : 0;
  const hasSilentOutput = comparison
    ? comparison.variant_a.metrics.is_silent || comparison.variant_b.metrics.is_silent
    : false;
  const fasterDeltaText = comparison
    ? comparison.faster_variant === 'EQUAL'
      ? 'Same speed'
      : `Variant ${comparison.faster_variant} faster by ${Math.abs(comparison.latency_delta_ms).toFixed(2)} ms`
    : '';

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
        overline="Automated QA"
        title="Voice & Engine A/B Testing Lab"
        description="Compare two voices side by side and check audio clarity."
        actions={
          <button
            type="button"
            onClick={() => {
              setIsBlindTest(!isBlindTest);
              setIsUnblinded(false);
            }}
            disabled={isRunning}
            aria-pressed={isBlindTest}
            className={isBlindTest ? 'vf-btn vf-tint-brand h-8' : 'vf-btn h-8'}
          >
            {isBlindTest ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>Hidden labels: {isBlindTest ? 'on' : 'off'}</span>
          </button>
        }
      />

      <div className="max-w-[1200px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-6 pb-36 space-y-5">
        {/* Input Text Box */}
        <section className="vf-panel overflow-hidden">
          <div className="vf-panel-header">
            <span className="vf-label">Test corpus</span>
            <span className="text-2xs font-mono text-content-muted">Shared across both variants</span>
          </div>
          <div className="p-4">
            <label htmlFor="ab-test-corpus" className="sr-only">
              Test Corpus / Sentence
            </label>
            <textarea
              id="ab-test-corpus"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={isRunning}
              className="vf-input w-full h-auto p-3 text-xs leading-relaxed resize-y disabled:opacity-50 disabled:cursor-not-allowed"
              placeholder="Enter benchmark text..."
            />
          </div>
        </section>

        {/* Side-by-side Variant Configuration */}
        <section className="vf-panel overflow-hidden">
          <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-line">
            {/* Variant A */}
            <div className="p-4 space-y-4">
              <div className="flex items-center justify-between border-b border-line pb-3">
                <span className="font-mono text-xs font-semibold text-content tracking-wider">
                  Variant A <span className="text-content-muted font-normal">(baseline)</span>
                </span>
                <span className="vf-chip text-2xs font-mono">Reference</span>
              </div>

              <div>
                <label htmlFor="ab-voice-a" className="block text-2xs font-mono text-content-secondary mb-1">
                  Voice model
                </label>
                <StudioSelect
                  id="ab-voice-a"
                  aria-label="Variant A voice model"
                  searchable
                  searchPlaceholder="Filter voices…"
                  size="sm"
                  value={voiceA}
                  onChange={setVoiceA}
                  disabled={isRunning}
                  options={voiceOptions}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <StudioFader
                  compact
                  label="Speed"
                  min={0.5}
                  max={2.0}
                  step={0.05}
                  defaultValue={1.0}
                  value={speedA}
                  onChange={setSpeedA}
                  disabled={isRunning}
                  valueDisplay={`${speedA.toFixed(2)}x`}
                />
                <StudioFader
                  compact
                  label="Pitch"
                  min={-12}
                  max={12}
                  step={0.5}
                  defaultValue={0}
                  value={pitchA}
                  onChange={setPitchA}
                  disabled={isRunning}
                  valueDisplay={`${pitchA > 0 ? `+${pitchA}` : pitchA} st`}
                />
              </div>
            </div>

            {/* Variant B */}
            <div className="p-4 space-y-4">
              <div className="flex items-center justify-between border-b border-line pb-3">
                <span className="font-mono text-xs font-semibold text-content tracking-wider">
                  Variant B <span className="text-content-muted font-normal">(challenger)</span>
                </span>
                <span className="vf-chip text-2xs font-mono">Candidate</span>
              </div>

              <div>
                <label htmlFor="ab-voice-b" className="block text-2xs font-mono text-content-secondary mb-1">
                  Voice model
                </label>
                <StudioSelect
                  id="ab-voice-b"
                  aria-label="Variant B voice model"
                  searchable
                  searchPlaceholder="Filter voices…"
                  size="sm"
                  value={voiceB}
                  onChange={setVoiceB}
                  disabled={isRunning}
                  options={voiceOptions}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <StudioFader
                  compact
                  label="Speed"
                  min={0.5}
                  max={2.0}
                  step={0.05}
                  defaultValue={1.0}
                  value={speedB}
                  onChange={setSpeedB}
                  disabled={isRunning}
                  valueDisplay={`${speedB.toFixed(2)}x`}
                />
                <StudioFader
                  compact
                  label="Pitch"
                  min={-12}
                  max={12}
                  step={0.5}
                  defaultValue={0}
                  value={pitchB}
                  onChange={setPitchB}
                  disabled={isRunning}
                  valueDisplay={`${pitchB > 0 ? `+${pitchB}` : pitchB} st`}
                />
              </div>
            </div>
          </div>

          {/* Synchronized A/B Switcher Deck (Non-blind mode or post-reveal) */}
          {(!isBlindTest || isUnblinded) && hasAudio && (
            <div className="border-t border-line bg-well px-4 py-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="vf-label">Synchronized A / B Audition Deck</span>
                <div className="vf-segment" role="tablist" aria-label="Active comparison track">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={syncVariant === 'A'}
                    onClick={() => switchSyncDeckVariant('A')}
                    className={`vf-segment-item h-7 font-mono ${syncVariant === 'A' ? 'is-active' : ''}`}
                  >
                    Listen A
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={syncVariant === 'B'}
                    onClick={() => switchSyncDeckVariant('B')}
                    className={`vf-segment-item h-7 font-mono ${syncVariant === 'B' ? 'is-active' : ''}`}
                  >
                    Listen B
                  </button>
                </div>
              </div>
              <audio
                ref={attachSyncAudio}
                src={(syncVariant === 'A' ? audioUrlA : audioUrlB) ?? undefined}
                className="hidden"
                preload="metadata"
              />
              <StudioAudioDeck
                audioElement={syncAudioEl}
                src={syncVariant === 'A' ? audioUrlA : audioUrlB}
                label={`Variant ${syncVariant}`}
                meta={syncVariant === 'A' ? voiceA : voiceB}
                compact
              />
            </div>
          )}
        </section>

        {abError && (
          <div
            role="alert"
            className="p-3 rounded-md bg-danger/10 border border-danger/30 text-danger text-xs font-mono flex items-start justify-between gap-3"
          >
            <span>{abError}</span>
            <button
              type="button"
              onClick={() => setAbError('')}
              aria-label="Dismiss A/B evaluation error"
              className="text-danger hover:text-content shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex justify-center items-center gap-2.5">
          <button
            type="button"
            onClick={handleRunEvaluation}
            disabled={!canRun}
            title={!text.trim() ? 'Enter test text first' : undefined}
            className="vf-btn vf-btn-primary h-9 px-5 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Running comparison…</span>
              </>
            ) : (
              <>
                <Scale className="w-3.5 h-3.5" />
                <span>{isBlindTest ? 'Start blind compare' : 'Compare voices'}</span>
              </>
            )}
          </button>
          {isRunning && (
            <button
              type="button"
              onClick={handleCancelEvaluation}
              className="vf-btn vf-tint-danger h-9 px-4"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Cancel</span>
            </button>
          )}
        </div>

        {/* Double-Blind Audition Deck */}
        {isBlindTest && hasAudio && !isUnblinded && (
          <section className="vf-panel overflow-hidden">
            <div className="vf-panel-header">
              <div className="flex items-center gap-2">
                <EyeOff className="w-3.5 h-3.5 text-content-muted" />
                <span className="vf-label">Blind audition session · randomized playback</span>
              </div>
              <span className="vf-chip vf-chip-amber text-2xs font-mono">Double-blind active</span>
            </div>

            <div className="p-4 space-y-4">
              <p className="text-xs text-content-secondary leading-relaxed">
                Listen to both anonymized samples below and score naturalness (MOS 1-5). Identities and telemetry remain hidden until revealed.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-md bg-well border border-line space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono">Sample Alpha</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                  </div>
                  <audio ref={setAlphaAudioEl} src={(blindSwap ? audioUrlB : audioUrlA) ?? undefined} className="hidden" preload="metadata" />
                  <StudioAudioDeck audioElement={alphaAudioEl} src={blindSwap ? audioUrlB : audioUrlA} compact />
                  <div>
                    <div className="text-2xs font-mono text-content-secondary mb-1">Perceived naturalness (MOS):</div>
                    <div className="flex items-center gap-1">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setRatingAlpha(star)}
                          aria-label={`Rate Sample Alpha ${star} of 5 stars`}
                          aria-pressed={ratingAlpha === star}
                          className={`p-1 rounded ${ratingAlpha >= star ? 'text-brand' : 'text-line-strong hover:text-content-muted'}`}
                        >
                          <Star className="w-4 h-4 fill-current" />
                        </button>
                      ))}
                      <span className="text-xs font-mono font-semibold text-content ml-2 vf-tnum">
                        {ratingAlpha > 0 ? `${ratingAlpha}.0` : '--'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="p-4 rounded-md bg-well border border-line space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono">Sample Beta</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                  </div>
                  <audio ref={setBetaAudioEl} src={(blindSwap ? audioUrlA : audioUrlB) ?? undefined} className="hidden" preload="metadata" />
                  <StudioAudioDeck audioElement={betaAudioEl} src={blindSwap ? audioUrlA : audioUrlB} compact />
                  <div>
                    <div className="text-2xs font-mono text-content-secondary mb-1">Perceived naturalness (MOS):</div>
                    <div className="flex items-center gap-1">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setRatingBeta(star)}
                          aria-label={`Rate Sample Beta ${star} of 5 stars`}
                          aria-pressed={ratingBeta === star}
                          className={`p-1 rounded ${ratingBeta >= star ? 'text-brand' : 'text-line-strong hover:text-content-muted'}`}
                        >
                          <Star className="w-4 h-4 fill-current" />
                        </button>
                      ))}
                      <span className="text-xs font-mono font-semibold text-content ml-2 vf-tnum">
                        {ratingBeta > 0 ? `${ratingBeta}.0` : '--'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setIsUnblinded(true)}
                  className="vf-btn vf-btn-primary h-8 px-4"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Reveal identities &amp; verdict</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Results Scorecard (strictly gated in blind mode until Reveal) */}
        {comparison && (!isBlindTest || isUnblinded) && (
          <section className="vf-panel overflow-hidden">
            <div className="vf-panel-header">
              <span className="vf-label">Comparison report</span>
              <span className="vf-status text-2xs">
                <span
                  className={`vf-status-dot ${
                    hasSilentOutput ? 'bg-danger' : totalClipping === 0 ? 'bg-success' : 'bg-danger'
                  }`}
                />
                <span className="font-mono">
                  {hasSilentOutput
                    ? 'Silent audio detected'
                    : totalClipping === 0
                    ? 'QA signal clean'
                    : 'Clipping detected'}
                </span>
              </span>
            </div>

            <div className="p-4 space-y-4">
              {isBlindTest && isUnblinded && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-md bg-elevated border border-line text-xs font-mono">
                  <div>
                    <span className="text-content-muted">Sample Alpha -&gt; </span>
                    <strong className="text-content">
                      Variant {blindSwap ? 'B' : 'A'} ({resolveVoiceLabel(blindSwap ? comparison.variant_b.voice_id : comparison.variant_a.voice_id)})
                    </strong>
                    <span className="text-brand ml-2">MOS {ratingAlpha > 0 ? `${ratingAlpha}.0` : '--'}</span>
                  </div>
                  <div>
                    <span className="text-content-muted">Sample Beta -&gt; </span>
                    <strong className="text-content">
                      Variant {blindSwap ? 'A' : 'B'} ({resolveVoiceLabel(blindSwap ? comparison.variant_a.voice_id : comparison.variant_b.voice_id)})
                    </strong>
                    <span className="text-brand ml-2">MOS {ratingBeta > 0 ? `${ratingBeta}.0` : '--'}</span>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between p-3.5 rounded-md bg-well border border-line">
                <div className="flex items-center space-x-3">
                  <Award
                    className={`w-5 h-5 shrink-0 ${hasSilentOutput ? 'text-caution' : 'text-success'}`}
                  />
                  <div>
                    <h2 className="text-sm font-semibold text-content">
                      Recommended: Variant {comparison.recommended_variant}
                    </h2>
                    <p className="text-xs text-content-secondary font-mono">{comparison.summary}</p>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs font-mono">
                  <thead>
                    <tr className="border-b border-line text-content-muted text-left text-2xs">
                      <th className="py-2 pr-3 font-medium">Metric</th>
                      <th className="py-2 pr-3 font-medium">Variant A ({resolveVoiceLabel(comparison.variant_a.voice_id)})</th>
                      <th className="py-2 pr-3 font-medium">Variant B ({resolveVoiceLabel(comparison.variant_b.voice_id)})</th>
                      <th className="py-2 font-medium">Delta / Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line text-content vf-tnum">
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Engine backend</td>
                      <td className="pr-3">{getEngineDisplayName(comparison.variant_a.engine_id)}</td>
                      <td className="pr-3">{getEngineDisplayName(comparison.variant_b.engine_id)}</td>
                      <td className="text-content-muted">-</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Synthesis latency</td>
                      <td className="pr-3">{comparison.variant_a.latency_ms.toFixed(2)} ms</td>
                      <td className="pr-3">{comparison.variant_b.latency_ms.toFixed(2)} ms</td>
                      <td>
                        B-A {comparison.latency_delta_ms >= 0 ? '+' : ''}
                        {comparison.latency_delta_ms.toFixed(2)} ms ({fasterDeltaText})
                      </td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Real-time factor (RTF)</td>
                      <td className="pr-3">{comparison.variant_a.realtime_factor.toFixed(4)}</td>
                      <td className="pr-3">{comparison.variant_b.realtime_factor.toFixed(4)}</td>
                      <td className={Math.max(comparison.variant_a.realtime_factor, comparison.variant_b.realtime_factor) < 0.8 ? 'text-success' : 'text-content-secondary'}>
                        {Math.max(comparison.variant_a.realtime_factor, comparison.variant_b.realtime_factor) < 0.8 ? 'Both faster than real-time' : 'Standard RTF'}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Peak amplitude</td>
                      <td className="pr-3">{comparison.variant_a.metrics.peak_dbfs.toFixed(1)} dBFS</td>
                      <td className="pr-3">{comparison.variant_b.metrics.peak_dbfs.toFixed(1)} dBFS</td>
                      <td className="text-content-muted">-</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">RMS loudness</td>
                      <td className="pr-3">{comparison.variant_a.metrics.rms_dbfs.toFixed(1)} dBFS</td>
                      <td className="pr-3">{comparison.variant_b.metrics.rms_dbfs.toFixed(1)} dBFS</td>
                      <td>
                        B-A {comparison.rms_delta_db >= 0 ? '+' : ''}
                        {comparison.rms_delta_db.toFixed(1)} dB
                      </td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Silent output</td>
                      <td className="pr-3">{comparison.variant_a.metrics.is_silent ? 'Yes' : 'No'}</td>
                      <td className="pr-3">{comparison.variant_b.metrics.is_silent ? 'Yes' : 'No'}</td>
                      <td className={hasSilentOutput ? 'text-danger' : 'text-success'}>
                        {hasSilentOutput ? 'Silent audio detected' : 'Audible audio'}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Clipping samples</td>
                      <td className="pr-3">{comparison.variant_a.metrics.clipping_samples_count}</td>
                      <td className="pr-3">{comparison.variant_b.metrics.clipping_samples_count}</td>
                      <td className={totalClipping === 0 ? 'text-success' : 'text-danger'}>
                        {totalClipping === 0 ? 'Clean / no distortion' : `${totalClipping} clipped samples`}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {/* Audio Provenance & Watermark Verifier */}
        <section className="vf-panel overflow-hidden">
          <div className="vf-panel-header">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-3.5 h-3.5 text-content-muted" />
              <span className="vf-label">Audio provenance &amp; watermark verifier</span>
            </div>
            <span className="vf-chip text-2xs font-mono">Spread-spectrum</span>
          </div>

          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <p className="text-xs text-content-secondary leading-relaxed max-w-xl">
                Detect imperceptible 16-bit spread-spectrum audio watermarks and check for post-synthesis audio tampering.
              </p>
              <label
                className={`vf-btn h-8 px-3 cursor-pointer ${verifyingWatermark ? 'opacity-50 cursor-not-allowed' : ''}`}
                aria-disabled={verifyingWatermark}
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Verify WAV file</span>
                <input
                  type="file"
                  accept=".wav,audio/wav,audio/x-wav,audio/wave"
                  aria-label="Choose WAV file to verify watermark"
                  onChange={handleVerifyWatermarkFile}
                  disabled={verifyingWatermark}
                  className="hidden"
                />
              </label>
            </div>

            {watermarkError && (
              <div
                role="alert"
                className="p-3 rounded-md bg-danger/10 border border-danger/30 text-danger text-xs flex items-start justify-between gap-3"
              >
                <span>{watermarkError}</span>
                <button
                  type="button"
                  onClick={() => setWatermarkError('')}
                  aria-label="Dismiss watermark error"
                  className="text-danger hover:text-content shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {verifyingWatermark && (
              <div className="p-4 rounded-md bg-well border border-line flex items-center justify-center space-x-2 text-xs text-content-secondary">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Computing cross-correlation with spread-spectrum chip sequence…</span>
              </div>
            )}

            {watermarkResult && !verifyingWatermark && (
              <div className="rounded-lg bg-well border border-line overflow-hidden">
                <div className="px-3.5 py-3 flex items-center justify-between gap-3 border-b border-line">
                  <div className="flex items-center space-x-2 min-w-0">
                    <FileAudio className="w-4 h-4 text-content-muted shrink-0" />
                    <span className="text-xs font-mono font-semibold text-content truncate max-w-xs">
                      {watermarkFileName}
                    </span>
                    <span className="text-2xs text-content-muted font-mono shrink-0">
                      ({watermarkResult.duration_seconds.toFixed(2)}s @ {watermarkResult.sample_rate}Hz)
                    </span>
                  </div>
                  {watermarkResult.is_detected && watermarkResult.signature_match ? (
                    <span className="vf-status text-xs font-mono shrink-0">
                      <span className="vf-status-dot bg-success" />
                      <span className="text-success">Authentic VoxForge signature</span>
                    </span>
                  ) : (
                    <span className="vf-status text-xs font-mono shrink-0">
                      <span className="vf-status-dot bg-caution" />
                      <span className="text-caution">No provenance watermark</span>
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-line text-xs font-mono">
                  <div className="p-3.5">
                    <span className="text-2xs text-content-secondary block">Correlation confidence</span>
                    <span className="text-base font-semibold text-content vf-tnum">
                      {(watermarkResult.confidence * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="p-3.5">
                    <span className="text-2xs text-content-secondary block">Decoded payload</span>
                    <span className="text-base font-semibold text-content vf-tnum">
                      {watermarkResult.payload !== undefined && watermarkResult.payload !== null
                        ? `0x${watermarkResult.payload.toString(16).toUpperCase()}`
                        : 'None'}
                    </span>
                  </div>
                  <div className="p-3.5">
                    <span className="text-2xs text-content-secondary block">Tamper check</span>
                    <span
                      className={`text-base font-semibold ${
                        watermarkResult.signature_match ? 'text-success' : 'text-content-muted'
                      }`}
                    >
                      {watermarkResult.signature_match ? 'PASS (Untampered)' : 'N/A'}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
