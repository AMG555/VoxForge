import React, { useState, useEffect, useRef, Suspense, lazy } from 'react';
import { Navigation, TopContextBar, TabId, TAB_META } from './components/Navigation';
import { WorkflowsDashboard } from './components/workflows/WorkflowsDashboard';
import { DictationBar } from './components/dictation/DictationBar';
import { UpdateCenter } from './components/common/UpdateCenter';
import { ApiDocsModal } from './components/common/ApiDocsModal';
import { ServerAccessToken } from './components/common/ServerAccessToken';
import { CommandPalette } from './components/common/CommandPalette';
import { TitleBar } from './components/desktop/TitleBar';
import { FirstRunWizard } from './components/setup/FirstRunWizard';
import { HardwareInfo, SystemUpdateInfo, Voice } from './types';
import { api, UNAUTHORIZED_EVENT } from './services/api';
import { WorkflowStorage } from './services/workflowStorage';
import { useAppDispatch } from './store';
import { useGetSetupStatusQuery, useSaveSetupConfigMutation } from './store/setupApi';
import { setWizardOpen } from './store/setupSlice';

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

// Cloned voice profiles are persisted server-side and are returned by
// `GET /v1/voices`. A clone cached in localStorage from an earlier session or a
// different machine must not stay selectable once the server has answered
// without it: synthesizing it would silently fall back to a different speaker.
// Designed/persona/imported voices are client-side constructs, so they are kept.
function isServerBackedClone(v: Voice): boolean {
  return (
    v.tags?.includes('cloned') === true ||
    v.id.startsWith('qwen3-cloned-') ||
    v.id.startsWith('cloned-')
  );
}

