import React, { useEffect } from 'react';
import { AlertTriangle, ArrowRightLeft, CheckCircle2, Loader2, X } from 'lucide-react';
import { Voice } from '../../types';
import { StudioFader, StudioSelect, StudioSelectOption } from '../common/StudioControls';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface VoiceBlendModalProps {
  isOpen: boolean;
  onClose: () => void;
  customVoices: Voice[];
  blendName: string;
  onBlendNameChange: (val: string) => void;
  voiceA: string;
  onVoiceAChange: (val: string) => void;
  voiceB: string;
  onVoiceBChange: (val: string) => void;
  weightB: number;
  onWeightBChange: (val: number) => void;
  description: string;
  onDescriptionChange: (val: string) => void;
  status: string | null;
  metrics: { simA: number; simB: number } | null;
  isBlending: boolean;
  onSubmit: (e: React.FormEvent) => void;
}

export const VoiceBlendModal: React.FC<VoiceBlendModalProps> = ({
  isOpen,
  onClose,
  customVoices,
  blendName,
  onBlendNameChange,
  voiceA,
  onVoiceAChange,
  voiceB,
  onVoiceBChange,
  weightB,
  onWeightBChange,
  description,
  onDescriptionChange,
  status,
  metrics,
  isBlending,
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

  const voiceOptions: StudioSelectOption<string>[] = customVoices.map((v) => ({
    value: v.id,
    label: v.name,
    badge: !v.language || v.language.toUpperCase() === 'AUTO' ? 'AUTO' : v.language,
  }));

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-sm p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Voice Blend Studio"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg w-full max-w-xl overflow-hidden shadow-elev2 vf-modal-enter max-h-[90vh] flex flex-col">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded bg-elevated border border-line text-content-muted">
              <ArrowRightLeft className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-content">Voice Blend Studio</h3>
              <p className="text-xs text-content-muted">
                Blend vocal characteristics between two custom voice profiles
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Voice Blend Studio"
            className="vf-icon-btn w-7 h-7"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form id="voice-blend-form" onSubmit={onSubmit} className="p-5 space-y-4 overflow-y-auto flex-1 vf-scroll">
          {customVoices.length < 2 && (
            <div className="p-3.5 rounded-md bg-well border border-line text-xs space-y-1.5">
              <div className="flex items-center gap-2 font-medium text-content">
                <AlertTriangle className="w-4 h-4 text-caution shrink-0" />
                <span>Two or more custom profiles required</span>
              </div>
              <p className="text-content-secondary leading-relaxed">
                Clone or design at least two custom voice profiles first, or import a .voxpersona bundle.
              </p>
            </div>
          )}

          <div>
            <label htmlFor="vf-blend-name" className="block text-xs font-medium text-content-secondary mb-1">
              Blended Persona Name *
            </label>
            <input
              id="vf-blend-name"
              type="text"
              value={blendName}
              onChange={(e) => onBlendNameChange(e.target.value)}
              placeholder="e.g. Silas & Sarah Hybrid"
              className="vf-input h-8 text-xs"
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Parent Voice A *</label>
              <StudioSelect
                aria-label="Parent Voice A"
                value={voiceA}
                onChange={onVoiceAChange}
                options={voiceOptions}
                placeholder="Select Voice A"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Parent Voice B *</label>
              <StudioSelect
                aria-label="Parent Voice B"
                value={voiceB}
                onChange={onVoiceBChange}
                options={voiceOptions}
                placeholder="Select Voice B"
              />
            </div>
          </div>

          <div className="p-3.5 rounded-md bg-well border border-line space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-content-secondary">Interpolation Balance</span>
              <span className="font-mono text-brand font-semibold vf-tnum">
                {((1 - weightB) * 100).toFixed(0)}% A / {(weightB * 100).toFixed(0)}% B
              </span>
            </div>

            <div className="h-1.5 w-full bg-surface rounded-sm overflow-hidden flex border border-line">
              <div
                className="h-full bg-content-muted transition-[width] duration-150"
                style={{ width: `${(1 - weightB) * 100}%` }}
              />
              <div
                className="h-full bg-brand transition-[width] duration-150"
                style={{ width: `${weightB * 100}%` }}
              />
            </div>

            <StudioFader
              aria-label="Voice blend ratio"
              min={0}
              max={1}
              step={0.05}
              defaultValue={0.5}
              value={weightB}
              onChange={onWeightBChange}
            />

            <div className="grid grid-cols-3 gap-1.5">
              {[
                { w: 0.25, label: '75% A / 25% B' },
                { w: 0.5, label: '50% / 50%' },
                { w: 0.75, label: '25% A / 75% B' },
              ].map((p) => (
                <button
                  key={p.w}
                  type="button"
                  onClick={() => onWeightBChange(p.w)}
                  className={`vf-btn h-7 text-2xs font-mono justify-center ${
                    weightB === p.w ? 'vf-tint-brand' : ''
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="vf-blend-desc" className="block text-xs font-medium text-content-secondary mb-1">
              Notes <span className="text-content-muted font-normal">(optional)</span>
            </label>
            <input
              id="vf-blend-desc"
              type="text"
              value={description}
              onChange={(e) => onDescriptionChange(e.target.value)}
              placeholder="e.g. Blended archetype for documentary narration"
              className="vf-input h-8 text-xs"
            />
          </div>

          {status && (
            <div
              role="status"
              className={`p-3 rounded-md text-xs flex items-center gap-2 border ${
                status.includes('failed') ? 'vf-tint-danger' : 'bg-well border-line text-success'
              }`}
            >
              {status.includes('failed') ? (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              )}
              <span>{status}</span>
            </div>
          )}

          {metrics && (
            <div className="grid grid-cols-2 gap-2 p-2.5 rounded-md bg-ink-900 border border-line text-xs font-mono vf-tnum">
              <div className="text-content-secondary">
                Sim to A: <span className="text-success font-semibold">{(metrics.simA * 100).toFixed(1)}%</span>
              </div>
              <div className="text-content-secondary">
                Sim to B: <span className="text-success font-semibold">{(metrics.simB * 100).toFixed(1)}%</span>
              </div>
            </div>
          )}
        </form>

        <div className="px-4 py-3 border-t border-line bg-ink-900 shrink-0 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="vf-btn h-8">
            Cancel
          </button>
          <button
            type="submit"
            form="voice-blend-form"
            disabled={
              isBlending ||
              !blendName.trim() ||
              !voiceA ||
              !voiceB ||
              voiceA === voiceB ||
              customVoices.length < 2
            }
            className="vf-btn vf-btn-primary h-8 px-4"
          >
            {isBlending ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Interpolating…</span>
              </>
            ) : (
              <>
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>Blend Profiles</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
