import React, { useEffect } from 'react';
import { Loader2, Sliders, SlidersHorizontal, X } from 'lucide-react';
import { StudioFader, StudioSelect, StudioSelectOption } from '../common/StudioControls';
import { ALL_646_LANGUAGES } from '../../services/languageDetector';
import { useDialogFocus } from '../../hooks/useDialogFocus';

export interface DesignDirectorState {
  energy: number;
  pace: number;
  intimacy: number;
  formality: number;
  emotion: number;
}

interface VoiceDesignModalProps {
  isOpen: boolean;
  onClose: () => void;
  prompt: string;
  onPromptChange: (val: string) => void;
  name: string;
  onNameChange: (val: string) => void;
  gender: 'neutral' | 'female' | 'male';
  onGenderChange: (val: 'neutral' | 'female' | 'male') => void;
  language: string;
  onLanguageChange: (val: string) => void;
  director: DesignDirectorState;
  onDirectorChange: React.Dispatch<React.SetStateAction<DesignDirectorState>>;
  status: string | null;
  isDesigning: boolean;
  onSubmit: (e: React.FormEvent) => void;
}

const GENDER_OPTIONS: StudioSelectOption<'neutral' | 'female' | 'male'>[] = [
  { value: 'male', label: 'Male Archetype' },
  { value: 'female', label: 'Female Archetype' },
  { value: 'neutral', label: 'Neutral / Balanced' },
];

const ARCHETYPE_PRESETS = [
  'Deep warm baritone podcast host',
  'Crisp authoritative news anchor',
  'Intimate whispered storytelling ASMR',
  'Raspy cynical detective noir',
  'Cheerful energetic youth host',
  'Wise weathered elder philosopher',
];

export const VoiceDesignModal: React.FC<VoiceDesignModalProps> = ({
  isOpen,
  onClose,
  prompt,
  onPromptChange,
  name,
  onNameChange,
  gender,
  onGenderChange,
  language,
  onLanguageChange,
  director,
  onDirectorChange,
  status,
  isDesigning,
  onSubmit,
}) => {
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

  const langOptions: StudioSelectOption<string>[] = ALL_646_LANGUAGES.filter(
    (l) => l.code !== 'AUTO'
  ).map((l) => ({
    value: l.code,
    label: l.name,
    badge: l.code,
    keywords: `${l.code} ${l.name} ${l.nativeScript || ''}`,
  }));

  const formatSigned = (v: number) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2));

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-sm p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Voice Design Studio"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg w-full max-w-xl overflow-hidden shadow-elev2 vf-modal-enter max-h-[90vh] flex flex-col">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded bg-elevated border border-line text-content-muted">
              <SlidersHorizontal className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-content">Voice Design Studio</h3>
              <p className="text-xs text-content-muted">
                Create a custom voice profile from description and 5-axis modifiers
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Voice Design Studio"
            className="vf-icon-btn w-7 h-7"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form id="voice-design-form" onSubmit={onSubmit} className="p-5 space-y-4 overflow-y-auto flex-1 vf-scroll">
          <div>
            <label htmlFor="vf-design-prompt" className="block text-xs font-medium text-content-secondary mb-1.5">
              Voice Description *
            </label>
            <textarea
              id="vf-design-prompt"
              dir="auto"
              rows={3}
              value={prompt}
              onChange={(e) => onPromptChange(e.target.value)}
              placeholder="e.g. Warm, soothing British podcast narrator with slight chest resonance and calm, intimate cadence"
              className="vf-input resize-none text-xs"
              required
            />
            <div className="flex flex-wrap gap-1.5 mt-2">
              {ARCHETYPE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onPromptChange(preset)}
                  className="px-2 py-0.5 rounded text-2xs bg-well hover:bg-elevated text-content-secondary hover:text-content border border-line transition-colors"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="vf-design-name" className="block text-xs font-medium text-content-secondary mb-1">
                Voice Name
              </label>
              <input
                id="vf-design-name"
                type="text"
                value={name}
                onChange={(e) => onNameChange(e.target.value)}
                placeholder="Aurelius Storyteller"
                className="vf-input h-8 text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Vocal Gender</label>
              <StudioSelect
                aria-label="Vocal gender"
                value={gender}
                onChange={onGenderChange}
                options={GENDER_OPTIONS}
                searchable={false}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Language</label>
              <StudioSelect
                aria-label="Target voice language"
                value={language}
                onChange={onLanguageChange}
                options={langOptions}
                searchable
                searchPlaceholder="Filter languages…"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-line space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-content flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5 text-content-muted" />
                <span>Tone &amp; delivery controls</span>
              </span>
              <span className="text-2xs text-content-muted">Double-click resets</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
              <StudioFader
                label="Energy"
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                value={director.energy}
                valueDisplay={formatSigned(director.energy)}
                onChange={(val) => onDirectorChange((p) => ({ ...p, energy: val }))}
              />
              <StudioFader
                label="Pace / Tempo"
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                value={director.pace}
                valueDisplay={formatSigned(director.pace)}
                onChange={(val) => onDirectorChange((p) => ({ ...p, pace: val }))}
              />
              <StudioFader
                label="Intimacy"
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                value={director.intimacy}
                valueDisplay={formatSigned(director.intimacy)}
                onChange={(val) => onDirectorChange((p) => ({ ...p, intimacy: val }))}
              />
              <StudioFader
                label="Formality"
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                value={director.formality}
                valueDisplay={formatSigned(director.formality)}
                onChange={(val) => onDirectorChange((p) => ({ ...p, formality: val }))}
              />
              <StudioFader
                label="Emotion Expression"
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                value={director.emotion}
                valueDisplay={formatSigned(director.emotion)}
                onChange={(val) => onDirectorChange((p) => ({ ...p, emotion: val }))}
                className="sm:col-span-2"
              />
            </div>
          </div>

          {status && (
            <div
              role="status"
              className="p-2.5 rounded-md bg-elevated border border-line text-content-secondary text-xs"
            >
              {status}
            </div>
          )}
        </form>

        <div className="px-4 py-3 border-t border-line bg-ink-900 shrink-0 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="vf-btn h-8">
            Cancel
          </button>
          <button
            type="submit"
            form="voice-design-form"
            disabled={isDesigning || !prompt.trim()}
            className="vf-btn vf-btn-primary h-8 px-4"
          >
            {isDesigning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Creating profile…</span>
              </>
            ) : (
              <>
                <Sliders className="w-3.5 h-3.5" />
                <span>Create voice profile</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
