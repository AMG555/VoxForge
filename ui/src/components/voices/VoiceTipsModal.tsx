import React, { useEffect, useState } from 'react';
import {
  X,
  Sparkles,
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
      setCopyError(`Copy failed: ${err?.message || 'clipboard unavailable'}. Select the text manually.`);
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/85 backdrop-blur-md p-4 sm:p-6 overflow-y-auto animate-in fade-in duration-200"
      role="dialog"
      aria-modal="true"
      aria-label="Voice production tips"
    >
      <div className="bg-ink-900 border border-line rounded-2xl w-full max-w-3xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden border-info/20">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-line bg-elevated flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-xl bg-info/20 border border-info/40 flex items-center justify-center">
              <span className="font-mono font-bold text-info text-base">i</span>
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-base font-bold text-content tracking-tight">
                  Voice Optimization & Realism Studio Guide
                </h3>
                  <span className="px-2 py-0.5 rounded text-2xs font-mono font-semibold bg-success/10 text-success border border-success/30">
                  100% Fidelity Tips
                </span>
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
            className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
            title="Close Guide"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center px-4 sm:px-6 pt-3 border-b border-line bg-ink-900 space-x-1 sm:space-x-2 overflow-x-auto shrink-0 select-none scrollbar-none">
          <button
            type="button"
            onClick={() => setActiveTab('audio')}
            className={`flex items-center space-x-2 px-3 py-2 text-xs font-mono font-medium border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'audio'
                ? 'border-info text-info bg-info/5'
                : 'border-transparent text-content-secondary hover:text-content'
            }`}
          >
            <Mic className="w-3.5 h-3.5" />
            <span>1. Reference Audio Secrets</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('modulation')}
            className={`flex items-center space-x-2 px-3 py-2 text-xs font-mono font-medium border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'modulation'
                ? 'border-brand text-brand bg-brand/5'
                : 'border-transparent text-content-secondary hover:text-content'
            }`}
          >
            <Waves className="w-3.5 h-3.5" />
            <span>2. Modulation & Punctuation</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('tags')}
            className={`flex items-center space-x-2 px-3 py-2 text-xs font-mono font-medium border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'tags'
                ? 'border-brand text-brand bg-brand/5'
                : 'border-transparent text-content-secondary hover:text-content'
            }`}
          >
            <Smile className="w-3.5 h-3.5" />
            <span>3. Emotion & Speech Tags</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('mastering')}
            className={`flex items-center space-x-2 px-3 py-2 text-xs font-mono font-medium border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'mastering'
                ? 'border-success text-success bg-success/5'
                : 'border-transparent text-content-secondary hover:text-content'
            }`}
          >
            <Sliders className="w-3.5 h-3.5" />
            <span>4. Studio Mastering Rack</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('sidecar')}
            className={`flex items-center space-x-2 px-3 py-2 text-xs font-mono font-medium border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'sidecar'
                ? 'border-info text-info bg-info/5'
                : 'border-transparent text-content-secondary hover:text-content'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>5. Neural Sidecar (100% Clone)</span>
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="p-5 sm:p-6 overflow-y-auto flex-1 space-y-5 text-sm">
          {copyError && (
            <div
              role="alert"
              className="p-2.5 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs font-mono"
            >
              {copyError}
            </div>
          )}
          {/* TAB 1: Reference Audio Secrets */}
          {activeTab === 'audio' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-xl bg-info/10 border border-info/30 flex items-start space-x-3">
                <Sparkles className="w-5 h-5 text-info shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-info text-sm">The Zero-Shot Cloning Principle</h4>
                    <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Voice cloning extracts 512 vocal tract formant resonance coordinates and fundamental pitch dynamics ($F_0$).
                    The synthesized voice will replicate every acoustic trait of your reference sample — including room reflections, mic proximity, and vocal energy.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-elevated border border-success/30 space-y-2.5">
                  <div className="flex items-center space-x-2 text-success font-semibold text-xs tracking-wider">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Best Practices (Do This)</span>
                  </div>
                    <ul className="text-xs text-content-secondary space-y-2 list-disc list-inside">
                    <li><strong className="text-content">5–12 Seconds Duration:</strong> Optimal length for accurate pitch-mean and formant extraction without overfitting.</li>
                    <li><strong className="text-content">Dry Acoustic Space:</strong> Record in a quiet closet, padded room, or vocal booth with zero room echo.</li>
                    <li><strong className="text-content">Natural Conversational Flow:</strong> Speak with animated, natural inflection. Variety in pitch contour gives the AI rich pitch dynamics.</li>
                    <li><strong className="text-content">24kHz / 48kHz Clean WAV:</strong> Uncompressed audio preserves high-frequency harmonic air above 8kHz.</li>
                  </ul>
                </div>

                <div className="p-4 rounded-xl bg-elevated border border-danger/30 space-y-2.5">
                  <div className="flex items-center space-x-2 text-danger font-semibold text-xs tracking-wider">
                    <AlertCircle className="w-4 h-4" />
                    <span>Common Pitfalls (Avoid This)</span>
                  </div>
                    <ul className="text-xs text-content-secondary space-y-2 list-disc list-inside">
                    <li><strong className="text-content">Background Noise & Music:</strong> Never clone audio with background music, AC hum, or computer fans.</li>
                    <li><strong className="text-content">Room Echo & Reverb:</strong> Avoid large tiled rooms; synthetic clones will duplicate hollow echo.</li>
                    <li><strong className="text-content">Monotone or Whispered Input:</strong> Monotone reference audio causes the engine to synthesize flat, lifeless prosody.</li>
                    <li><strong className="text-content">Low Bitrate MP3s:</strong> MP3 compression artifacts warp formant filter frequencies.</li>
                  </ul>
                </div>
              </div>

                <div className="p-3.5 rounded-lg bg-well border border-line font-mono text-xs text-content-secondary">
                💡 <span className="text-content font-semibold">Pro Studio Tip:</span> Click the <strong className="text-brand">Assess Audio Quality</strong> button inside the Clone Voice modal before saving. VoxForge will instantly verify SNR ratio, clipping thresholds, and frequency response!
              </div>
            </div>
          )}

          {/* TAB 2: Modulation & Punctuation */}
          {activeTab === 'modulation' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-xl bg-brand/10 border border-brand/30 flex items-start space-x-3">
                <Waves className="w-5 h-5 text-brand shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-brand text-sm">Punctuation Dictates Human Breath & Melody</h4>
                    <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    Neural speech engines treat punctuation marks as acoustic breath markers and melodic pitch shifts.
                    Crafting punctuation is the single most effective way to shape human expression!
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                <h5 className="text-xs font-semibold tracking-wider text-content-secondary">Punctuation Cadence Rules</h5>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-elevated border border-line">
                    <span className="text-brand font-mono font-bold text-sm">Commas (,)</span>
                      <p className="text-content-secondary mt-1">Generates 60–90ms gentle pause and slight pitch suspension. Use often to segment phrases.</p>
                  </div>
                    <div className="p-3 rounded-xl bg-elevated border border-line">
                    <span className="text-info font-mono font-bold text-sm">Em-Dashes (—)</span>
                      <p className="text-content-secondary mt-1">Inserts a deliberate 120ms dramatic breath pause without dropping sentence energy.</p>
                  </div>
                    <div className="p-3 rounded-xl bg-elevated border border-line">
                    <span className="text-brand font-mono font-bold text-sm">Ellipses (...)</span>
                      <p className="text-content-secondary mt-1">Creates a thoughtful trailing hesitation, lowering speech volume and slowing pace.</p>
                  </div>
                </div>
              </div>

              <div className="space-y-2.5 pt-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-semibold tracking-wider text-content-secondary">High-Modulation Sample Prompts</h5>
                    <span className="text-2xs text-content-muted font-mono">Click to copy or use</span>
                </div>
                <div className="space-y-2.5">
                  {samplePrompts.map((sample, idx) => (
                    <div
                      key={idx}
                      className="p-3.5 rounded-xl bg-elevated border border-line hover:border-brand/40 transition-colors space-y-2"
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
                              className="px-2 py-0.5 rounded text-2xs font-mono bg-brand/10 text-brand hover:bg-brand/20 border border-brand/30 transition-colors"
                            >
                              Load in Studio
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleCopy(sample.text, idx)}
                            className="p-1 rounded text-content-secondary hover:text-content transition-colors"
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
                        <p className="text-xs text-content-secondary font-serif italic bg-well p-2.5 rounded-lg border border-elevated">
                        {sample.text}
                      </p>
                        <p className="text-2xs text-content-secondary font-mono">💡 {sample.tip}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: Emotion & Speech Tags */}
          {activeTab === 'tags' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-xl bg-brand/10 border border-brand/30 flex items-start space-x-3">
                <Smile className="w-5 h-5 text-brand shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-brand text-sm">Paralinguistic Emotional Expression Tags</h4>
                    <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    VoxForge includes a physiological biometric paralinguistic tag processor. Inserting these bracketed tags inline in your prompt instructs the acoustic synthesis pipeline to inject natural non-verbal human vocal inflections.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3 rounded-xl bg-elevated border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-bold bg-info/15 text-info border border-info/30">
                      [whisper]
                    </span>
                    <span className="text-content font-medium">Hushed Intimacy</span>
                  </div>
                    <p className="text-content-secondary text-2xs">Reduces vocal fold phonation, increases breathy aspiration and softens high frequencies.</p>
                </div>

                  <div className="p-3 rounded-xl bg-elevated border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-bold bg-brand/15 text-brand border border-brand/30">
                      [laugh] / [chuckle]
                    </span>
                    <span className="text-content font-medium">Playful Warmth</span>
                  </div>
                    <p className="text-content-secondary text-2xs">Injects harmonic breath rhythm and pitch elevation representing amusement.</p>
                </div>

                  <div className="p-3 rounded-xl bg-elevated border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-bold bg-info/15 text-info border border-info/30">
                      [sigh]
                    </span>
                    <span className="text-content font-medium">Relief or Weariness</span>
                  </div>
                    <p className="text-content-secondary text-2xs">Generates an audible exhalation with declining pitch contour before the phrase.</p>
                </div>

                  <div className="p-3 rounded-xl bg-elevated border border-line space-y-1">
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded font-mono font-bold bg-success/15 text-success border border-success/30">
                      [gasp]
                    </span>
                    <span className="text-content font-medium">Sudden Realization</span>
                  </div>
                    <p className="text-content-secondary text-2xs">Injects a sharp pre-speech inhalation aspiration burst, conveying shock or urgency.</p>
                </div>
              </div>

                <div className="p-3.5 rounded-lg bg-well border border-line text-xs font-mono text-content-secondary">
                💡 <span className="text-content font-semibold">Quick Usage:</span> In the Text-to-Speech studio, click the quick-insert tag buttons right above the prompt box to place tags wherever you want emotional emphasis!
              </div>
            </div>
          )}

          {/* TAB 4: Studio Mastering Rack */}
          {activeTab === 'mastering' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-xl bg-success/10 border border-success/30 flex items-start space-x-3">
                <Sliders className="w-5 h-5 text-success shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-success text-sm">Pro Studio Mastering DSP Rack</h4>
                    <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                      Raw neural output sounds clean but sterile. Toggling <strong className="text-brand">Pro Studio</strong> mode passes audio through our 64-bit WebAudio mastering pipeline.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3.5 rounded-xl bg-elevated border border-line space-y-1">
                  <span className="text-brand font-semibold flex items-center space-x-1.5">
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>Analog Tube Warmth (25–40%)</span>
                  </span>
                    <p className="text-content-secondary text-2xs">Adds subtle asymmetric even-order tube harmonics, recreating the rich chest resonance of expensive Neumann studio condenser microphones.</p>
                </div>

                  <div className="p-3.5 rounded-xl bg-elevated border border-line space-y-1">
                  <span className="text-info font-semibold flex items-center space-x-1.5">
                    <Sliders className="w-3.5 h-3.5" />
                    <span>6.5kHz Dynamic De-Esser (30–50%)</span>
                  </span>
                    <p className="text-content-secondary text-2xs">Suppresses harsh high-frequency sibilance ("s", "sh", "ch") without dulling vocal presence or clarity.</p>
                </div>

                  <div className="p-3.5 rounded-xl bg-elevated border border-line space-y-1">
                  <span className="text-brand font-semibold flex items-center space-x-1.5">
                    <Waves className="w-3.5 h-3.5" />
                    <span>Room & Studio Reverb (10–15%)</span>
                  </span>
                    <p className="text-content-secondary text-2xs">Gives dry audio a sense of real three-dimensional acoustic space. Use "Podcast" for intimate interviews or "Studio" for voiceovers.</p>
                </div>

                  <div className="p-3.5 rounded-xl bg-elevated border border-line space-y-1">
                  <span className="text-success font-semibold flex items-center space-x-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Broadcast Brickwall Limiter</span>
                  </span>
                    <p className="text-content-secondary text-2xs">Prevents inter-sample clipping distortion (-0.5 dBFS ceiling) and boosts commercial loudness and punch.</p>
                </div>
              </div>
            </div>
          )}

          {/* TAB 5: Neural Sidecar */}
          {activeTab === 'sidecar' && (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="p-4 rounded-xl bg-info/10 border border-info/30 flex items-start space-x-3">
                <Cpu className="w-5 h-5 text-info shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-semibold text-info text-sm">100% Neural Zero-Shot Diffusion Sidecar</h4>
                    <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                    By default, VoxForge runs its high-realism biometric DSP engine. For true 100% neural cloning where every breath, accent, and inflection matches your clone sample with zero compromise, VoxForge automatically detects external diffusion sidecars!
                  </p>
                </div>
              </div>

              <div className="space-y-2.5">
                <h5 className="text-xs font-semibold tracking-wider text-content-secondary">Supported Neural Sidecars</h5>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3.5 rounded-xl bg-elevated border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-bold">CosyVoice 2</span>
                        <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-info/20 text-info">Port 9000</span>
                    </div>
                      <p className="text-content-secondary mt-1.5 text-2xs">Alibaba's state-of-the-art multi-lingual diffusion model with zero-shot emotional transfer.</p>
                  </div>

                    <div className="p-3.5 rounded-xl bg-elevated border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-bold">F5-TTS</span>
                        <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-info/20 text-info">Port 8880</span>
                    </div>
                      <p className="text-content-secondary mt-1.5 text-2xs">Flow-matching non-autoregressive neural TTS engine for ultra-fast expressive cloning.</p>
                  </div>

                    <div className="p-3.5 rounded-xl bg-elevated border border-line">
                    <div className="flex items-center justify-between">
                      <span className="text-content font-bold">Chatterbox / ChatTTS</span>
                        <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-brand/20 text-brand">Port 5000</span>
                    </div>
                      <p className="text-content-secondary mt-1.5 text-2xs">Conversational engine optimized for natural laughter, sighs, and conversational speech.</p>
                  </div>
                </div>
              </div>

                <div className="p-3.5 rounded-xl bg-elevated border border-line space-y-2">
                <h5 className="text-xs font-semibold text-content">How Auto-Detection Works:</h5>
                  <p className="text-xs text-content-secondary leading-relaxed">
                  Simply run any of the above models locally (or in Docker/WSL). VoxForge continuously probes ports <code className="text-info bg-ink-1000/40 px-1 py-0.5 rounded">9000</code>, <code className="text-info bg-ink-1000/40 px-1 py-0.5 rounded">8880</code>, and <code className="text-brand bg-ink-1000/40 px-1 py-0.5 rounded">5000</code>. When detected, VoxForge transparently routes reference audio directly to the neural sidecar with zero manual configuration!
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-line bg-elevated shrink-0 flex items-center justify-between">
          <div className="flex items-center space-x-2 text-xs text-content-secondary font-mono">
            <BookOpen className="w-3.5 h-3.5 text-info" />
            <span>VoxForge Biometric Audio Architecture v{__APP_VERSION__}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-lg bg-info hover:bg-info text-ink-1000 text-xs font-semibold font-mono transition-colors shadow-lg "
          >
            Got It
          </button>
        </div>
      </div>
    </div>
  );
};
