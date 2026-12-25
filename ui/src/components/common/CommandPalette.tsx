import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  Cpu,
  GitFork,
  Layers,
  LayoutGrid,
  Mic,
  Music2,
  Scale,
  Search,
  SlidersHorizontal,
  Volume2,
  X,
} from 'lucide-react';
import { Voice } from '../../types';

export type StudioTabId =
  | 'workflows'
  | 'canvas'
  | 'timeline'
  | 'voices'
  | 'catalog'
  | 'hardware'
  | 'qa';

interface CommandItem {
  id: string;
  group: 'Navigate' | 'Actions' | 'Voices';
  label: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ElementType;
  onSelect: () => void;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigate: (tab: StudioTabId) => void;
  onToggleDictation: () => void;
  onOpenUpdates: () => void;
  onOpenRuntimeSetup: () => void;
  onOpenApiDocs: () => void;
  voices: Voice[];
  onSelectVoice?: (voiceId: string) => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  isOpen,
  onClose,
  onNavigate,
  onToggleDictation,
  onOpenUpdates,
  onOpenRuntimeSetup,
  onOpenApiDocs,
  voices,
  onSelectVoice,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [isOpen]);

  const items = useMemo<CommandItem[]>(() => {
    const navItems: CommandItem[] = [
      {
        id: 'nav-voices',
        group: 'Navigate',
        label: 'Voice Lab',
        subtitle: 'Speech synthesis, sidecar-gated cloning & voice blending',
        icon: Mic,
        onSelect: () => onNavigate('voices'),
      },
      {
        id: 'nav-timeline',
        group: 'Navigate',
        label: 'Stories Timeline',
        subtitle: 'Multi-track dialogue sequencer & master WAV bounce',
        icon: Music2,
        onSelect: () => onNavigate('timeline'),
      },
      {
        id: 'nav-canvas',
        group: 'Navigate',
        label: 'Pipeline Canvas',
        subtitle: 'Visual DSP DAG node graph editor',
        icon: GitFork,
        onSelect: () => onNavigate('canvas'),
      },
      {
        id: 'nav-workflows',
        group: 'Navigate',
        label: 'Workflows & Projects',
        subtitle: 'Templates, saved pipelines & JSON import',
        icon: LayoutGrid,
        onSelect: () => onNavigate('workflows'),
      },
      {
        id: 'nav-catalog',
        group: 'Navigate',
        label: 'Model Catalog',
        subtitle: 'Open-weights TTS/ASR models & local runtimes',
        icon: Layers,
        onSelect: () => onNavigate('catalog'),
      },
      {
        id: 'nav-hardware',
        group: 'Navigate',
        label: 'Hardware & Engines',
        subtitle: 'GPU/CPU telemetry, SIMD profile & engine health',
        icon: Cpu,
        onSelect: () => onNavigate('hardware'),
      },
      {
        id: 'nav-qa',
        group: 'Navigate',
        label: 'QA Lab',
        subtitle: 'Blind A/B MOS evaluation & audio watermark verifier',
        icon: Scale,
        onSelect: () => onNavigate('qa'),
      },
    ];

    const actionItems: CommandItem[] = [
      {
        id: 'act-dictate',
        group: 'Actions',
        label: 'Toggle Push-to-Talk Dictation',
        subtitle: 'Transcribe microphone audio via Whisper ASR',
        shortcut: 'Ctrl+Shift+D',
        icon: Mic,
        onSelect: onToggleDictation,
      },
      {
        id: 'act-runtime',
        group: 'Actions',
        label: 'Open Runtime & Sidecar Setup',
        subtitle: 'Configure Native Piper, Kokoro, or PyTorch sidecar',
        icon: SlidersHorizontal,
        onSelect: onOpenRuntimeSetup,
      },
      {
        id: 'act-docs',
        group: 'Actions',
        label: 'Open Interactive API Docs',
        subtitle: 'REST, WebSocket, and OpenAI-compatible endpoints',
        icon: Activity,
        onSelect: onOpenApiDocs,
      },
      {
        id: 'act-updates',
        group: 'Actions',
        label: 'Check & Install Updates',
        subtitle: 'Verify SHA-256 checksums and auto-restart into latest version',
        icon: ArrowUpCircle,
        onSelect: onOpenUpdates,
      },
    ];

    const voiceItems: CommandItem[] = voices.slice(0, 12).map((v) => ({
      id: `voice-${v.id}`,
      group: 'Voices',
      label: v.name,
      subtitle: `${v.engine_id} · ${v.language}`,
      icon: Volume2,
      onSelect: () => {
        onSelectVoice?.(v.id);
        onNavigate('voices');
      },
    }));

    return [...navItems, ...actionItems, ...voiceItems];
  }, [voices, onNavigate, onToggleDictation, onOpenRuntimeSetup, onOpenApiDocs, onOpenUpdates, onSelectVoice]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 11);
    return items
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
          item.group.toLowerCase().includes(q)
      )
      .slice(0, 14);
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!isOpen) return null;

  const runItem = (item: CommandItem) => {
    item.onSelect();
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0
      );
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      runItem(filtered[activeIndex]);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-ink-1000/75 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-surface border border-line-strong rounded-lg shadow-elev2 overflow-hidden vf-modal-enter"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 px-4 h-12 border-b border-line bg-ink-900">
          <Search className="w-4 h-4 text-content-muted shrink-0" />
          <input
            ref={inputRef}
            type="text"
            aria-label="Search commands, workspaces, and voices"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to workspace, voice, or action…"
            className="flex-1 bg-transparent text-sm text-content placeholder:text-content-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="vf-icon-btn w-7 h-7"
            aria-label="Close command palette"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="max-h-[360px] overflow-y-auto py-1.5 vf-scroll">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-content-muted">
              No matching commands or voices.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === activeIndex;
              const showGroup = idx === 0 || filtered[idx - 1].group !== item.group;
              return (
                <React.Fragment key={item.id}>
                  {showGroup && (
                    <div className="px-4 pt-2 pb-1 vf-label">{item.group}</div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runItem(item)}
                    className={`w-full flex items-center justify-between gap-3 px-4 py-2 text-left transition-colors ${
                      isSelected ? 'bg-elevated text-content' : 'text-content-secondary hover:bg-elevated/60'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`w-7 h-7 rounded-md flex items-center justify-center shrink-0 border ${
                          isSelected
                            ? 'bg-elevated border-line-strong text-content'
                            : 'bg-ink-900 border-line text-content-muted'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-content truncate">{item.label}</div>
                        {item.subtitle && (
                          <div className="text-2xs text-content-muted truncate">{item.subtitle}</div>
                        )}
                      </div>
                    </div>
                    {item.shortcut && (
                      <kbd className="text-2xs font-mono px-1.5 py-0.5 rounded bg-ink-900 border border-line text-content-muted shrink-0">
                        {item.shortcut}
                      </kbd>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-line bg-ink-900 flex items-center justify-between text-2xs text-content-muted">
          <div className="flex items-center gap-3">
            <span>
              <kbd className="font-mono text-content-secondary">↑↓</kbd> navigate
            </span>
            <span>
              <kbd className="font-mono text-content-secondary">↵</kbd> select
            </span>
            <span>
              <kbd className="font-mono text-content-secondary">esc</kbd> close
            </span>
          </div>
          <span className="font-mono">VoxForge Studio</span>
        </div>
      </div>
    </div>
  );
};
