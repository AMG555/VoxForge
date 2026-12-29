import React, { useEffect, useState } from 'react';
import {
  X,
  Info,
  Mic,
  Sliders,
  Cpu,
  CheckCircle2,
  AlertCircle,
  Copy,
  Check,
  BookOpen,
  Waves,
  Smile,
  Volume2,
} from 'lucide-react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { formatClipboardError } from '../../utils/voiceToolHelpers';

interface VoiceTipsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onApplyPrompt?: (text: string) => void;
}

export const VoiceTipsModal: React.FC<VoiceTipsModalProps> = ({
  isOpen,
  onClose,
  onApplyPrompt,
}) => {
  const [activeTab, setActiveTab] = useState<
    'audio' | 'modulation' | 'tags' | 'mastering' | 'sidecar'
  >('audio');
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleCopy = async (text: string, index: number) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopyError(null);
      setCopiedIndex(index);
      setTimeout(() => setCopiedIndex(null), 2000);
    } catch (err: any) {
      console.warn('Voice tips copy failed:', err);
      setCopiedIndex(null);
      setCopyError(
        formatClipboardError(
          err,
          'clipboard unavailable',
          'Select the text manually.'
        )
      );
    }
  };

  const samplePrompts = [
    {
      title: 'Cinematic & Intimate Storytelling',
      text: '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.',
      tip: 'Notice how commas and question marks sculpt organic breathing pauses and pitch contours.',
    },
    {
      title: 'Conversational Drama with Emotion Tags',
      text: 'Wait... did you hear that? [whisper] I think someone is outside. [sigh] Let me check before we make any noise.',
      tip: 'The [whisper] and [sigh] paralinguistic tags inject organic vocal fold relaxation.',
    },
    {
      title: 'Broadcast Authoritative Pacing',
      text: 'Good evening. Breaking reports tonight confirm that the deep space telescope has detected unprecedented atmospheric biosignatures — marking a transformative milestone in modern astrophysics.',
      tip: 'Em-dashes (—) produce authoritative 120ms breathing pauses without losing momentum.',
    },
  ];

  const tabClass = (isActive: boolean) =>
    `vf-tab h-9 px-3 text-xs font-mono whitespace-nowrap ${isActive ? 'is-active' : ''}`;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-sm p-4 sm:p-6 overflow-y-auto animate-in fade-in duration-200 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Voice production tips"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg w-full max-w-3xl max-h-[92vh] flex flex-col shadow-xl overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-5 py-4 border-b border-line bg-surface flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-md bg-elevated border border-line flex items-center justify-center text-content-secondary">
              <Info className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-sm font-semibold text-content tracking-tight">
                  Voice optimization &amp; realism guide
                </h3>
                <span className="vf-chip text-2xs font-mono">Fidelity tips</span>
              </div>
              <p className="text-xs text-content-secondary font-mono mt-0.5">
                Pro tips to maximize vocal modulation, speaker cloning accuracy, and human realism
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Voice production tips"
            className="vf-icon-btn h-8 w-8 text-content-muted hover:text-content"
            title="Close Guide"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center px-4 sm:px-5 border-b border-line bg-well gap-1 overflow-x-auto shrink-0 select-none vf-scroll-none">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'audio'}
            onClick={() => setActiveTab('audio')}
            className={tabClass(activeTab === 'audio')}
          >
            <Mic className="w-3.5 h-3.5" />
            <span>1. Reference audio secrets</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'modulation'}
            onClick={() => setActiveTab('modulation')}
            className={tabClass(activeTab === 'modulation')}
          >
            <Waves className="w-3.5 h-3.5" />
            <span>2. Modulation &amp; punctuation</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tags'}
            onClick={() => setActiveTab('tags')}
            className={tabClass(activeTab === 'tags')}
          >
            <Smile className="w-3.5 h-3.5" />
            <span>3. Emotion &amp; speech tags</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'mastering'}
            onClick={() => setActiveTab('mastering')}
            className={tabClass(activeTab === 'mastering')}
          >
            <Sliders className="w-3.5 h-3.5" />
            <span>4. Studio mastering rack</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'sidecar'}
            onClick={() => setActiveTab('sidecar')}
            className={tabClass(activeTab === 'sidecar')}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>5. Neural sidecar (100% clone)</span>
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-5 text-sm vf-scroll">
          {copyError && (
            <div
              role="alert"
              className="p-2.5 rounded-md bg-danger/10 border border-danger/30 text-danger text-xs font-mono"
            >
              {copyError}
            </div>
          )}
          {/* TAB 1: Reference Audio Secrets */}
          {activeTab === 'audio' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-lg bg-elevated border border-line flex items-start space-x-3">
                <Info className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-content text-sm">How VoxForge cloning works</h4>
                  <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Reference clips are analyzed into a 512-D handcrafted acoustic feature vector (vocal-tract formant resonances, fundamental pitch dynamics F0, and measured prosody/energy contours — not a learned neural embedding).
                    Neural reference cloning requires a ready, cloning-capable sidecar; without one, requests fail closed unless you explicitly opt in to non-neural Tone Match (Edge-TTS + DSP heuristics).
                    Cloning transfers timbre and approximate delivery — it does not classify or reproduce an exact emotion label, and room/music noise can bleed into the clone.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-lg bg-well border border-line space-y-2.5">
                  <div className="flex items-center space-x-2 text-content font-semibold text-xs tracking-wider">
                    <CheckCircle2 className="w-4 h-4 text-success" />
                    <span>Best practices (do this)</span>
                  </div>
                  <ul className="text-xs text-content-secondary space-y-2 list-disc list-inside">
                    <li><strong className="text-content">5–12 seconds duration:</strong> Optimal length for accurate pitch-mean and formant extraction without overfitting.</li>
                    <li><strong className="text-content">Dry acoustic space:</strong> Record in a quiet closet, padded room, or vocal booth with zero room echo.</li>
                    <li><strong className="text-content">Natural conversational flow:</strong> Speak with animated, natural inflection. Variety in pitch contour gives the AI rich pitch dynamics.</li>
                    <li><strong className="text-content">24kHz / 48kHz clean WAV:</strong> Uncompressed audio preserves high-frequency harmonic air above 8kHz.</li>
                  </ul>
                </div>

                <div className="p-4 rounded-lg bg-well border border-line space-y-2.5">
                  <div className="flex items-center space-x-2 text-content font-semibold text-xs tracking-wider">
                    <AlertCircle className="w-4 h-4 text-danger" />
                    <span>Common pitfalls (avoid this)</span>
                  </div>
                  <ul className="text-xs text-content-secondary space-y-2 list-disc list-inside">
                    <li><strong className="text-content">Background noise &amp; music:</strong> Avoid background music, AC hum, or computer fans. VoxForge keeps reference audio as-is by default; Demucs vocal isolation is opt-in on neural synthesis (requires Demucs installed).</li>
                    <li><strong className="text-content">Room echo &amp; reverb:</strong> Avoid large tiled rooms; synthetic clones will duplicate hollow echo.</li>
                    <li><strong className="text-content">Monotone or whispered input:</strong> Monotone reference audio causes the engine to synthesize flat, lifeless prosody.</li>
                    <li><strong className="text-content">Low bitrate MP3s:</strong> MP3 compression artifacts warp formant filter frequencies.</li>
                  </ul>
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-well border border-line font-mono text-xs text-content-secondary">
                <span className="text-content font-semibold">Pro studio tip:</span> Audio quality (SNR, clipping, level, and duration) is assessed automatically as soon as you record or upload a clip. Use <strong className="text-content">Preview clean</strong> if room hum or silence needs trimming.
              </div>
            </div>
          )}

          {/* TAB 2: Modulation & Punctuation */}
          {activeTab === 'modulation' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-lg bg-elevated border border-line flex items-start space-x-3">
                <Waves className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-content text-sm">Punctuation dictates human breath &amp; melody</h4>
                  <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Neural speech engines treat punctuation marks as acoustic breath markers and melodic pitch shifts.
                    Crafting punctuation is the single most effective way to shape human expression.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                <h5 className="text-xs font-semibold text-content">Punctuation cadence rules</h5>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-lg bg-well border border-line">
                    <span className="text-content font-mono font-semibold text-sm">Commas (,)</span>
                    <p className="text-content-secondary mt-1">Generates 60–90ms gentle pause and slight pitch suspension. Use often to segment phrases.</p>
                  </div>
                  <div className="p-3 rounded-lg bg-well border border-line">
                    <span className="text-content font-mono font-semibold text-sm">Em-dashes (—)</span>
                    <p className="text-content-secondary mt-1">Inserts a deliberate 120ms dramatic breath pause without dropping sentence energy.</p>
                  </div>
                  <div className="p-3 rounded-lg bg-well border border-line">
                    <span className="text-content font-mono font-semibold text-sm">Ellipses (...)</span>
                    <p className="text-content-secondary mt-1">Creates a thoughtful trailing hesitation, lowering speech volume and slowing pace.</p>
                  </div>
                </div>
              </div>

              <div className="space-y-2.5 pt-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-semibold text-content">High-modulation sample prompts</h5>
                  <span className="text-2xs text-content-muted font-mono">Click to copy or use</span>
                </div>
                <div className="space-y-2.5">
                  {samplePrompts.map((sample, idx) => (
                    <div
                      key={idx}
                      className="p-3.5 rounded-lg bg-well border border-line hover:border-line-strong transition-colors space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-content">{sample.title}</span>
                        <div className="flex items-center space-x-1.5">
                          {onApplyPrompt && (
                            <button
                              type="button"
                              onClick={() => {
                                onApplyPrompt(sample.text);
                                onClose();
                              }}
                              className="vf-btn h-6 px-2 text-2xs font-mono"
                            >
                              Load in studio
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleCopy(sample.text, idx)}
                            className="vf-icon-btn h-6 w-6 text-content-secondary hover:text-content transition-colors"
                            title="Copy prompt"
                          >
                            {copiedIndex === idx ? (
                              <Check className="w-3.5 h-3.5 text-success" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                      <p className="text-xs text-content-secondary font-serif italic bg-surface p-2.5 rounded-md border border-line">
                        {sample.text}
                      </p>
                      <p className="text-2xs text-content-muted font-mono">{sample.tip}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: Emotion & Speech Tags */}
          {activeTab === 'tags' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-lg bg-elevated border border-line flex items-start space-x-3">
                <Smile className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-content text-sm">Inline emotion &amp; cue tags</h4>
                  <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Place the cursor anywhere between words or sentences and click a tag pill to insert it inline. On OmniVoice, supported tags run natively inside the cloned voice; unsupported tags are skipped with a notice instead of being read aloud.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3 rounded-lg bg-well border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-semibold bg-elevated text-content border border-line">
                      [whisper]…[/whisper]
                    </span>
                    <span className="text-content font-medium">Hushed intimacy</span>
                  </div>
                  <p className="text-content-secondary text-2xs">Select text then click [whisper] to wrap. Uses native whisper instruct on OmniVoice and whisper styling on other engines.</p>
                </div>

                <div className="p-3 rounded-lg bg-well border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-semibold bg-elevated text-content border border-line">
                      [laugh] / [laughter]
                    </span>
                    <span className="text-content font-medium">Natural laughter</span>
                  </div>
                  <p className="text-content-secondary text-2xs">[laugh] and [chuckle] map automatically to OmniVoice&apos;s native [laughter] token.</p>
                </div>

                <div className="p-3 rounded-lg bg-well border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-semibold bg-elevated text-content border border-line">
                      [sigh] / [breath] / [sniff]
                    </span>
                    <span className="text-content font-medium">Breath &amp; relief</span>
                  </div>
                  <p className="text-content-secondary text-2xs">Supported natively by OmniVoice inline inside sentences. [gasp] maps to [breath].</p>
                </div>

                <div className="p-3 rounded-lg bg-well border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-semibold bg-elevated text-content border border-line">
                      [pause:350ms]
                    </span>
                    <span className="text-content font-medium">Timed silence</span>
                  </div>
                  <p className="text-content-secondary text-2xs">Inserts exact silence between phrases (supports ms or s, e.g. [pause:1.2s]).</p>
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-well border border-line text-xs font-mono text-content-secondary">
                <span className="text-content font-semibold">Tip:</span> [cough], [groan], and [clear throat] are handled on DSP/non-OmniVoice engines; OmniVoice skips them with a warning.
              </div>
            </div>
          )}

          {/* TAB 4: Studio Mastering Rack */}
          {activeTab === 'mastering' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-lg bg-elevated border border-line flex items-start space-x-3">
                <Sliders className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-content text-sm">Pro Studio mastering DSP rack</h4>
                  <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Raw neural output sounds clean but sterile. Toggling <strong className="text-content">Pro Studio</strong> mode passes audio through our 64-bit WebAudio mastering pipeline.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3.5 rounded-lg bg-well border border-line space-y-1">
                  <span className="text-content font-semibold flex items-center space-x-1.5">
                    <Volume2 className="w-3.5 h-3.5 text-content-muted" />
                    <span>Analog tube warmth (25–40%)</span>
                  </span>
                  <p className="text-content-secondary text-2xs">Adds subtle asymmetric even-order tube harmonics, recreating the rich chest resonance of expensive Neumann studio condenser microphones.</p>
                </div>

                <div className="p-3.5 rounded-lg bg-well border border-line space-y-1">
                  <span className="text-content font-semibold flex items-center space-x-1.5">
                    <Sliders className="w-3.5 h-3.5 text-content-muted" />
                    <span>6.5kHz dynamic de-esser (30–50%)</span>
                  </span>
                  <p className="text-content-secondary text-2xs">Suppresses harsh high-frequency sibilance ("s", "sh", "ch") without dulling vocal presence or clarity.</p>
                </div>

                <div className="p-3.5 rounded-lg bg-well border border-line space-y-1">
                  <span className="text-content font-semibold flex items-center space-x-1.5">
                    <Waves className="w-3.5 h-3.5 text-content-muted" />
                    <span>Room &amp; studio reverb (10–15%)</span>
                  </span>
                  <p className="text-content-secondary text-2xs">Gives dry audio a sense of real three-dimensional acoustic space. Use "Podcast" for intimate interviews or "Studio" for voiceovers.</p>
                </div>

                <div className="p-3.5 rounded-lg bg-well border border-line space-y-1">
                  <span className="text-content font-semibold flex items-center space-x-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-content-muted" />
                    <span>Broadcast brickwall limiter</span>
                  </span>
                  <p className="text-content-secondary text-2xs">Prevents inter-sample clipping distortion (-0.5 dBFS ceiling) and boosts commercial loudness and punch.</p>
                </div>
              </div>
            </div>
          )}

          {/* TAB 5: Neural Sidecar */}
          {activeTab === 'sidecar' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-lg bg-elevated border border-line flex items-start space-x-3">
                <Cpu className="w-4 h-4 text-content-muted shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-content text-sm">Optional neural reference-cloning sidecar</h4>
                  <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Neural cloning is delivered by an optional sidecar (OmniVoice, opt-in IndicF5, Chatterbox-Turbo, CosyVoice 2/3, F5-TTS, gated Pocket TTS, or optional isolated VoxCPM2). The sidecar can also run synthesis-only backends (Kokoro, KittenTTS 2, Canto-TTS) that are not used for reference cloning. Restricted or unverified backends require explicit license acknowledgment before start. When a sidecar is ready and cloning-capable, VoxForge routes clone requests to it; when it is not, requests fail closed unless non-neural Tone Match (Edge-TTS + DSP heuristics) is explicitly opted in. Reference emotion is transferred approximately through prosody conditioning, not as an exact emotion label.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                <h5 className="text-xs font-semibold text-content">Supported neural sidecars</h5>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3.5 rounded-lg bg-well border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-semibold">OmniVoice</span>
                      <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-elevated text-content-secondary border border-line">omnivoice</span>
                    </div>
                    <p className="text-content-secondary mt-1.5 text-2xs">OmniVoice reference-conditioned multilingual cloning with cross-lingual transfer. Weights are CC-BY-NC; explicit license acknowledgment required before starting the sidecar.</p>
                  </div>

                  <div className="p-3.5 rounded-lg bg-well border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-semibold">Chatterbox-Turbo</span>
                      <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-elevated text-content-secondary border border-line">chatterbox</span>
                    </div>
                    <p className="text-content-secondary mt-1.5 text-2xs">Conversational reference cloning optimized for natural laughter, sighs, and expressive speech. CosyVoice 2/3, F5-TTS, IndicF5 (opt-in), gated Pocket TTS, and VoxCPM2 are also cloning-capable; Kokoro, KittenTTS 2, and Canto-TTS are synthesis-only.</p>
                  </div>

                  <div className="p-3.5 rounded-lg bg-well border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-semibold">F5-TTS</span>
                      <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-elevated text-content-secondary border border-line">f5tts</span>
                    </div>
                    <p className="text-content-secondary mt-1.5 text-2xs">Flow-matching non-autoregressive neural TTS engine for fast expressive cloning. Weights are CC-BY-NC-4.0; explicit license acknowledgment required before starting the sidecar.</p>
                  </div>
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-well border border-line space-y-2">
                <h5 className="text-xs font-semibold text-content">How auto-detection works</h5>
                <p className="text-xs text-content-secondary leading-relaxed">
                  Simply run the neural sidecar locally (default port <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">9000</code>) or in Docker/WSL. VoxForge continuously probes ports <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">9000</code>, <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">8880</code>, <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">9880</code>, <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">8000</code>, and <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">5000</code>. Only a ready, cloning-capable sidecar is used for cloning; set <code className="text-content bg-elevated px-1 py-0.5 rounded border border-line">VOXFORGE_SIDECAR_URL=off</code> to disable probing.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-3 border-t border-line bg-well shrink-0 flex items-center justify-between">
          <div className="flex items-center space-x-2 text-xs text-content-secondary font-mono">
            <BookOpen className="w-3.5 h-3.5 text-content-muted" />
            <span>VoxForge Biometric Audio Architecture v{__APP_VERSION__}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="vf-btn vf-btn-primary h-8 px-4 font-mono"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