// Non-default panels are code-split so the initial bundle only carries the
// Workflows dashboard. Each loads on first navigation to its tab.
const PipelineCanvas = lazy(() =>
  import('./components/canvas/PipelineCanvas').then((m) => ({ default: m.PipelineCanvas }))
);
const MultiTrackTimeline = lazy(() =>
  import('./components/timeline/MultiTrackTimeline').then((m) => ({ default: m.MultiTrackTimeline }))
);
const VoiceLab = lazy(() =>
  import('./components/voices/VoiceLab').then((m) => ({ default: m.VoiceLab }))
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

export const App: React.FC = () => {
  const dispatch = useAppDispatch();
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    const fromHash = window.location.hash.replace(/^#\/?/, '').split('/')[0];
    return fromHash && Object.prototype.hasOwnProperty.call(TAB_META, fromHash)
      ? (fromHash as TabId)
      : 'workflows';
  });
  const [activeWorkflowId, setActiveWorkflowId] = useState<string>(() => WorkflowStorage.getActiveWorkflowId());
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [isDictationOpen, setIsDictationOpen] = useState<boolean>(false);
  const [voiceLabInitialText, setVoiceLabInitialText] = useState<string>('');
  const [updateInfo, setUpdateInfo] = useState<SystemUpdateInfo | null>(null);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState<boolean>(false);
  const [autoStartUpdate, setAutoStartUpdate] = useState<boolean>(false);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);
  const [isApiDocsOpen, setIsApiDocsOpen] = useState<boolean>(false);
  const [isTokenPromptOpen, setIsTokenPromptOpen] = useState<boolean>(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState<boolean>(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState<boolean>(false);
  const autoOpenedWizardRef = useRef<boolean>(false);

  // Tab state used to live only in React, so the browser/desktop Back button did
  // nothing (or left the app). The hash now holds the current tab: browser Back
  // and Forward walk the same history the tab bar created, and a reload restores
  // the view you were on.
  useEffect(() => {
    const target = `#/${activeTab}`;
    if (window.location.hash === target) return;
    const state = { tab: activeTab };
    if (!window.location.hash) {
      // The first tab is not a navigation step; drop it from history so Back at
      // the start of the session still leaves the app instead of bouncing.
      window.history.replaceState(state, '', target);
    } else {
      window.history.pushState(state, '', target);
    }
  }, [activeTab]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const fromState = (event.state as { tab?: string } | null)?.tab;
      const fromHash = window.location.hash.replace(/^#\/?/, '').split('/')[0];
      const next = fromState || fromHash;
      if (next && Object.prototype.hasOwnProperty.call(TAB_META, next)) {
        setActiveTab(next as TabId);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => setIsTokenPromptOpen(true);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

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
    try {
      const info = await api.checkSystemUpdate(force);
      setUpdateInfo(info);
    } catch (e) {
      // Non-fatal: the update endpoint is unreachable during offline/local UI dev.
      console.warn('System update check failed (server offline?)', e);
    } finally {
      setIsCheckingUpdates(false);
    }
  };

  useEffect(() => {
    refreshSystemUpdate(false);
    const timer = window.setInterval(() => refreshSystemUpdate(false), 30 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    // Fetch readiness / hardware profile. On failure the profile is genuinely
    // unknown, so leave it null and let each panel show an offline state rather
    // than inventing a tier and an engine list that may not exist.
    api.getReadiness().then(setHardware).catch((e) => {
      console.warn('Readiness probe failed (backend offline); hardware profile unavailable', e);
      setHardware(null);
    });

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
          {
            id: 'pa-IN-VaaniNeural',
            name: 'Vaani (Neural - ਪੰਜਾਬੀ)',
            engine_id: 'edge-tts',
            language: 'pa-IN',
            gender: 'female',
            sample_rate_hz: 24000,
            tags: ['punjabi', 'energetic'],
          },
        ];
        const customIds = new Set(custom.map((c) => c.id));
        setVoices(dedupeVoices([...custom, ...fallback.filter((f) => !customIds.has(f.id))]));
      });
  }, []);

  const isCustomVoice = (v: Voice) =>
    v.tags?.some((t) => ['cloned', 'designed', 'imported', 'custom'].includes(t)) ||
    v.id.startsWith('cloned-') ||
    v.id.startsWith('qwen3-cloned-') ||
    v.id.startsWith('designed-') ||
    v.id.startsWith('persona-') ||
    v.id.startsWith('custom-');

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

  const handleVoiceDeleted = (voiceId: string) => {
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
          setActiveTab={setActiveTab}
          hardware={hardware}
          updateInfo={updateInfo}
          onOpenUpdateCenter={() => {
            const shouldAutoApply = Boolean(updateInfo?.update_available && updateInfo?.can_self_update);
            setAutoStartUpdate(shouldAutoApply);
            setIsUpdateModalOpen(true);
            if (!shouldAutoApply) {
              refreshSystemUpdate(false);
            }
          }}
          onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
          onOpenApiDocs={() => setIsApiDocsOpen(true)}
          mobileOpen={isMobileNavOpen}
          onCloseMobile={() => setIsMobileNavOpen(false)}
        />

        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <TopContextBar
            activeTab={activeTab}
            hardware={hardware}
            onNavigate={setActiveTab}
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
          />
        )}
        {activeTab === 'timeline' && <MultiTrackTimeline voices={voices} />}
        {activeTab === 'voices' && (
          <VoiceLab
            voices={voices}
            hardware={hardware}
            onVoiceCreated={handleVoiceCreated}
            onVoiceDeleted={handleVoiceDeleted}
            onNavigateTab={setActiveTab}
            initialText={voiceLabInitialText}
          />
        )}
        {activeTab === 'catalog' && <ModelCatalog />}
        {activeTab === 'hardware' && (
          <HardwareInspector
            hardware={hardware}
            onNavigateTab={setActiveTab}
            updateInfo={updateInfo}
            onOpenUpdates={() => {
              const shouldAutoApply = Boolean(updateInfo?.update_available && updateInfo?.can_self_update);
              setAutoStartUpdate(shouldAutoApply);
              setIsUpdateModalOpen(true);
              if (!shouldAutoApply) {
                refreshSystemUpdate(true);
              }
            }}
            onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
          />
        )}
        {activeTab === 'qa' && <AbTestLab voices={voices} />}
              </div>
            </Suspense>
          </main>
        </div>
      </div>

      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        onNavigate={setActiveTab}
        onToggleDictation={() => setIsDictationOpen((prev) => !prev)}
        onOpenUpdates={() => {
          const shouldAutoApply = Boolean(updateInfo?.update_available && updateInfo?.can_self_update);
          setAutoStartUpdate(shouldAutoApply);
          setIsUpdateModalOpen(true);
          if (!shouldAutoApply) {
            refreshSystemUpdate(false);
          }
        }}
        onOpenRuntimeSetup={() => dispatch(setWizardOpen(true))}
        onOpenApiDocs={() => setIsApiDocsOpen(true)}
        voices={voices}
      />

      <UpdateCenter
        isOpen={isUpdateModalOpen}
        onClose={() => {
          setIsUpdateModalOpen(false);
          setAutoStartUpdate(false);
        }}
        updateInfo={updateInfo}
        onRefresh={refreshSystemUpdate}
        isChecking={isCheckingUpdates}
        autoStartUpdate={autoStartUpdate}
      />

      {/* VoxForge Global Push-to-Talk Dictation Studio */}
      <DictationBar
        isOpen={isDictationOpen}
        onClose={() => setIsDictationOpen(false)}
        onOpen={() => setIsDictationOpen(true)}
        onSendToVoiceLab={(text) => {
          if (text) setVoiceLabInitialText(text);
          setActiveTab('voices');
          setIsDictationOpen(false);
        }}
      />

      <FirstRunWizard />
      <ApiDocsModal isOpen={isApiDocsOpen} onClose={() => setIsApiDocsOpen(false)} />
      <ServerAccessToken
        isOpen={isTokenPromptOpen}
        onClose={() => setIsTokenPromptOpen(false)}
      />
    </div>
  );
};

export default App;
