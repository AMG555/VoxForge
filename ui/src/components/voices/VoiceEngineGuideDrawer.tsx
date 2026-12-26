import React from 'react';
import { ExternalLink, X } from 'lucide-react';
import type { HardwareInfo, RuntimeStatusResponse } from '../../types';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import {
  assessEngineSystemFit,
  ENGINE_REFERENCE_MAP,
  getFitBadgeClasses,
} from '../../services/engineMetadata';

export interface VoiceEngineGuideDrawerProps {
  engineId: string;
  hardware?: HardwareInfo | null;
  runtimeStatus?: RuntimeStatusResponse | null;
  onClose: () => void;
}

export const VoiceEngineGuideDrawer: React.FC<VoiceEngineGuideDrawerProps> = ({
  engineId,
  hardware,
  runtimeStatus,
  onClose,
}) => {
  const engRef = ENGINE_REFERENCE_MAP[engineId];
  if (!engRef) return null;
  const fit = assessEngineSystemFit(engineId, hardware, runtimeStatus);

  return (
    <div className="shrink-0 px-5 py-3 bg-ink-900 border-b border-line text-xs space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`text-2xs font-mono font-bold px-2 py-0.5 rounded border ${getFitBadgeClasses(fit.tier)}`}>
            {fit.label}
          </span>
          <span className="font-semibold text-content">{engRef.name}</span>
          <span className="text-2xs font-mono text-content-muted">{engRef.footprint}</span>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={engRef.docsUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (isTauriRuntime()) {
                e.preventDefault();
                void openExternalUrl(engRef.docsUrl);
              }
            }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-surface hover:bg-elevated text-content-secondary border border-line text-2xs font-mono"
          >
            <ExternalLink className="w-3 h-3" />
            <span>{engRef.docsLabel}</span>
          </a>
          <button
            type="button"
            onClick={onClose}
            className="vf-icon-btn w-6 h-6"
            aria-label="Close engine guide"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <p className="text-2xs text-content-secondary">
        {engRef.description} — Match: <strong className="text-content">{fit.reason}</strong>
      </p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 bg-surface border border-line rounded-lg p-2.5 text-2xs">
        <div className="space-y-0.5">
          <div className="font-mono text-content">Pros</div>
          {engRef.pros.map((p) => (
            <div key={p} className="text-content-secondary">+ {p}</div>
          ))}
        </div>
        <div className="space-y-0.5">
          <div className="font-mono text-content">Cons</div>
          {engRef.cons.map((c) => (
            <div key={c} className="text-content-secondary">− {c}</div>
          ))}
        </div>
        <div className="space-y-0.5">
          <div className="font-mono text-content-secondary">Best For</div>
          {engRef.bestFor.map((b) => (
            <div key={b} className="text-content-secondary">• {b}</div>
          ))}
        </div>
      </div>
    </div>
  );
};
