import React, { useCallback, useState, useEffect, useRef, Suspense, lazy } from 'react';
import { Navigation, TopContextBar, TabId, TAB_META } from './components/Navigation';
import { DictationBar } from './components/dictation/DictationBar';
import { FirstRunWizard } from './components/setup/FirstRunWizard';
import { TitleBar } from './components/desktop/TitleBar';
import { HardwareInfo, SystemUpdateInfo, Voice } from './types';
import { api, UNAUTHORIZED_EVENT } from './services/api';
import { WorkflowStorage } from './services/workflowStorage';
import { useAppDispatch } from './store';
import { useGetSetupStatusQuery, useSaveSetupConfigMutation } from './store/setupApi';
import { setWizardOpen } from './store/setupSlice';
import { isCustomVoice, isServerBackedClone } from './utils/voiceHelpers';

function dedupeVoices(list: Voice[]): Voice[] {
  const seen = new Set<string>();
  const out: Voice[] = [];
  for (const v of list) {
    if (!seen.has(v.id)) {
      seen.add(v.id);
      out.push(v);
    }
  }
  return out;
}

// Non-default panels and on-demand modals are code-split so the initial bundle
// only carries the shell, global dictation hotkey listener, and first-run wizard.
const WorkflowsDashboard = lazy(() =>
  import('./components/workflows/WorkflowsDashboard').then((m) => ({
    default: m.WorkflowsDashboard,
  }))
);
const CommandPalette = lazy(() =>
  import('./components/common/CommandPalette').then((m) => ({
    default: m.CommandPalette,
  }))
);
const UpdateCenter = lazy(() =>
  import('./components/common/UpdateCenter').then((m) => ({
    default: m.UpdateCenter,
  }))
);
const ApiDocsModal = lazy(() =>
  import('./components/common/ApiDocsModal').then((m) => ({
    default: m.ApiDocsModal,
  }))
);
const ServerAccessToken = lazy(() =>
  import('./components/common/ServerAccessToken').then((m) => ({
    default: m.ServerAccessToken,
  }))
);
const PipelineCanvas = lazy(() =>
  import('./components/canvas/PipelineCanvas').then((m) => ({ default: m.PipelineCanvas }))
);
const MultiTrackTimeline = lazy(() =>
  import('./components/timeline/MultiTrackTimeline').then((m) => ({ default: m.MultiTrackTimeline }))
);
const VoiceLab = lazy(() =>
  import('./components/voices/VoiceLab').then((m) => ({ default: m.VoiceLab }))
);
const DubbingStudio = lazy(() =>
  import('./components/studio/DubbingStudio').then((m) => ({ default: m.DubbingStudio }))
);
const AudiobooksStudio = lazy(() =>
  import('./components/studio/AudiobooksStudio').then((m) => ({ default: m.AudiobooksStudio }))
);
const HardwareInspector = lazy(() =>
  import('./components/telemetry/HardwareInspector').then((m) => ({ default: m.HardwareInspector }))
);
const AbTestLab = lazy(() =>
  import('./components/qa/AbTestLab').then((m) => ({ default: m.AbTestLab }))
);
const ModelCatalog = lazy(() =>
  import('./components/catalog/ModelCatalog').then((m) => ({ default: m.ModelCatalog }))
);

const PanelFallback: React.FC<{ label: string }> = ({ label }) => (
  <div
    className="flex-1 flex items-center justify-center text-content-muted font-mono text-xs"
    role="status"
    aria-live="polite"
  >
    Loading {label}…
  </div>
);

// Legacy/short aliases for the Story Timeline workspace, whose internal
// tab id stays `timeline` so saved deep links keep working.
const TAB_HASH_ALIASES: Record<string, TabId> = {
  stories: 'timeline',
  podcast: 'timeline',
  podcasts: 'timeline',
  'stories-podcasts': 'timeline',
};

