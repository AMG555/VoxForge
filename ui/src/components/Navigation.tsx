import React from 'react';
import {
  Activity,
  ArrowUpCircle,
  Cpu,
  GitFork,
  LayoutGrid,
  Layers,
  Mic,
  Music2,
  Scale,
  SlidersHorizontal,
} from 'lucide-react';
import { HardwareInfo, SystemUpdateInfo } from '../types';
import { Logo } from './common/Logo';
import { AgentBeacon } from './common/AgentBeacon';
import { getApiBaseUrl } from '../services/api';
import { openExternalUrl } from '../services/desktopBridge';
import { useAppSelector } from '../store';

type TabId = 'workflows' | 'canvas' | 'timeline' | 'voices' | 'catalog' | 'hardware' | 'qa';

interface NavigationProps {
  activeTab: TabId;
  setActiveTab: (tab: TabId) => void;
  hardware: HardwareInfo | null;
  onToggleDictation?: () => void;
  isDictationOpen?: boolean;
  updateInfo?: SystemUpdateInfo | null;
  onOpenUpdateCenter?: () => void;
  onOpenRuntimeSetup?: () => void;
  onOpenApiDocs?: () => void;
}

const PRIMARY_NAV: { id: TabId; label: string; icon: React.ElementType; title: string }[] = [
  { id: 'workflows', label: 'Workflows', icon: LayoutGrid, title: 'Workflows & projects' },
  { id: 'canvas', label: 'Canvas', icon: GitFork, title: 'Visual DSP pipeline canvas' },
  { id: 'timeline', label: 'Timeline', icon: Music2, title: 'Multi-track story timeline' },
  { id: 'voices', label: 'Voice Lab', icon: Mic, title: 'Speech & voice cloning lab' },
  { id: 'catalog', label: 'Catalog', icon: Layers, title: 'Model catalog & engine packages' },
  { id: 'hardware', label: 'Hardware', icon: Cpu, title: 'Hardware profiler & engine status' },
  { id: 'qa', label: 'QA Lab', icon: Scale, title: 'Blind MOS quality benchmark' },
];

export const Navigation: React.FC<NavigationProps> = ({
  activeTab,
  setActiveTab,
  onToggleDictation,
  isDictationOpen,
  updateInfo,
  onOpenUpdateCenter,
  onOpenRuntimeSetup,
  onOpenApiDocs,
}) => {
  const isDesktop = useAppSelector((s) => s.setup.isDesktop);

  return (
    <header className="h-[52px] shrink-0 border-b border-line bg-surface flex items-center gap-3 px-3 select-none relative z-30">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {!isDesktop && <Logo size={26} />}

        <span className="hidden lg:block h-6 w-px bg-line mx-1 shrink-0" aria-hidden />

        <nav className="flex items-center gap-0.5 overflow-x-auto min-w-0 vf-scroll">
          {PRIMARY_NAV.map(({ id, label, icon: Icon, title }) => {
            const isActive = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors ${
                  isActive
                  ? 'bg-elevated text-content border-line shadow-elev1'
                  : 'text-content-muted border-transparent hover:text-content hover:bg-elevated'
                }`}
                title={title}
                > <Icon
                className={`w-4 h-4 shrink-0 ${isActive ? 'text-brand' : 'text-content-muted'}`}
                strokeWidth={2}
                />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>

        <div className="flex items-center gap-1 shrink-0">
          <AgentBeacon />

          <span className="hidden sm:block h-6 w-px bg-line mx-1" aria-hidden />

        {onToggleDictation && (
          <button
            type="button"
            onClick={onToggleDictation}
            aria-pressed={isDictationOpen}
            className={`flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors ${
              isDictationOpen
              ? 'vf-tint-danger'
              : 'text-content-muted border-transparent hover:text-content hover:bg-elevated'
            }`}
            title="Push-to-talk dictation (Ctrl+Shift+D)"
          >
          <Mic className={`w-4 h-4 ${isDictationOpen ? 'text-danger' : 'text-brand'}`} strokeWidth={2} />
            <span className="hidden sm:inline">Dictate</span>
          </button>
        )}

        {onOpenUpdateCenter && (
          <button
            type="button"
            onClick={onOpenUpdateCenter}
            className={`relative flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors ${
              updateInfo?.update_available
              ? 'vf-tint-brand'
              : 'text-content-muted border-transparent hover:text-content hover:bg-elevated'
            }`}
            title={
              updateInfo?.update_available
              ? `New release v${updateInfo.latest_version} available`
              : `Releases & auto-update (v${updateInfo?.current_version || __APP_VERSION__})`
            }
          >
          <ArrowUpCircle
          className={`w-4 h-4 ${updateInfo?.update_available ? 'text-brand' : 'text-content-muted'}`}
          strokeWidth={2}
          />
            <span className="hidden md:inline">
              {updateInfo?.update_available && updateInfo.latest_version
                ? `v${updateInfo.latest_version}`
                : 'Updates'}
            </span>
              {updateInfo?.update_available && (
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-brand ring-2 ring-surface" />
              )}
          </button>
        )}

        {!isDesktop && onOpenRuntimeSetup && (
          <button
            type="button"
            onClick={onOpenRuntimeSetup}
            className="flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border border-transparent text-content-muted hover:text-content hover:bg-elevated transition-colors"
            title="Configure local neural runtime or remote connection"
          >
          <SlidersHorizontal className="w-4 h-4 text-success" strokeWidth={2} />
            <span className="hidden lg:inline">Runtime</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => (onOpenApiDocs ? onOpenApiDocs() : openExternalUrl(`${getApiBaseUrl()}/docs`))}
          className="flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border border-line bg-elevated text-content-secondary hover:text-content hover:border-line-strong transition-colors"
          title="Interactive API reference"
        >
        <Activity className="w-4 h-4 text-brand" strokeWidth={2} />
          <span className="hidden md:inline">API Docs</span>
        </button>
      </div>
    </header>
  );
};
