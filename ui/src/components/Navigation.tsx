import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  ChevronRight,
  Cpu,
  GitFork,
  Layers,
  LayoutGrid,
  Menu,
  Mic,
  Music2,
  PanelLeftClose,
  PanelLeftOpen,
  Scale,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { HardwareInfo, SystemUpdateInfo } from '../types';
import { Logo } from './common/Logo';
import { AgentBeacon } from './common/AgentBeacon';
import { getApiBaseUrl } from '../services/api';
import { openExternalUrl } from '../services/desktopBridge';
import { useAppDispatch, useAppSelector } from '../store';
import { setUiMode } from '../store/uiSlice';

export type TabId = 'workflows' | 'canvas' | 'timeline' | 'voices' | 'catalog' | 'hardware' | 'qa';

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
  onOpenCommandPalette?: () => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

interface NavGroupItem {
  id: TabId;
  label: string;
  icon: React.ElementType;
  title: string;
}

const SIMPLE_PRIMARY_IDS = new Set<TabId>(['voices', 'timeline', 'canvas', 'catalog']);

const STUDIO_NAV: NavGroupItem[] = [
  { id: 'voices', label: 'Voice Lab', icon: Mic, title: 'Speech synthesis & voice cloning lab' },
  { id: 'timeline', label: 'Timeline', icon: Music2, title: 'Multi-track story timeline' },
  { id: 'canvas', label: 'Canvas', icon: GitFork, title: 'Visual DSP pipeline canvas' },
  { id: 'workflows', label: 'Workflows', icon: LayoutGrid, title: 'Workflows & projects' },
];

const SYSTEM_NAV: NavGroupItem[] = [
  { id: 'catalog', label: 'Catalog', icon: Layers, title: 'Model catalog & engine packages' },
  { id: 'hardware', label: 'Hardware', icon: Cpu, title: 'Hardware profiler & engine status' },
  { id: 'qa', label: 'QA Lab', icon: Scale, title: 'Blind MOS quality benchmark' },
];

export const TAB_META: Record<TabId, { group: string; label: string }> = {
  voices: { group: 'Studio', label: 'Voice Lab' },
  timeline: { group: 'Studio', label: 'Stories Timeline' },
  canvas: { group: 'Studio', label: 'Pipeline Canvas' },
  workflows: { group: 'Studio', label: 'Workflows' },
  catalog: { group: 'Infrastructure', label: 'Model Catalog' },
  hardware: { group: 'Infrastructure', label: 'Hardware & Engines' },
  qa: { group: 'Infrastructure', label: 'QA Lab' },
};

const COLLAPSE_KEY = 'voxforge_sidebar_collapsed';