function resolveTabFromHash(hash: string): TabId | null {
  const raw = hash.replace(/^#\/?/, '').split('/')[0];
  const mapped = TAB_HASH_ALIASES[raw] || raw;
  return mapped && Object.prototype.hasOwnProperty.call(TAB_META, mapped)
    ? (mapped as TabId)
    : null;
}

export const App: React.FC = () => {
  const dispatch = useAppDispatch();
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    return resolveTabFromHash(window.location.hash) ?? 'voices';
  });
  const [activeWorkflowId, setActiveWorkflowId] = useState<string>(() => WorkflowStorage.getActiveWorkflowId());
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [isDictationOpen, setIsDictationOpen] = useState<boolean>(false);
  const [voiceLabInitialText, setVoiceLabInitialText] = useState<string>('');
  const [voiceLabSelectedVoiceId, setVoiceLabSelectedVoiceId] = useState<string | null>(null);
  const [updateInfo, setUpdateInfo] = useState<SystemUpdateInfo | null>(null);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState<boolean>(false);
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);
  const [isApiDocsOpen, setIsApiDocsOpen] = useState<boolean>(false);
  const [isTokenPromptOpen, setIsTokenPromptOpen] = useState<boolean>(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState<boolean>(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState<boolean>(false);
  const autoOpenedWizardRef = useRef<boolean>(false);
  const canvasLeaveGuardRef = useRef<(() => boolean) | null>(null);
  const lastSidecarPrewarmRef = useRef<number>(0);
  const activeTabRef = useRef<TabId>(activeTab);
  activeTabRef.current = activeTab;

  const handleCanvasLeaveGuardChange = useCallback((guard: (() => boolean) | null) => {
    canvasLeaveGuardRef.current = guard;
  }, []);

  const navigateToTab = useCallback((next: TabId): boolean => {
    if (next === activeTabRef.current) return true;
    if (activeTabRef.current === 'canvas') {
      const guard = canvasLeaveGuardRef.current;
      if (guard && !guard()) return false;
    }
    setActiveTab(next);
    return true;
  }, []);

  // Tab state used to live only in React, so the browser/desktop Back button did
  // nothing (or left the app). The hash now holds the current tab: browser Back
  // and Forward walk the same history the tab bar created, and a reload restores
  // the view you were on.
  useEffect(() => {
    const target = `#/${activeTab}`;
    if (window.location.hash === target) return;
    const state = { tab: activeTab };
    const rawHash = window.location.hash.replace(/^#\/?/, '').split('/')[0];
    if (!window.location.hash || TAB_HASH_ALIASES[rawHash]) {
      // The first tab and legacy aliases are not navigation steps; drop them
      // from history so Back does not bounce through a redirect.
      window.history.replaceState(state, '', target);
    } else {
      window.history.pushState(state, '', target);
    }
  }, [activeTab]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const fromState = (event.state as { tab?: string } | null)?.tab;
      const next =
        fromState && Object.prototype.hasOwnProperty.call(TAB_META, fromState)
          ? (fromState as TabId)
          : resolveTabFromHash(window.location.hash);
      if (!next) return;
      if (activeTabRef.current === 'canvas' && next !== 'canvas') {
        const guard = canvasLeaveGuardRef.current;
        if (guard && !guard()) {
          window.history.pushState({ tab: activeTabRef.current }, '', `#/${activeTabRef.current}`);
          return;
        }
      }
      setActiveTab(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => setIsTokenPromptOpen(true);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const requestSidecarPrewarm = useCallback(() => {
    // Background hint so an idle-stopped neural sidecar starts loading while
    // the user is already interacting with the app. Throttled to avoid hitting
    // the server on every keystroke/click; cycle/synthesis requests still
    // lazily start the sidecar if this hint is skipped or fails.
    const now = Date.now();
    if (now - lastSidecarPrewarmRef.current < 15000) return;
    lastSidecarPrewarmRef.current = now;
    void api.prewarmSidecar().catch((err) => {
      console.debug('Sidecar prewarm request failed (non-fatal)', err);
    });
  }, []);

  useEffect(() => {
    requestSidecarPrewarm();
    const onFocus = () => requestSidecarPrewarm();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') requestSidecarPrewarm();
    };
    const onInteraction = () => requestSidecarPrewarm();
    // While the app is visible, check in below the server's default 5-minute
    // idle TTL so an active reading/editing session never pays a neural-sidecar
    // cold start. Hidden tabs stop checking in, letting idle auto-stop reclaim
    // model memory normally.
    const keepWarmTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') requestSidecarPrewarm();
    }, 60000);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pointerdown', onInteraction, { passive: true, capture: true });
    window.addEventListener('keydown', onInteraction, { capture: true });
    return () => {
      window.clearInterval(keepWarmTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointerdown', onInteraction, { capture: true });
      window.removeEventListener('keydown', onInteraction, { capture: true });
    };
  }, [requestSidecarPrewarm]);

  useEffect(() => {
    requestSidecarPrewarm();
  }, [activeTab, requestSidecarPrewarm]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const { data: setupStatus } = useGetSetupStatusQuery();
  const [saveSetupConfig] = useSaveSetupConfigMutation();
  const selfHealedSetupRef = useRef<boolean>(false);

  useEffect(() => {
    if (!setupStatus || setupStatus.config.setup_completed) return;

    // Something VoxForge itself provisioned is already present (a managed venv,
    // its own Piper binary, or catalog weights). Packages that merely exist in
    // whatever Python happens to be on PATH are not VoxForge's install.
    const anythingInstalled =
      setupStatus.managed_venv_ready ||
      setupStatus.piper_native_installed ||
      (setupStatus.installed_model_files?.length ?? 0) > 0;

    if (anythingInstalled) {
      if (selfHealedSetupRef.current) return;
      selfHealedSetupRef.current = true;
      void saveSetupConfig({
        setup_completed: true,
        runtime_profile: setupStatus.config.runtime_profile || 'rust_core',
      })
        .unwrap()
        .catch((err) => {
          console.warn('Could not record existing runtime as installed', err);
        });
      return;
    }

    if (!autoOpenedWizardRef.current) {
      autoOpenedWizardRef.current = true;
      dispatch(setWizardOpen(true));
    }
  }, [setupStatus, dispatch, saveSetupConfig]);

  const refreshSystemUpdate = async (force = false) => {
    setIsCheckingUpdates(true);
    setUpdateCheckError(null);
    try {
      const info = await api.checkSystemUpdate(force);
      setUpdateInfo(info);
    } catch (e: any) {
      const message = e?.message || 'Could not reach the update service';
      // Do not leave stale update banners on screen after a failed check.
      if (force) setUpdateInfo(null);
      setUpdateCheckError(message);
      throw e instanceof Error ? e : new Error(message);
    } finally {
      setIsCheckingUpdates(false);
    }
  };

  useEffect(() => {
    refreshSystemUpdate(false).catch((e) => {
      // Non-fatal: the update endpoint is unreachable during offline/local UI dev.
      console.warn('System update check failed (server offline?)', e);
    });
    const timer = window.setInterval(() => {
      refreshSystemUpdate(false).catch(() => {
        // Background refresh failures are surfaced in the update modal.
      });
    }, 30 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  const openUpdateCenter = () => {
    setIsUpdateModalOpen(true);
    void refreshSystemUpdate(false).catch(() => {
      // Error is stored in updateCheckError and shown in the modal.
    });
  };

  useEffect(() => {
    // Fetch readiness / hardware profile. A transient failure must not leave the
    // app permanently "Offline", so retry while the probe is unavailable.
    let cancelled = false;
    let retryTimer: number | null = null;
    const loadReadiness = () => {
      api
        .getReadiness()
        .then((info) => {
          if (!cancelled) setHardware(info);
        })
        .catch((e) => {
          if (cancelled) return;
          console.warn('Readiness probe failed (backend offline); hardware profile unavailable', e);
          setHardware(null);
          retryTimer = window.setTimeout(loadReadiness, 8000);
        });
    };
    loadReadiness();

    const getCustomVoices = (): Voice[] => {
      try {
        const stored = localStorage.getItem('voxforge_custom_voices');
        return stored ? JSON.parse(stored) : [];
      } catch (e) {
        console.warn('Failed to read stored custom voices', e);
        return [];
      }
    };

    // Fetch voice catalog and merge persistent local cloned voices
    api
      .getVoices()
      .then((fetched) => {
        const fetchedIds = new Set(fetched.map((f) => f.id));
        const custom = dedupeVoices(getCustomVoices()).filter(
          (v) => !isServerBackedClone(v) || fetchedIds.has(v.id)
        );
        const customIds = new Set(custom.map((c) => c.id));
        setVoices(dedupeVoices([...custom, ...fetched.filter((f) => !customIds.has(f.id))]));
      })
      .catch((err) => {
        // Do not fail silently: the server is the source of truth for the voice
        // catalog, and when it is unreachable the app falls back to a static list
        // that may not match it.
        console.error('Failed to load voices from server; using offline fallback list', err);
        const custom = getCustomVoices();
        const fallback: Voice[] = [
          {
            id: 'en-US-AriaNeural',
            name: 'Aria (Neural)',
            engine_id: 'edge-tts',
            language: 'en-US',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['conversational'],
          },
          {
            id: 'en-US-GuyNeural',
            name: 'Guy (Neural)',
            engine_id: 'edge-tts',
            language: 'en-US',
            gender: 'male',
            sample_rate_hz: 24000,
            tags: ['friendly'],
          },
          {
            id: 'ml-IN-SobhanaNeural',
            name: 'Sobhana (Neural - മലയാളം)',
            engine_id: 'edge-tts',
            language: 'ml-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['malayalam', 'kerala', 'expressive'],
          },
          {
            id: 'ml-IN-MidhunNeural',
            name: 'Midhun (Neural - മലയാളം)',
            engine_id: 'edge-tts',
            language: 'ml-IN',
            gender: 'male',
            sample_rate_hz: 24000,
            tags: ['malayalam', 'kerala', 'broadcast'],
          },
          {
            id: 'hi-IN-SwaraNeural',
            name: 'Swara (Neural - हिन्दी)',
            engine_id: 'edge-tts',
            language: 'hi-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['hindi', 'conversational'],
          },
          {
            id: 'hi-IN-MadhurNeural',
            name: 'Madhur (Neural - हिन्दी)',
            engine_id: 'edge-tts',
            language: 'hi-IN',
            gender: 'male',
            sample_rate_hz: 24000,
            tags: ['hindi', 'storytelling'],
          },
          {
            id: 'ta-IN-PallaviNeural',
            name: 'Pallavi (Neural - தமிழ்)',
            engine_id: 'edge-tts',
            language: 'ta-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['tamil', 'expressive'],
          },
          {
            id: 'te-IN-ShrutiNeural',
            name: 'Shruti (Neural - తెలుగు)',
            engine_id: 'edge-tts',
            language: 'te-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['telugu', 'melodic'],
          },
          {
            id: 'kn-IN-SapnaNeural',
            name: 'Sapna (Neural - ಕನ್ನಡ)',
            engine_id: 'edge-tts',
            language: 'kn-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['kannada', 'conversational'],
          },
          {
            id: 'bn-IN-TanishaaNeural',
            name: 'Tanishaa (Neural - বাংলা)',
            engine_id: 'edge-tts',
            language: 'bn-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['bengali', 'expressive'],
          },
          {
            id: 'mr-IN-AarohiNeural',
            name: 'Aarohi (Neural - मराठी)',
            engine_id: 'edge-tts',
            language: 'mr-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['marathi', 'conversational'],
          },
          {
            id: 'gu-IN-DhwaniNeural',
            name: 'Dhwani (Neural - ગુજરાતી)',
            engine_id: 'edge-tts',
            language: 'gu-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['gujarati', 'expressive'],
          },
          {
            id: 'ur-IN-GulNeural',
            name: 'Gul (Neural - اردو)',
            engine_id: 'edge-tts',
            language: 'ur-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['urdu', 'poetic'],
          },
        ];
        const customIds = new Set(custom.map((c) => c.id));
        setVoices(dedupeVoices([...custom, ...fallback.filter((f) => !customIds.has(f.id))]));
      });

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, []);

  // Persist custom voices as a side effect of state, never inside the setVoices
  // updater (React can invoke updaters more than once, which would double-write,
  // and StrictMode double-invokes effects on mount). The length guard makes the
  // empty initial state a no-op so it cannot clobber stored voices before the
  // async voice fetch resolves.
  useEffect(() => {
    if (voices.length === 0) return;
    try {
      const customVoices = voices.filter(isCustomVoice);
      localStorage.setItem('voxforge_custom_voices', JSON.stringify(customVoices));
    } catch (e) {
      console.error('Failed to persist custom voices to localStorage', e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voices]);

  const handleVoiceCreated = (newVoice: Voice) => {
    setVoices((prev) => [newVoice, ...prev.filter((v) => v.id !== newVoice.id)]);
  };

  const handleVoiceDeleted = async (voiceId: string): Promise<void> => {
    // Wait for the server before removing from the shared catalog; the caller
    // rolls back its optimistic local state and surfaces any failure. A 404
    // means the profile is already absent server-side (e.g. a legacy local-only
    // custom voice), so removing it locally is the correct outcome.
    try {
      await api.deleteVoiceProfile(voiceId);
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }
    setVoices((prev) => prev.filter((v) => v.id !== voiceId));
  };

  const handleOpenWorkflow = (id: string) => {
    setActiveWorkflowId(id);
    WorkflowStorage.setActiveWorkflowId(id);
    setActiveTab('canvas');
  };

  const handleCreateWorkflow = () => {
    const newWorkflow = WorkflowStorage.createWorkflow('Untitled Studio Workflow');
    setActiveWorkflowId(newWorkflow.id);
    setActiveTab('canvas');
  };

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-app text-content">
      <TitleBar />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <Navigation
          activeTab={activeTab}
          setActiveTab={navigateToTab}
          hardware={hardware}
          updateInfo={updateInfo}
          onOpenUpdateCenter={openUpdateCenter}
          onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
          onOpenApiDocs={() => setIsApiDocsOpen(true)}
          mobileOpen={isMobileNavOpen}
          onCloseMobile={() => setIsMobileNavOpen(false)}
        />

        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <TopContextBar
            activeTab={activeTab}
            hardware={hardware}
            onNavigate={navigateToTab}
            onToggleDictation={() => setIsDictationOpen(!isDictationOpen)}
            isDictationOpen={isDictationOpen}
            onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
            onOpenMobileNav={() => setIsMobileNavOpen(true)}
          />

          <main className="flex-1 flex min-h-0 overflow-hidden">
            <Suspense fallback={<PanelFallback label={activeTab} />}>
              <div key={activeTab} className="vf-enter flex-1 flex min-w-0 min-h-0 overflow-hidden">
        {activeTab === 'workflows' && (
          <WorkflowsDashboard
            onOpenWorkflow={handleOpenWorkflow}
            onCreateWorkflow={handleCreateWorkflow}
          />
        )}
        {activeTab === 'canvas' && (
          <PipelineCanvas
            voices={voices}
            initialWorkflowId={activeWorkflowId}
            onBackToWorkflows={() => setActiveTab('workflows')}
            onLeaveGuardChange={handleCanvasLeaveGuardChange}
          />
        )}
        {activeTab === 'timeline' && <MultiTrackTimeline voices={voices} />}
        {activeTab === 'dubbing' && (
          <DubbingStudio
            voices={voices}
            onNavigate={(tab) => navigateToTab(tab)}
          />
        )}
        {activeTab === 'audiobooks' && <AudiobooksStudio voices={voices} />}
        {activeTab === 'voices' && (
          <VoiceLab
            voices={voices}
            hardware={hardware}
            onVoiceCreated={handleVoiceCreated}
            onVoiceDeleted={handleVoiceDeleted}
            onNavigateTab={navigateToTab}
            initialText={voiceLabInitialText}
            onInitialTextConsumed={() => setVoiceLabInitialText('')}
            initialVoiceId={voiceLabSelectedVoiceId}
            onInitialVoiceApplied={() => setVoiceLabSelectedVoiceId(null)}
          />
        )}
        {activeTab === 'catalog' && <ModelCatalog />}
        {activeTab === 'hardware' && (
          <HardwareInspector
            hardware={hardware}
            onNavigateTab={navigateToTab}
            updateInfo={updateInfo}
            onOpenUpdates={openUpdateCenter}
            onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
          />
        )}
        {activeTab === 'qa' && <AbTestLab voices={voices} />}
              </div>
            </Suspense>
          </main>
        </div>
      </div>

      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            onNavigate={navigateToTab}
            onToggleDictation={() => setIsDictationOpen((prev) => !prev)}
            onOpenUpdates={openUpdateCenter}
            onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
            onOpenApiDocs={() => setIsApiDocsOpen(true)}
            voices={voices}
            onSelectVoice={(voiceId) => setVoiceLabSelectedVoiceId(voiceId)}
          />
        </Suspense>
      )}

      {isUpdateModalOpen && (
        <Suspense fallback={null}>
          <UpdateCenter
            isOpen={isUpdateModalOpen}
            onClose={() => {
              setIsUpdateModalOpen(false);
            }}
            updateInfo={updateInfo}
            onRefresh={refreshSystemUpdate}
            isChecking={isCheckingUpdates}
            refreshError={updateCheckError}
          />
        </Suspense>
      )}

      {/* VoxForge Global Push-to-Talk Dictation Studio */}
      <DictationBar
        isOpen={isDictationOpen}
        onClose={() => setIsDictationOpen(false)}
        onOpen={() => setIsDictationOpen(true)}
        onSendToVoiceLab={(text) => {
          if (text) setVoiceLabInitialText(text);
          if (navigateToTab('voices')) {
            setIsDictationOpen(false);
          }
        }}
      />

      <FirstRunWizard />
      {isApiDocsOpen && (
        <Suspense fallback={null}>
          <ApiDocsModal isOpen={isApiDocsOpen} onClose={() => setIsApiDocsOpen(false)} />
        </Suspense>
      )}
      {isTokenPromptOpen && (
        <Suspense fallback={null}>
          <ServerAccessToken
            isOpen={isTokenPromptOpen}
            onClose={() => setIsTokenPromptOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
};

export default App;
