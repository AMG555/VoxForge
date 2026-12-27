import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  BookOpen,
  Cpu,
  Film,
  GitFork,
  Layers,
  LayoutGrid,
  Mic,
  Music2,
  Scale,
  Search,
  SlidersHorizontal,
  Star,
  Volume2,
  X,
} from 'lucide-react';
import { Voice } from '../../types';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useAppDispatch, useAppSelector } from '../../store';
import { setUiMode } from '../../store/uiSlice';
import { getEngineDisplayName } from '../../services/engineMetadata';
import { sortVoicesFavoritesFirst } from '../../utils/voiceFavorites';

export type StudioTabId =
  | 'workflows'
  | 'canvas'
  | 'timeline'
  | 'voices'
  | 'dubbing'
  | 'audiobooks'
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
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const favoriteSet = useMemo(() => new Set(favoriteVoiceIds), [favoriteVoiceIds]);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen, { initialFocusRef: inputRef });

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
        id: 'nav-dubbing',
        group: 'Navigate',
        label: 'Dubbing',
        subtitle: 'Multi-speaker script to timed WAV + SRT captions',
        icon: Film,
        onSelect: () => onNavigate('dubbing'),
      },
      {
        id: 'nav-timeline',
        group: 'Navigate',
        label: 'Stories & Podcasts',
        subtitle: 'Multi-track story/podcast timeline & master WAV bounce',
        icon: Music2,
        onSelect: () => onNavigate('timeline'),
      },
      {
        id: 'nav-audiobooks',
        group: 'Navigate',
        label: 'Audiobooks',
        subtitle: 'Manuscript chapters, checkpoints & resume',
        icon: BookOpen,
        onSelect: () => onNavigate('audiobooks'),
      },
      {
        id: 'nav-canvas',
        group: 'Navigate',
        label: 'Pipeline Canvas',
        subtitle: 'Visual DSP pipeline graph editor',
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
        label: 'Check for Software Updates',
        subtitle: 'View available version, release notes, and install options',
        icon: ArrowUpCircle,
        onSelect: onOpenUpdates,
      },
      {
        id: 'act-layout-mode',
        group: 'Actions',
        label: uiMode === 'simple' ? 'Switch to Studio layout' : 'Switch to Essentials layout',
        subtitle:
          uiMode === 'simple'
            ? 'Unlock Pipeline Canvas, Workflows, advanced mixing, and diagnostics'
            : 'Focus on voice, dubbing, stories, and audiobooks',
        icon: SlidersHorizontal,
        onSelect: () => dispatch(setUiMode(uiMode === 'simple' ? 'studio' : 'simple')),
      },
    ];

    const voiceItems: CommandItem[] = sortVoicesFavoritesFirst(voices, favoriteVoiceIds).map((v) => {
      const isFavorite = favoriteSet.has(v.id);
      return {
        id: `voice-${v.id}`,
        group: 'Voices',
        label: v.name,
        subtitle: `${isFavorite ? 'Favorite · ' : ''}${getEngineDisplayName(v.engine_id)} · ${v.language}`,
        icon: isFavorite ? Star : Volume2,
        onSelect: () => {
          onSelectVoice?.(v.id);
          onNavigate('voices');
        },
      };
    });

    return [...navItems, ...actionItems, ...voiceItems];
  }, [
    voices,
    onNavigate,
    onToggleDictation,
    onOpenRuntimeSetup,
    onOpenApiDocs,
    onOpenUpdates,
    onSelectVoice,
    dispatch,
    uiMode,
    favoriteVoiceIds,
    favoriteSet,
  ]);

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
      .slice(0, q ? 50 : 14);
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
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-ink-1000/75 backdrop-blur-sm p-4 outline-none"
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