export const Navigation: React.FC<NavigationProps> = ({
  activeTab,
  setActiveTab,
  updateInfo,
  onOpenUpdateCenter,
  onOpenRuntimeSetup,
  onOpenApiDocs,
  mobileOpen = false,
  onCloseMobile,
}) => {
  const isDesktop = useAppSelector((s) => s.setup.isDesktop);
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const [showMoreInSimple, setShowMoreInSimple] = useState<boolean>(false);
  const isSimple = uiMode === 'simple';
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const selectTab = (id: TabId) => {
    setActiveTab(id);
    onCloseMobile?.();
  };

  useEffect(() => {
    if (!mobileOpen || !onCloseMobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileOpen, onCloseMobile]);

  const renderNavItem = (
    { id, label, icon: Icon, title }: NavGroupItem,
    isDrawer: boolean
  ) => {
    const isActive = activeTab === id;
    const hideLabelsDesktop = collapsed;
    return (
      <button
        key={id}
        type="button"
        data-tab={id}
        onClick={() => selectTab(id)}
        aria-current={isActive ? 'page' : undefined}
        title={title}
        className={`group relative w-full flex items-center ${
          hideLabelsDesktop
            ? 'justify-center px-0'
            : isDrawer
            ? 'gap-2.5 px-3 h-10 text-[13px]'
            : 'justify-center lg:justify-start lg:gap-2.5 px-0 lg:px-2.5 h-7 text-xs'
        } ${hideLabelsDesktop ? 'h-7 text-xs' : ''} rounded-md font-medium whitespace-nowrap transition-colors ${
          isActive
            ? 'bg-elevated text-content'
            : 'text-content-muted hover:text-content hover:bg-elevated/60'
        }`}
      >
        {isActive && (
          <span
            className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r bg-brand"
            aria-hidden
          />
        )}
        <Icon
          className={`w-[15px] h-[15px] shrink-0 ${
            isActive ? 'text-brand' : 'text-content-muted group-hover:text-content-secondary'
          }`}
          strokeWidth={1.75}
        />
        {!hideLabelsDesktop && (
          <span className={`truncate ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>{label}</span>
        )}
      </button>
    );
  };

  const renderRail = (isDrawer: boolean) => {
    const showDesktopLabels = !collapsed;
    const widthClass = isDrawer
      ? 'w-[220px]'
      : collapsed
      ? 'w-[56px]'
      : 'w-[56px] lg:w-[196px]';

    return (
      <aside
        aria-label="Primary studio navigation"
        className={`${widthClass} h-full bg-surface border-r border-line flex flex-col justify-between select-none transition-[width] duration-150 shrink-0`}
      >
        {/* Top brand (hidden on desktop rail because TitleBar owns it) + collapse */}
        <div className="flex flex-col min-h-0 flex-1">
          <div
            className={`${
              isDesktop && !isDrawer ? 'min-h-[40px]' : 'min-h-[52px]'
            } px-3 py-2 border-b border-line flex items-center shrink-0 ${
              collapsed && !isDrawer ? 'justify-center' : 'justify-between gap-2'
            }`}
          >
            {(!collapsed || isDrawer) && (
              isDesktop && !isDrawer ? (
                <span className="vf-label hidden lg:inline truncate">Workspace</span>
              ) : (
                <div className="min-w-0">
                  <Logo size={22} />
                </div>
              )
            )}
            {!isDrawer && (
              <button
                type="button"
                onClick={toggleCollapsed}
                className="vf-icon-btn w-7 h-7 hidden lg:inline-flex shrink-0"
                aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              >
                {collapsed ? (
                  <PanelLeftOpen className="w-4 h-4" />
                ) : (
                  <PanelLeftClose className="w-4 h-4" />
                )}
              </button>
            )}
            {isDrawer && onCloseMobile && (
              <button
                type="button"
                onClick={onCloseMobile}
                className="vf-icon-btn w-7 h-7 shrink-0"
                aria-label="Close navigation"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Grouped nav */}
          <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-4 vf-scroll">
            <div className="space-y-1">
              {showDesktopLabels && (
                <div className={`px-2.5 pb-1 vf-label ${isDrawer ? 'block' : 'hidden lg:block'}`}>
                  {isSimple ? 'Create' : 'Studio'}
                </div>
              )}
              {STUDIO_NAV.filter((item) =>
                !isSimple || showMoreInSimple || SIMPLE_PRIMARY_IDS.has(item.id) || activeTab === item.id
              ).map((item) => renderNavItem(item, isDrawer))}
            </div>

            <div className="space-y-1">
              {showDesktopLabels && (
                <div className={`px-2.5 pb-1 vf-label ${isDrawer ? 'block' : 'hidden lg:block'}`}>
                  {isSimple ? 'Models' : 'Infrastructure'}
                </div>
              )}
              {SYSTEM_NAV.filter((item) =>
                !isSimple || showMoreInSimple || SIMPLE_PRIMARY_IDS.has(item.id) || activeTab === item.id
              ).map((item) => renderNavItem(item, isDrawer))}
            </div>

            {isSimple && (
              <button
                type="button"
                onClick={() => setShowMoreInSimple((v) => !v)}
                aria-expanded={showMoreInSimple}
                title="Show or hide Workflows, Hardware, and QA Lab"
                className={`w-full flex items-center ${
                  collapsed && !isDrawer
                    ? 'justify-center px-0 h-7 text-xs'
                    : isDrawer
                    ? 'gap-2.5 px-3 h-9 text-[13px]'
                    : 'justify-center lg:justify-start lg:gap-2 px-0 lg:px-2.5 h-7 text-2xs'
                } rounded-md text-content-muted hover:text-content hover:bg-elevated/60 transition-colors`}
              >
                <ChevronRight
                  className={`w-3.5 h-3.5 shrink-0 transition-transform ${showMoreInSimple ? 'rotate-90' : ''}`}
                />
                {showDesktopLabels && (
                  <span className={`truncate ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>
                    {showMoreInSimple ? 'Fewer tools' : 'More tools'}
                  </span>
                )}
              </button>
            )}
          </nav>
        </div>

        {/* Pinned bottom utilities */}
        <div className="p-2 border-t border-line space-y-1 shrink-0 bg-ink-900/50">
          {!isDesktop && onOpenRuntimeSetup && (
            <button
              type="button"
              onClick={() => {
                onOpenRuntimeSetup();
                onCloseMobile?.();
              }}
              className={`w-full flex items-center ${
                collapsed && !isDrawer
                  ? 'justify-center px-0 h-7 text-xs'
                  : isDrawer
                  ? 'gap-2.5 px-3 h-10 text-[13px]'
                  : 'justify-center lg:justify-start lg:gap-2.5 px-0 lg:px-2.5 h-7 text-xs'
              } rounded-md font-medium text-content-muted hover:text-content hover:bg-elevated/60 transition-colors`}
              title="Configure local neural runtime or remote connection"
            >
              <SlidersHorizontal className="w-[15px] h-[15px] text-content-muted shrink-0" strokeWidth={1.75} />
              {showDesktopLabels && (
                <span className={`truncate ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>
                  Runtime Setup
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (onOpenApiDocs) onOpenApiDocs();
              else openExternalUrl(`${getApiBaseUrl()}/docs`);
              onCloseMobile?.();
            }}
            className={`w-full flex items-center ${
              collapsed && !isDrawer
                ? 'justify-center px-0 h-7 text-xs'
                : isDrawer
                ? 'gap-2.5 px-3 h-10 text-[13px]'
                : 'justify-center lg:justify-start lg:gap-2.5 px-0 lg:px-2.5 h-7 text-xs'
            } rounded-md font-medium text-content-muted hover:text-content hover:bg-elevated/60 transition-colors`}
            title="Interactive API reference"
          >
            <Activity className="w-[15px] h-[15px] text-content-muted shrink-0" strokeWidth={1.75} />
            {showDesktopLabels && (
              <span className={`truncate ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>
                API Docs
              </span>
            )}
          </button>

          {onOpenUpdateCenter && (
            <button
              type="button"
              onClick={() => {
                onOpenUpdateCenter();
                onCloseMobile?.();
              }}
              className={`relative w-full flex items-center ${
                collapsed && !isDrawer
                  ? 'justify-center px-0 h-7 text-xs'
                  : isDrawer
                  ? 'justify-between px-3 h-10 text-[13px]'
                  : 'justify-center lg:justify-between px-0 lg:px-2.5 h-7 text-xs'
              } rounded-md font-medium border transition-colors ${
                updateInfo?.update_available
                  ? 'vf-tint-brand'
                  : 'border-transparent text-content-muted hover:text-content hover:bg-elevated/60'
              }`}
              title={
                updateInfo?.update_available
                  ? `Click to install v${updateInfo.latest_version} & restart automatically`
                  : `Software updates (v${updateInfo?.current_version || __APP_VERSION__})`
              }
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <ArrowUpCircle
                  className={`w-[15px] h-[15px] shrink-0 ${
                    updateInfo?.update_available ? 'text-brand' : 'text-content-muted'
                  }`}
                  strokeWidth={1.75}
                />
                {showDesktopLabels && (
                  <span className={`truncate ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>
                    {updateInfo?.update_available && updateInfo.latest_version
                      ? `Update to v${updateInfo.latest_version}`
                      : 'Updates'}
                  </span>
                )}
              </span>
              {showDesktopLabels && !updateInfo?.update_available && (
                <span className={`text-2xs font-mono text-content-muted shrink-0 ${isDrawer ? 'inline' : 'hidden lg:inline'}`}>
                  v{updateInfo?.current_version || __APP_VERSION__}
                </span>
              )}
              {updateInfo?.update_available && (
                <span
                  className={`absolute top-1 right-1.5 w-2 h-2 rounded-full bg-brand ring-2 ring-surface ${
                    collapsed ? 'block' : isDrawer ? 'hidden' : 'block lg:hidden'
                  }`}
                />
              )}
            </button>
          )}
        </div>
      </aside>
    );
  };

  return (
    <>
      <div className="hidden md:flex h-full shrink-0">{renderRail(false)}</div>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 flex md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            className="fixed inset-0 bg-ink-1000/75 backdrop-blur-sm"
            onClick={onCloseMobile}
            aria-hidden
          />
          <div className="relative z-10 h-full">{renderRail(true)}</div>
        </div>
      )}
    </>
  );
};

interface TopContextBarProps {
  activeTab: TabId;
  hardware: HardwareInfo | null;
  onNavigate: (tab: TabId) => void;
  onToggleDictation?: () => void;
  isDictationOpen?: boolean;
  onOpenCommandPalette?: () => void;
  onOpenMobileNav?: () => void;
}

export const TopContextBar: React.FC<TopContextBarProps> = ({
  activeTab,
  hardware,
  onNavigate,
  onToggleDictation,
  isDictationOpen,
  onOpenCommandPalette,
  onOpenMobileNav,
}) => {
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const meta = TAB_META[activeTab];
  const engineCount = hardware?.registered_engines?.length ?? 0;

  return (
    <header className="h-11 shrink-0 border-b border-line bg-surface px-3 sm:px-4 flex items-center justify-between gap-3 select-none relative z-20">
      {/* Left: mobile drawer + breadcrumb */}
      <div className="flex items-center gap-2 min-w-0">
        {onOpenMobileNav && (
          <button
            type="button"
            onClick={onOpenMobileNav}
            className="vf-icon-btn w-10 h-10 md:hidden -ml-1.5"
            aria-label="Open navigation menu"
          >
            <Menu className="w-4 h-4" />
          </button>
        )}

        <div className="flex items-center gap-1.5 text-xs min-w-0">
          <span className="text-content-muted hidden sm:inline">{meta.group}</span>
          <ChevronRight className="w-3.5 h-3.5 text-content-muted hidden sm:inline shrink-0" />
          <span className="font-semibold text-content truncate">{meta.label}</span>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('hardware')}
          className="hidden lg:inline-flex items-center gap-1.5 h-6 px-2 rounded hover:bg-elevated text-2xs text-content-muted hover:text-content transition-colors vf-tnum"
          title={
            hardware
              ? `System profile: ${hardware.hardware_tier.replace(/_/g, ' ')} · Click to inspect computer & voice engines`
              : 'Inspect computer & voice engines'
          }
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${hardware ? 'bg-success' : 'bg-content-muted'}`}
          />
          <span>
            {hardware ? `Ready · ${engineCount} voice engines` : 'Offline'}
          </span>
        </button>
      </div>

      {/* Right: Simple/Studio toggle + Command palette + Dictate + MCP */}
      <div className="flex items-center gap-1.5 shrink-0">
        <div
          className="vf-segment h-7 shrink-0"
          role="group"
          aria-label="Workspace interface mode"
        >
          <button
            type="button"
            aria-pressed={uiMode === 'simple'}
            onClick={() => dispatch(setUiMode('simple'))}
            title="Calm layout for everyday speech generation and voice cloning"
            className={`vf-segment-item h-6 px-2 text-2xs ${uiMode === 'simple' ? 'is-active' : ''}`}
          >
            Simple
          </button>
          <button
            type="button"
            aria-pressed={uiMode === 'studio'}
            onClick={() => dispatch(setUiMode('studio'))}
            title="Full workbench with Inspector, Mastering Rack, Takes, and Diagnostics"
            className={`vf-segment-item h-6 px-2 text-2xs ${uiMode === 'studio' ? 'is-active' : ''}`}
          >
            Studio
          </button>
        </div>

        {onOpenCommandPalette && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="flex items-center gap-2 h-7 px-2.5 rounded-md bg-well border border-line text-xs text-content-muted hover:text-content hover:border-line-strong transition-colors"
            title="Open Command Palette (Ctrl+K)"
          >
            <Search className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Jump or search…</span>
            <kbd className="hidden md:inline-block text-2xs font-mono px-1.5 py-0.5 rounded bg-surface border border-line text-content-muted">
              Ctrl K
            </kbd>
          </button>
        )}

        {onToggleDictation && (
          <button
            type="button"
            onClick={onToggleDictation}
            aria-pressed={isDictationOpen}
            className={`flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs font-medium whitespace-nowrap border transition-colors ${
              isDictationOpen
                ? 'vf-tint-danger'
                : 'bg-elevated border-line text-content-secondary hover:text-content hover:border-line-strong'
            }`}
            title="Push-to-talk dictation (Ctrl+Shift+D)"
          >
            <Mic
              className={`w-3.5 h-3.5 ${isDictationOpen ? 'text-danger' : 'text-content-secondary'}`}
              strokeWidth={2}
            />
            <span className="hidden sm:inline">Dictate</span>
          </button>
        )}

        <AgentBeacon />
      </div>
    </header>
  );
};
