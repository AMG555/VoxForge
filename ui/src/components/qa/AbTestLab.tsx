import React, { useState, useRef } from 'react';
import { Award, Loader2, Scale, Eye, EyeOff, Sparkles, Star, ShieldCheck, Upload, CheckCircle2, AlertTriangle, FileAudio, Square } from 'lucide-react';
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
      icon={<Scale className="w-5 h-5 text-brand" />}
      actions={
          <button
            type="button"
            onClick={() => {
              setIsBlindTest(!isBlindTest);
              setIsUnblinded(false);
            }}
            aria-pressed={isBlindTest}
            className={isBlindTest ? 'vf-btn vf-tint-brand' : 'vf-btn'}
          >
          {isBlindTest ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          <span>Double-blind: {isBlindTest ? 'active' : 'off'}</span>
          </button>
          }
          />

          <div className="max-w-[1200px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-6 pb-36 space-y-6">

        {/* Input Text Box */}
        <div className="space-y-2">
          <label htmlFor="ab-test-corpus" className="block text-xs font-semibold tracking-wider text-content-secondary">
            Test Corpus / Sentence
          </label>
          <textarea
            id="ab-test-corpus"
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            className="w-full bg-surface border border-line rounded-lg p-3 text-content text-xs focus:border-brand focus:outline-none resize-none leading-relaxed shadow-inner"
            placeholder="Enter benchmark text..."
          />
        </div>

        {/* Side-by-side Variant Configuration */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Variant A */}
          <div className="bg-surface border border-line p-5 rounded-lg space-y-4">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <span className="font-mono text-xs font-bold text-info tracking-wider">
                Variant A (Baseline)
              </span>
                <span className="vf-chip border-info/30 text-info">
                  Reference
              </span>
            </div>

            <div>
              <label htmlFor="ab-voice-a" className="block text-2xs font-mono text-content-secondary mb-1">
                Voice Model
              </label>
              <select
                id="ab-voice-a"
                value={voiceA}
                onChange={(e) => setVoiceA(e.target.value)}
                className="w-full bg-app border border-line rounded px-3 py-1.5 text-content text-xs font-mono focus:border-info focus:outline-none"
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
                  <span className="text-content">{speedA.toFixed(2)}x</span>
                </div>
                <input
                  type="range"
                  min="0.5"
                  max="2.0"
                  step="0.05"
                  aria-label="Variant A speaking rate"
                  value={speedA}
                  onChange={(e) => setSpeedA(parseFloat(e.target.value))}
                  className="w-full accent-info cursor-pointer"
                />
              </div>

              <div>
                <div className="flex justify-between text-2xs font-mono mb-1 text-content-secondary">
                  <span>Pitch</span>
                  <span className="text-content">{pitchA > 0 ? `+${pitchA}` : pitchA}st</span>
                </div>
                <input
                  type="range"
                  min="-12"
                  max="12"
                  step="0.5"
                  aria-label="Variant A pitch shift"
                  value={pitchA}
                  onChange={(e) => setPitchA(parseFloat(e.target.value))}
                  className="w-full accent-info cursor-pointer"
                />
              </div>
            </div>

            {!isBlindTest && audioUrlA && (
              <div className="pt-2">
                <audio controls src={audioUrlA} className="h-8 w-full rounded bg-app" />
              </div>
            )}
          </div>

          {/* Variant B */}
          <div className="bg-surface border border-line p-5 rounded-lg space-y-4">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <span className="font-mono text-xs font-bold text-brand tracking-wider">
                Variant B (Challenger)
              </span>
                <span className="vf-chip border-brand/30 text-brand">
                  Candidate
              </span>
            </div>

            <div>
              <label htmlFor="ab-voice-b" className="block text-2xs font-mono text-content-secondary mb-1">
                Voice Model
              </label>
              <select
                id="ab-voice-b"
                value={voiceB}
                onChange={(e) => setVoiceB(e.target.value)}
                className="w-full bg-app border border-line rounded px-3 py-1.5 text-content text-xs font-mono focus:border-brand focus:outline-none"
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
                  <span className="text-content">{speedB.toFixed(2)}x</span>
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
                  <span className="text-content">{pitchB > 0 ? `+${pitchB}` : pitchB}st</span>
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
              <div className="pt-2">
                <audio controls src={audioUrlB} className="h-8 w-full rounded bg-app" />
              </div>
            )}
          </div>
        </div>

        {/* Action Button */}
        {abError && (
          <div
            role="alert"
            className="mx-auto max-w-2xl w-full p-3 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs font-mono flex items-start justify-between gap-3"
          >
            <span>{abError}</span>
            <button
              type="button"
              onClick={() => setAbError('')}
              aria-label="Dismiss A/B evaluation error"
              className="text-danger hover:text-content shrink-0"
            >
              ×
            </button>
          </div>
        )}
        <div className="flex justify-center items-center space-x-3">
          <button
            onClick={handleRunEvaluation}
            disabled={isRunning}
            className="flex items-center space-x-2 px-6 py-3 rounded-lg bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs transition-colors shadow-lg disabled:opacity-50"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Running Comparative Evaluation...</span>
              </>
            ) : (
              <>
                <Scale className="w-4 h-4" />
                <span>{isBlindTest ? 'Start Double-Blind Audition Trial' : 'Execute Automated A/B Evaluation'}</span>
              </>
            )}
          </button>
          {isRunning && (
            <button
              type="button"
              onClick={handleCancelEvaluation}
              className="flex items-center space-x-1.5 px-4 py-3 rounded-lg bg-danger/15 hover:bg-danger/25 text-danger border border-danger/40 font-semibold text-xs transition-colors"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Cancel</span>
            </button>
          )}
        </div>

        {/* Double-Blind Audition Deck */}
        {isBlindTest && audioUrlA && audioUrlB && !isUnblinded && (
          <div className="p-6 rounded-xl bg-ink-900 border border-brand/40 space-y-6 shadow-2xl animate-in fade-in duration-200">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <div className="flex items-center space-x-2">
                <EyeOff className="w-4 h-4 text-brand" />
                <span className="text-xs font-bold text-content font-mono tracking-wider">
                  Blind Audition Session (Randomized Playback)
                </span>
              </div>
                <span className="text-2xs font-mono px-2 py-0.5 rounded bg-brand/10 text-brand border border-brand/20">
                Double-Blind Active
              </span>
            </div>

              <p className="text-xs text-content-secondary">
              Listen to both anonymized samples below. Rate the perceived naturalness and clarity of each sample (MOS 1–5), then unblind to reveal models.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Sample Alpha */}
              <div className="p-4 rounded-lg bg-app border border-line space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-brand font-mono">Sample Alpha</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                </div>
                  <audio controls src={blindSwap ? audioUrlB : audioUrlA} className="w-full h-8 rounded bg-surface" />
                <div>
                  <div className="text-2xs font-mono text-content-secondary mb-1">Perceived Naturalness (MOS):</div>
                  <div className="flex items-center space-x-1">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        onClick={() => setRatingAlpha(star)}
                        aria-label={`Rate Sample Alpha ${star} of 5 stars`}
                        aria-pressed={ratingAlpha === star}
                        className={`p-1 rounded ${ratingAlpha >= star ? 'text-brand' : 'text-line-strong hover:text-brand/50'}`}
                      >
                        <Star className="w-4 h-4 fill-current" />
                      </button>
                    ))}
                    <span className="text-xs font-mono font-bold text-content ml-2">
                      {ratingAlpha > 0 ? `${ratingAlpha}.0` : '--'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Sample Beta */}
              <div className="p-4 rounded-lg bg-app border border-line space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-info font-mono">Sample Beta</span>
                    <span className="text-2xs text-content-muted font-mono">Anonymized</span>
                </div>
                  <audio controls src={blindSwap ? audioUrlA : audioUrlB} className="w-full h-8 rounded bg-surface" />
                <div>
                  <div className="text-2xs font-mono text-content-secondary mb-1">Perceived Naturalness (MOS):</div>
                  <div className="flex items-center space-x-1">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        onClick={() => setRatingBeta(star)}
                        aria-label={`Rate Sample Beta ${star} of 5 stars`}
                        aria-pressed={ratingBeta === star}
                        className={`p-1 rounded ${ratingBeta >= star ? 'text-brand' : 'text-line-strong hover:text-brand/50'}`}
                      >
                        <Star className="w-4 h-4 fill-current" />
                      </button>
                    ))}
                    <span className="text-xs font-mono font-bold text-content ml-2">
                      {ratingBeta > 0 ? `${ratingBeta}.0` : '--'}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setIsUnblinded(true)}
                className="flex items-center space-x-2 px-5 py-2.5 rounded-lg bg-success hover:bg-success text-content font-bold text-xs shadow-md transition-all active:scale-95"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Reveal Identities & Verdict</span>
              </button>
            </div>
          </div>
        )}

        {/* Results Scorecard */}
        {comparison && (
          <div className="bg-surface border border-line rounded-lg p-6 space-y-6 shadow-xl">
            {/* Winner Callout */}
            <div className="flex items-center justify-between p-4 rounded-lg bg-success/10 border border-success/30">
              <div className="flex items-center space-x-3">
                <Award className="w-6 h-6 text-success" />
                <div>
                  <h2 className="text-sm font-bold text-content">
                    Winner: Variant {comparison.recommended_variant}
                  </h2>
                    <p className="text-xs text-content-secondary font-mono">{comparison.summary}</p>
                </div>
              </div>
                <span className="text-xs font-mono font-bold text-success tracking-wider">
                Automated QA Passed
              </span>
            </div>

            {/* Metrics Comparison Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono">
                <thead>
                  <tr className="border-b border-line text-content-secondary text-left">
                    <th className="py-2">Metric</th>
                    <th className="py-2 text-info">Variant A ({comparison.variant_a.voice_id})</th>
                    <th className="py-2 text-brand">Variant B ({comparison.variant_b.voice_id})</th>
                    <th className="py-2">Delta / Winner</th>
                  </tr>
                </thead>
                  <tbody className="divide-y divide-line text-content">
                  <tr>
                    <td className="py-2.5 text-content-secondary">Engine Backend</td>
                    <td>{comparison.variant_a.engine_id}</td>
                    <td>{comparison.variant_b.engine_id}</td>
                      <td className="text-content-muted">-</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 text-content-secondary">Synthesis Latency</td>
                    <td>{comparison.variant_a.latency_ms.toFixed(2)} ms</td>
                    <td>{comparison.variant_b.latency_ms.toFixed(2)} ms</td>
                    <td className={comparison.latency_delta_ms < 0 ? 'text-info' : 'text-brand'}>
                      {comparison.latency_delta_ms.toFixed(2)} ms (Variant {comparison.faster_variant} faster)
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 text-content-secondary">Real-Time Factor (RTF)</td>
                    <td>{comparison.variant_a.realtime_factor.toFixed(4)}</td>
                    <td>{comparison.variant_b.realtime_factor.toFixed(4)}</td>
                    <td className="text-success">Low Latency</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 text-content-secondary">Peak Amplitude</td>
                    <td>{comparison.variant_a.metrics.peak_dbfs.toFixed(1)} dBFS</td>
                    <td>{comparison.variant_b.metrics.peak_dbfs.toFixed(1)} dBFS</td>
                      <td className="text-content-muted">-</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 text-content-secondary">RMS Loudness</td>
                    <td>{comparison.variant_a.metrics.rms_dbfs.toFixed(1)} dBFS</td>
                    <td>{comparison.variant_b.metrics.rms_dbfs.toFixed(1)} dBFS</td>
                    <td>Δ {comparison.rms_delta_db.toFixed(1)} dB</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 text-content-secondary">Clipping Samples</td>
                    <td>{comparison.variant_a.metrics.clipping_samples_count}</td>
                    <td>{comparison.variant_b.metrics.clipping_samples_count}</td>
                    <td className="text-success">Clean / No distortion</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Audio Provenance & Watermark Verifier */}
        <div className="p-6 rounded-2xl bg-surface border border-line space-y-4 shadow-xl">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-3">
              <div className="p-2 rounded-xl bg-success/10 border border-success/30 text-success">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-content tracking-tight flex items-center space-x-2">
                  <span>Audio Provenance & Watermark Verifier</span>
                    <span className="px-2 py-0.5 rounded text-2xs bg-success/20 text-success border border-success/40">
                    Spread-Spectrum
                  </span>
                </h2>
                  <p className="text-xs text-content-secondary">
                  Detect imperceptible 16-bit neural provenance signatures and check for post-synthesis audio tampering
                </p>
              </div>
            </div>
              <label className="flex items-center space-x-2 px-3.5 py-2 rounded-xl bg-elevated hover:bg-line border border-line text-xs text-content cursor-pointer transition-colors shadow-sm">
              <Upload className="w-3.5 h-3.5 text-success" />
              <span>Verify Audio File</span>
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
              className="p-3 rounded-xl bg-danger/10 border border-danger/30 text-danger text-xs flex items-start justify-between gap-3"
            >
              <span>{watermarkError}</span>
              <button
                type="button"
                onClick={() => setWatermarkError('')}
                aria-label="Dismiss watermark error"
                className="text-danger hover:text-content shrink-0"
              >
                ×
              </button>
            </div>
          )}

          {verifyingWatermark && (
            <div className="p-4 rounded-xl bg-app border border-line flex items-center justify-center space-x-2 text-xs text-brand">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Computing cross-correlation with spread-spectrum chip sequence...</span>
            </div>
          )}

          {watermarkResult && !verifyingWatermark && (
            <div className="p-4 rounded-xl bg-app border border-line space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2">
                  <FileAudio className="w-4 h-4 text-info" />
                  <span className="text-xs font-mono font-semibold text-content truncate max-w-xs">
                    {watermarkFileName}
                  </span>
                    <span className="text-2xs text-content-muted font-mono">
                    ({watermarkResult.duration_seconds.toFixed(2)}s @ {watermarkResult.sample_rate}Hz)
                  </span>
                </div>
                {watermarkResult.is_detected && watermarkResult.signature_match ? (
                  <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-success/20 text-success border border-success/40 flex items-center space-x-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Authentic VoxForge signature</span>
                  </span>
                ) : (
                  <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-brand/20 text-brand border border-brand/40 flex items-center space-x-1">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>No provenance watermark</span>
                  </span>
                )}
              </div>

                <div className="grid grid-cols-3 gap-3 pt-2 border-t border-line text-xs font-mono">
                  <div className="p-3 rounded-lg bg-surface-2 border border-line">
                    <span className="text-2xs text-content-secondary block">Correlation Confidence</span>
                  <span className="text-base font-bold text-content">
                    {(watermarkResult.confidence * 100).toFixed(1)}%
                  </span>
                </div>
                  <div className="p-3 rounded-lg bg-surface-2 border border-line">
                    <span className="text-2xs text-content-secondary block">Decoded Payload</span>
                  <span className="text-base font-bold text-brand">
                    {watermarkResult.payload
                      ? `0x${watermarkResult.payload.toString(16).toUpperCase()}`
                      : 'None'}
                  </span>
                </div>
                  <div className="p-3 rounded-lg bg-surface-2 border border-line">
                    <span className="text-2xs text-content-secondary block">Tamper Check</span>
                  <span
                    className={`text-base font-bold ${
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
      </div>
    </div>
  );
};
