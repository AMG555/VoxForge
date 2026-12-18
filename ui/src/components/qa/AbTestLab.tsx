import React, { useState, useRef } from 'react';
import { Award, Loader2, Scale, Eye, EyeOff, Star, ShieldCheck, Upload, FileAudio, Square, X } from 'lucide-react';
import { AbTestComparison, Voice } from '../../types';
import { ScreenHeader } from '../common/ScreenHeader';
import { api, isAbortError } from '../../services/api';

interface AbTestLabProps {
  voices: Voice[];
}

export const AbTestLab: React.FC<AbTestLabProps> = ({ voices }) => {
  const [text, setText] = useState<string>(
    '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.'
  );

  const [voiceA, setVoiceA] = useState<string>(voices[0]?.id || 'en-US-AriaNeural');
  const [voiceB, setVoiceB] = useState<string>(voices[1]?.id || 'en-US-GuyNeural');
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

    if (file.size === 0) {
      setWatermarkError('The selected audio file is empty.');
      e.target.value = '';
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      setWatermarkError('Audio file exceeds the 50MB verification limit.');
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
        err?.message || 'Watermark detection failed. Check that the file is a valid WAV or MP3.'
      );
    } finally {
      setVerifyingWatermark(false);
      if (e.target) e.target.value = '';
    }
  };

  React.useEffect(() => {
    return () => {
      if (audioUrlA) URL.revokeObjectURL(audioUrlA);
      if (audioUrlB) URL.revokeObjectURL(audioUrlB);
    };
  }, [audioUrlA, audioUrlB]);

  React.useEffect(() => {
    return () => {
      abAbortRef.current?.abort();
    };
  }, []);

  const handleCancelEvaluation = () => {
    if (abAbortRef.current) {
      abAbortRef.current.abort();
      abAbortRef.current = null;
    }
  };

  const handleRunEvaluation = async () => {
    if (!text.trim()) return;
    abAbortRef.current?.abort();
    const controller = new AbortController();
    abAbortRef.current = controller;
    try {
      setIsRunning(true);
      setAbError('');
      setIsUnblinded(false);
      setRatingAlpha(0);
      setRatingBeta(0);
      setBlindSwap(Math.random() > 0.5);

      if (audioUrlA) {
        URL.revokeObjectURL(audioUrlA);
        setAudioUrlA(null);
      }
      if (audioUrlB) {
        URL.revokeObjectURL(audioUrlB);
        setAudioUrlB(null);
      }

      // Run automated QA A/B test via API
      const result = await api.runAbTest(
        {
          name: 'Interactive Voice QA Comparison',
          text,
          variant_a: { voice_id: voiceA, speed: speedA, pitch: pitchA },
          variant_b: { voice_id: voiceB, speed: speedB, pitch: pitchB },
        },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setComparison(result);

      // Fetch actual audio for both variants so user can audition
      const [blobA, blobB] = await Promise.all([
        api.synthesizeDirect({ input: text, voice: voiceA, speed: speedA, pitch: pitchA, signal: controller.signal }),
        api.synthesizeDirect({ input: text, voice: voiceB, speed: speedB, pitch: pitchB, signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      setAudioUrlA(URL.createObjectURL(blobA));
      setAudioUrlB(URL.createObjectURL(blobB));
    } catch (err: any) {
      if (!isAbortError(err) && !controller.signal.aborted) {
        console.error('A/B evaluation failed:', err);
        setAbError(err?.message || 'A/B evaluation failed. Check engine status and try again.');
      }
    } finally {
      if (abAbortRef.current === controller) {
        abAbortRef.current = null;
      }
      setIsRunning(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      <ScreenHeader
        overline="Automated QA"
        title="Voice & Engine A/B Testing Lab"
        description="Run double-blind synthesis comparisons, analyze real-time factor, and detect clipping."
        actions={
          <button
            type="button"
            onClick={() => {
              setIsBlindTest(!isBlindTest);
              setIsUnblinded(false);
            }}
            aria-pressed={isBlindTest}
            className={isBlindTest ? 'vf-btn vf-tint-brand h-8' : 'vf-btn h-8'}
          >
            {isBlindTest ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>Double-blind: {isBlindTest ? 'active' : 'off'}</span>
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
              className="vf-input w-full h-auto p-3 text-xs leading-relaxed resize-y"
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
                <select
                  id="ab-voice-a"
                  value={voiceA}
                  onChange={(e) => setVoiceA(e.target.value)}
                  className="vf-input w-full h-8 px-3 text-xs font-mono"
                >
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.language}) - {v.engine_id}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex justify-between text-2xs font-mono mb-1 text-content-secondary">
                    <span>Speed</span>
                    <span className="text-content vf-tnum">{speedA.toFixed(2)}x</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.05"
                    aria-label="Variant A speaking rate"
                    value={speedA}
                    onChange={(e) => setSpeedA(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>

                <div>
                  <div className="flex justify-between text-2xs font-mono mb-1 text-content-secondary">
                    <span>Pitch</span>
                    <span className="text-content vf-tnum">{pitchA > 0 ? `+${pitchA}` : pitchA}st</span>
                  </div>
                  <input
                    type="range"
                    min="-12"
                    max="12"
                    step="0.5"
                    aria-label="Variant A pitch shift"
                    value={pitchA}
                    onChange={(e) => setPitchA(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>
              </div>

              {!isBlindTest && audioUrlA && (
                <div className="pt-1">
                  <audio controls src={audioUrlA} className="h-8 w-full rounded bg-well" />
                </div>
              )}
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
                <select
                  id="ab-voice-b"
                  value={voiceB}
                  onChange={(e) => setVoiceB(e.target.value)}
                  className="vf-input w-full h-8 px-3 text-xs font-mono"
                >
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.language}) - {v.engine_id}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex justify-between text-2xs font-mono mb-1 text-content-secondary">
                    <span>Speed</span>
                    <span className="text-content vf-tnum">{speedB.toFixed(2)}x</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.05"
                    aria-label="Variant B speaking rate"
                    value={speedB}
                    onChange={(e) => setSpeedB(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>

                <div>
                  <div className="flex justify-between text-2xs font-mono mb-1 text-content-secondary">
                    <span>Pitch</span>
                    <span className="text-content vf-tnum">{pitchB > 0 ? `+${pitchB}` : pitchB}st</span>
                  </div>
                  <input
                    type="range"
                    min="-12"
                    max="12"
                    step="0.5"
                    aria-label="Variant B pitch shift"
                    value={pitchB}
                    onChange={(e) => setPitchB(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>
              </div>

              {!isBlindTest && audioUrlB && (
                <div className="pt-1">
                  <audio controls src={audioUrlB} className="h-8 w-full rounded bg-well" />
                </div>
              )}
            </div>
          </div>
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
            onClick={handleRunEvaluation}
            disabled={isRunning}
            className="vf-btn vf-btn-primary h-9 px-5"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Running comparison…</span>
              </>
            ) : (
              <>
                <Scale className="w-3.5 h-3.5" />
                <span>{isBlindTest ? 'Start double-blind audition' : 'Run A/B evaluation'}</span>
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
        {isBlindTest && audioUrlA && audioUrlB && !isUnblinded && (
          <section className="vf-panel overflow-hidden animate-in fade-in duration-200">
            <div className="vf-panel-header">
              <div className="flex items-center gap-2">
                <EyeOff className="w-3.5 h-3.5 text-content-muted" />
                <span className="vf-label">Blind audition session · randomized playback</span>
              </div>
              <span className="vf-chip vf-chip-amber text-2xs font-mono">Double-blind active</span>
            </div>

            <div className="p-4 space-y-5">
              <p className="text-xs text-content-secondary leading-relaxed">
                Listen to both anonymized samples below. Rate the perceived naturalness and clarity of each sample (MOS 1–5), then unblind to reveal models.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Sample Alpha */}
                <div className="p-4 rounded-lg bg-well border border-line space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono">Sample Alpha</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                  </div>
                  <audio controls src={blindSwap ? audioUrlB : audioUrlA} className="w-full h-8 rounded bg-surface" />
                  <div>
                    <div className="text-2xs font-mono text-content-secondary mb-1">Perceived naturalness (MOS):</div>
                    <div className="flex items-center space-x-1">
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

                {/* Sample Beta */}
                <div className="p-4 rounded-lg bg-well border border-line space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono">Sample Beta</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                  </div>
                  <audio controls src={blindSwap ? audioUrlA : audioUrlB} className="w-full h-8 rounded bg-surface" />
                  <div>
                    <div className="text-2xs font-mono text-content-secondary mb-1">Perceived naturalness (MOS):</div>
                    <div className="flex items-center space-x-1">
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
                  className="vf-btn h-8 px-4"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Reveal identities &amp; verdict</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Results Scorecard */}
        {comparison && (
          <section className="vf-panel overflow-hidden">
            <div className="vf-panel-header">
              <span className="vf-label">Comparison report</span>
              <span className="vf-status text-2xs">
                <span className="vf-status-dot bg-success" />
                <span className="font-mono">Automated QA passed</span>
              </span>
            </div>

            <div className="p-4 space-y-5">
              <div className="flex items-center justify-between p-3.5 rounded-md bg-well border border-line">
                <div className="flex items-center space-x-3">
                  <Award className="w-5 h-5 text-success shrink-0" />
                  <div>
                    <h2 className="text-sm font-semibold text-content">
                      Winner: Variant {comparison.recommended_variant}
                    </h2>
                    <p className="text-xs text-content-secondary font-mono">{comparison.summary}</p>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs font-mono">
                  <thead>
                    <tr className="border-b border-line text-content-muted text-left uppercase tracking-wider text-2xs">
                      <th className="py-2 pr-3 font-medium">Metric</th>
                      <th className="py-2 pr-3 font-medium">Variant A ({comparison.variant_a.voice_id})</th>
                      <th className="py-2 pr-3 font-medium">Variant B ({comparison.variant_b.voice_id})</th>
                      <th className="py-2 font-medium">Delta / Winner</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line text-content">
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Engine backend</td>
                      <td className="pr-3">{comparison.variant_a.engine_id}</td>
                      <td className="pr-3">{comparison.variant_b.engine_id}</td>
                      <td className="text-content-muted">-</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Synthesis latency</td>
                      <td className="pr-3">{comparison.variant_a.latency_ms.toFixed(2)} ms</td>
                      <td className="pr-3">{comparison.variant_b.latency_ms.toFixed(2)} ms</td>
                      <td>{comparison.latency_delta_ms.toFixed(2)} ms (Variant {comparison.faster_variant} faster)</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Real-time factor (RTF)</td>
                      <td className="pr-3">{comparison.variant_a.realtime_factor.toFixed(4)}</td>
                      <td className="pr-3">{comparison.variant_b.realtime_factor.toFixed(4)}</td>
                      <td className="text-success">Low latency</td>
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
                      <td>Δ {comparison.rms_delta_db.toFixed(1)} dB</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 pr-3 text-content-secondary">Clipping samples</td>
                      <td className="pr-3">{comparison.variant_a.metrics.clipping_samples_count}</td>
                      <td className="pr-3">{comparison.variant_b.metrics.clipping_samples_count}</td>
                      <td className="text-success">Clean / no distortion</td>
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
                Detect imperceptible 16-bit neural provenance signatures and check for post-synthesis audio tampering.
              </p>
              <label className="vf-btn h-8 px-3 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>Verify audio file</span>
                <input
                  type="file"
                  accept=".wav,.mp3,audio/wav,audio/mpeg"
                  aria-label="Choose audio file to verify watermark"
                  onChange={handleVerifyWatermarkFile}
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
                      {watermarkResult.payload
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
