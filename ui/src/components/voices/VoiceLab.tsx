import React, { useState, useRef, useEffect } from 'react';
import {
  Play,
  Loader2,
  Upload,
  X,
  Mic,
  Square,
  CheckCircle2,
  AlertTriangle,
  Key,
  Layers,
  Check,
  Activity,
  SlidersHorizontal,
  Download,
  FileUp,
  ArrowRightLeft,
  History,
  Lock,
  Unlock,
  Dice5,
  ShieldCheck,
  Gauge,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Plus,
  Trash2,
  Globe,
  Radio,
  RotateCcw,
  Eraser,
  Star,
} from 'lucide-react';
import { HardwareInfo, RuntimeEndpointStatus, RuntimeStatusResponse, Voice } from '../../types';
import { api, isAbortError } from '../../services/api';
import { useAppDispatch, useAppSelector } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';
import { removeFavoriteVoice, setUiMode, toggleFavoriteVoice } from '../../store/uiSlice';
import {
  assessEngineSystemFit,
  ENGINE_REFERENCE_MAP,
  getEngineBackendDisplayName,
  getEngineDisplayName,
  getSidecarBackendCapabilities,
} from '../../services/engineMetadata';
import { AudioVisualizer } from '../common/AudioVisualizer';
import {
  StudioAudioDeck,
  StudioFader,
  StudioSelect,
  StudioSelectOption,
  StudioSwitch,
  VuMeter,
} from '../common/StudioControls';
import { PronunciationModal } from './PronunciationModal';
import { VoiceTipsModal } from './VoiceTipsModal';
import { ManuscriptModal } from './ManuscriptModal';
import { BatchRenderModal } from './BatchRenderModal';
import { LanguageDialectBar } from './LanguageDialectBar';
import { VoiceRoster, VoiceRosterFilter, VoiceSortMode } from './VoiceRoster';
import { VoiceDesignModal } from './VoiceDesignModal';
import { VoiceBlendModal } from './VoiceBlendModal';
import { VoiceMasteringRack } from './VoiceMasteringRack';
import { VoiceLabToolsMenu } from './VoiceLabToolsMenu';
import { VoiceEngineGuideDrawer } from './VoiceEngineGuideDrawer';
import { SidecarLicensePrompt, VoiceLabConsentModals } from './VoiceLabConsentModals';
import {
  AudioProcessor,
  AudioQualityAssessment,
  StudioMasteringConfig,
  DEFAULT_STUDIO_MASTERING,
} from '../../services/audioProcessor';
import {
  SlangPreset,
} from '../../services/slangPresets';
import { downloadBlob } from '../../utils/studioHelpers';
import {
  personaFilename,
  takeDownloadFilename,
  voiceOutputFilename,
} from '../../utils/voiceToolHelpers';
import {
  CustomVoicePreset,
  PresetService,
} from '../../services/presetService';
import {
  detectLanguage,
  DetectedLanguage,
  ALL_646_LANGUAGES,
  normalizeDetectedLanguageCode,
  getSamplePromptForLanguage,
  isBuiltInSamplePrompt,
} from '../../services/languageDetector';
import {
  getCalibrationScript,
  getCalibrationScripts,
  isBuiltInCalibrationScript,
} from '../../services/calibrationScripts';
import {
  transliterateToNativeScript,
} from '../../services/transliterateService';
import {
  formatDeviceLabel,
  generateCryptoSafeId,
  insertTagAtSelection,
  isCustomVoice,
  isParalinguisticTagToken,
  tokenizeTeleprompterPrompt,
} from '../../utils/voiceHelpers';
import {
  ALL_VOICE_LANGUAGES,
  ALL_VOICE_MODELS,
  deriveInstalledVoiceModels,
  deriveVoiceLanguageOptions,
  isPiperVoiceInstalled,
  matchesVoiceLanguage,
  matchesVoiceModelFilter,
  resolvePiperCatalogModelId,
} from '../../utils/voiceFilters';

export interface VoiceTake {
  id: string;
  takeNumber: number;
  timestamp: string;
  voiceName: string;
  voiceId: string;
  text: string;
  audioUrl: string;
  blob: Blob;
  effectsApplied: boolean;
  speed: number;
  pitch: number;
  instruct?: string;
  seed?: number;
  precision?: 16 | 24 | 32;
  num_step?: number;
  renderTimeMs?: number;
  /** Actual rendering backend reported by the server (e.g. "omnivoice", "local-dsp"). */
  backend?: string;
  device?: string;
  transcriptSource?: string;
  warnings?: string[];
}

/** A profile may legitimately have no resolved language ("AUTO"); render that as a choice, not a code. */
const languageLabel = (language?: string | null): string =>
  !language || language.trim().toUpperCase() === 'AUTO' ? 'Auto-detect' : language;

const detectedLanguageOption = (code: string) => {
  return ALL_646_LANGUAGES.find((lang) => lang.code.toLowerCase() === code.toLowerCase());
};

/** Persisted acknowledgment for the Edge-TTS online Microsoft relay. */
const EDGE_TTS_CLOUD_ACK_KEY = 'voxforge_edge_tts_cloud_ack';

const safeGetStorage = (key: string): string | null => {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
};

const safeSetStorage = (key: string, value: string): void => {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (private browsing / restricted WebView).
  }
};

const safeRemoveStorage = (key: string): void => {
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors (private browsing / restricted WebView).
  }
};

const hasEdgeTtsCloudAcknowledgment = (): boolean =>
  safeGetStorage(EDGE_TTS_CLOUD_ACK_KEY) === 'true';

function formatFriendlyCloneError(raw: string): {
  summary: string;
  detail: string | null;
  suggestSetup: boolean;
} {
  const low = raw.toLowerCase();
  if (
    low.includes('winerror 448') ||
    low.includes('untrusted mount point')
  ) {
    return {
      summary:
        'Windows blocked reading a cached model symlink. Restart the updated app so VoxForge can load the weights without symlinks, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('no file named model.safetensors') ||
    low.includes('no file named pytorch_model.bin') ||
    low.includes('safetensorserror') ||
    low.includes('header too small') ||
    low.includes('eof while parsing')
  ) {
    return {
      summary:
        'Cached voice cloning weights appear incomplete or missing. Restart the sidecar to repair and re-download, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('timed out after') ||
    low.includes('operation timed out') ||
    low.includes('request timed out') ||
    low.includes('timed out waiting')
  ) {
    return {
      summary:
        'Voice cloning timed out before the neural sidecar returned audio. CPU cloning can take over 30 minutes — re-run Runtime Setup to enable CUDA, retry with a shorter clip, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('winerror 10053') ||
    low.includes('os error 10053') ||
    low.includes('connectionabortederror') ||
    low.includes('connection aborted') ||
    low.includes('connection reset') ||
    low.includes('broken pipe') ||
    low.includes('connection closed before message completed') ||
    low.includes('unexpected eof')
  ) {
    return {
      summary:
        'Connection to the neural sidecar dropped before cloning finished. The sidecar may still be busy or crashed — check its status/log, restart it from Runtime Setup, or enable instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  if (
    low.includes('allow_tone_match') ||
    low.includes('cloning-capable neural sidecar') ||
    low.includes('neural sidecar at')
  ) {
    return {
      summary:
        'Voice cloning engine is not ready yet. Wait for loading to finish, open Runtime Setup to start or repair it, or turn on instant Tone Match below.',
      detail: raw,
      suggestSetup: true,
    };
  }
  return { summary: raw, detail: null, suggestSetup: false };
}

interface VoiceLabProps {
  voices: Voice[];
  hardware?: HardwareInfo | null;
  onVoiceCreated?: (voice: Voice) => void;
  onVoiceDeleted?: (voiceId: string) => void | Promise<void>;
  onNavigateTab?: (tab: 'workflows' | 'canvas' | 'timeline' | 'voices' | 'catalog' | 'hardware' | 'qa') => void;
  initialText?: string;
  onInitialTextConsumed?: () => void;
  initialVoiceId?: string | null;
  onInitialVoiceApplied?: () => void;
}

export const VoiceLab: React.FC<VoiceLabProps> = ({
  voices,
  hardware,
  onVoiceCreated,
  onVoiceDeleted,
  onNavigateTab,
  initialText,
  onInitialTextConsumed,
  initialVoiceId,
  onInitialVoiceApplied,
}) => {
  const dispatch = useAppDispatch();
  const uiMode = useAppSelector((s) => s.ui.uiMode);
  const isSimpleMode = uiMode === 'simple';
  const favoriteVoiceIds = useAppSelector((s) => s.ui.favoriteVoiceIds);
  const [showEngineGuide, setShowEngineGuide] = useState<boolean>(false);
  const [showEdgeCloudModal, setShowEdgeCloudModal] = useState<boolean>(false);
  const [showVoiceRoster, setShowVoiceRoster] = useState<boolean>(false);
  const [showInspector, setShowInspector] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1280
  );
  const [inspectorTab, setInspectorTab] = useState<'controls' | 'takes'>('controls');
  const [showToolsMenu, setShowToolsMenu] = useState<boolean>(false);
  const toolsMenuRef = useRef<HTMLDivElement | null>(null);
  const [showEmotionTags, setShowEmotionTags] = useState<boolean>(false);
  const [voiceRosterFilter, setVoiceRosterFilter] = useState<VoiceRosterFilter>('all');
  const [voiceLangFilter, setVoiceLangFilter] = useState<string>(ALL_VOICE_LANGUAGES);
  const [voiceModelFilter, setVoiceModelFilter] = useState<string>(ALL_VOICE_MODELS);
  const [voiceSortBy, setVoiceSortBy] = useState<VoiceSortMode>('recommended');
  const [localVoices, setLocalVoices] = useState<Voice[]>(voices);
  useEffect(() => {
    setLocalVoices(voices);
  }, [voices]);

  const handleDeleteCustomVoice = async (voiceId: string) => {
    const previousVoices = localVoices;
    const previousSelected = selectedVoiceId;
    setLocalVoices((prev) => prev.filter((v) => v.id !== voiceId));
    if (selectedVoiceId === voiceId) {
      setSelectedVoiceId('en-US-AriaNeural');
    }
    setSynthError(null);
    try {
      await onVoiceDeleted?.(voiceId);
      dispatch(removeFavoriteVoice(voiceId));
    } catch (err: any) {
      // Roll back the optimistic removal and show the server failure instead
      // of leaving the catalog believing the profile is gone.
      setLocalVoices(previousVoices);
      if (selectedVoiceId === voiceId) {
        setSelectedVoiceId(previousSelected);
      }
      setSynthError(
        `Failed to delete voice profile: ${err?.message || 'server rejected the request'}`
      );
      setSynthNotice(null);
      console.warn('Voice profile delete failed:', err);
    }
  };
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>(initialVoiceId || 'en-US-AriaNeural');
  const [text, setText] = useState<string>(
    initialText ||
      '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.'
  );

  useEffect(() => {
    if (initialText) {
      setText(initialText);
      setSpokenPrompt(initialText);
      // Consume the one-shot hand-off so switching tabs or remounting the lab
      // does not re-inject stale dictated text over the user's edits.
      onInitialTextConsumed?.();
    }
  }, [initialText, onInitialTextConsumed]);

  const [speed, setSpeed] = useState<number>(1.0);
  const [pitch, setPitch] = useState<number>(0.0);
  const [instruct, setInstruct] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [synthElapsedSecs, setSynthElapsedSecs] = useState<number>(0);
  const [synthError, setSynthError] = useState<string | null>(null);
  const [synthNotice, setSynthNotice] = useState<string | null>(null);
  const synthAbortRef = useRef<AbortController | null>(null);
  const stsAbortRef = useRef<AbortController | null>(null);
  const cloneDetectionAbortRef = useRef<AbortController | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [sidecarStatus, setSidecarStatus] = useState<RuntimeEndpointStatus | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusResponse | null>(null);
  const [runtimeStatusError, setRuntimeStatusError] = useState<string | null>(null);
  const [runtimeActionBusy, setRuntimeActionBusy] = useState<string | null>(null);
  const [runtimeActionInfo, setRuntimeActionInfo] = useState<string | null>(null);
  const [sidecarLicensePrompt, setSidecarLicensePrompt] = useState<SidecarLicensePrompt | null>(null);

  const refreshRuntimeStatus = async () => {
    // Health is fast (lightweight sidecar probe) while host runtime inspection
    // can spend several seconds spawning Python. Update the sidecar banner as
    // soon as /health answers instead of blocking it behind /v1/system/runtimes.
    const healthTask = api
      .getHealth()
      .then((h) => {
        if (h.neural_sidecar) setSidecarStatus(h.neural_sidecar);
      })
      .catch((err) => {
        console.warn('[VoiceLab] health refresh failed:', err instanceof Error ? err.message : String(err));
      });
    const runtimeTask = api
      .getRuntimeStatus()
      .then((rt) => {
        setRuntimeStatus(rt);
        setRuntimeStatusError(null);
      })
      .catch((err) => {
        // Keep the previous state, but never hide the failure: surface it in
        // the clone panel and retry while we have never loaded runtime status.
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[VoiceLab] runtime status refresh failed:', message);
        setRuntimeStatusError(message);
      });
    await Promise.all([healthTask, runtimeTask]);
  };

  const runtimeNeural = runtimeStatus?.neural_sidecar ?? null;
  // Health answers with the live running/ready/backend/device fields; runtime
  // status carries the richer launch metadata (starting, pid, log_path). Merge
  // with health on top so a stale cached runtime status cannot mask a sidecar
  // that just came up or went down.
  const neuralSidecar: RuntimeEndpointStatus | null =
    runtimeNeural || sidecarStatus
      ? {
          ...(runtimeNeural ?? {}),
          ...(sidecarStatus ?? {}),
          running: Boolean(sidecarStatus?.running ?? runtimeNeural?.running),
          starting: runtimeNeural?.starting ?? sidecarStatus?.starting ?? false,
        }
      : null;
  const neuralRunning = Boolean(neuralSidecar?.running);
  const neuralReady = Boolean(
    neuralSidecar?.running && (neuralSidecar.ready ?? Boolean(neuralSidecar.backend))
  );
  const neuralStarting = Boolean(
    runtimeActionBusy?.startsWith('start-') ||
      neuralSidecar?.starting ||
      (neuralRunning && !neuralReady && !neuralSidecar?.error)
  );
  const neuralBackendLabel = neuralSidecar?.backend
    ? `${getEngineBackendDisplayName(neuralSidecar.backend)}${neuralSidecar.device ? ` · ${String(neuralSidecar.device).toUpperCase()}` : ''}`
    : '';
  const neuralDeviceDetail = (() => {
    const formatted = neuralSidecar?.device_name ? formatDeviceLabel(neuralSidecar.device_name) : '';
    if (!formatted) return '';
    if (formatted.toLowerCase() === String(neuralSidecar?.device || '').toLowerCase()) return '';
    return formatted;
  })();

  useEffect(() => {
    refreshRuntimeStatus();
    return () => {
      synthAbortRef.current?.abort();
      stsAbortRef.current?.abort();
      cloneDetectionAbortRef.current?.abort();
    };
  }, []);

  // If the initial runtime probe failed, retry periodically so a transient
  // error doesn't leave the sidecar offline forever in this page session.
  useEffect(() => {
    if (runtimeStatus) return;
    const id = window.setInterval(() => {
      refreshRuntimeStatus();
    }, 5000);
    return () => window.clearInterval(id);
  }, [runtimeStatus]);

  // Poll while the sidecar is loading weights or starting so the banner
  // transitions from "loading" to the actual backend/device (or error).
  useEffect(() => {
    const ns = runtimeStatus?.neural_sidecar;
    if (!ns) return;
    const waiting =
      Boolean(ns.starting) ||
      (Boolean(ns.running) && !Boolean(ns.ready)) ||
      Boolean(runtimeActionBusy?.startsWith('start-'));
    if (!waiting) return;
    const id = window.setInterval(() => {
      refreshRuntimeStatus();
    }, 2500);
    return () => window.clearInterval(id);
  }, [runtimeStatus, runtimeActionBusy]);

  useEffect(() => {
    if (!isGenerating) {
      setSynthElapsedSecs(0);
      return;
    }
    setSynthElapsedSecs(0);
    const id = window.setInterval(() => {
      setSynthElapsedSecs((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isGenerating]);

  const runStartSidecarQuick = async (
    backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro',
    port: number,
    acknowledgeLicense: boolean,
    restart = false
  ) => {
    setRuntimeActionBusy(`start-${backend}`);
    setRuntimeActionInfo(null);
    setSynthError(null);
    try {
      const res = await api.startSidecar(backend, port, { acknowledgeLicense, restart });
      setRuntimeActionInfo(res.message || `Requested ${backend} voice engine start`);
      await refreshRuntimeStatus();
    } catch (err: any) {
      setSynthError(err?.message || `Failed to start ${backend} voice engine`);
      await refreshRuntimeStatus();
    } finally {
      setRuntimeActionBusy(null);
    }
  };

  const handleStartSidecarQuick = (
    backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro',
    port: number
  ) => {
    if (backend === 'auto' || backend === 'omnivoice' || backend === 'indicf5') {
      const notice =
        backend === 'indicf5'
          ? {
              name: 'IndicF5 (unverified Aditya02/IndicF5 mirror)',
              license: 'Unverified community mirror; upstream AI4Bharat/IndicF5 is MIT and gated',
              licenseUrl: 'https://huggingface.co/Aditya02/IndicF5',
            }
          : {
              name:
                backend === 'auto'
                  ? 'Auto-selected neural sidecar'
                  : 'OmniVoice (k2-fsa/OmniVoice)',
              license:
                backend === 'auto'
                  ? 'Auto selection may load OmniVoice CC-BY-NC weights, F5-TTS CC-BY-NC-4.0 weights, KittenTTS 2, or the unverified IndicF5 mirror'
                  : 'CC-BY-NC (weights) / Apache-2.0 (code); non-commercial',
              licenseUrl: 'https://huggingface.co/k2-fsa/OmniVoice',
            };
      setSidecarLicensePrompt({ backend, port, ...notice });
      return;
    }
    void runStartSidecarQuick(backend, port, false);
  };

  const handleInstallRuntimeQuick = async (pkg: 'kokoro' | 'piper' | 'whisper') => {
    setRuntimeActionBusy(`install-${pkg}`);
    setRuntimeActionInfo(null);
    setSynthError(null);
    try {
      const res =
        pkg === 'piper'
          ? await api.installNativeRuntime('piper')
          : await api.installRuntimePackage(pkg);
      setRuntimeActionInfo(res.message);
      await refreshRuntimeStatus();
    } catch (err: any) {
      setSynthError(err?.message || `Failed to install ${pkg} runtime`);
    } finally {
      setRuntimeActionBusy(null);
    }
  };

  const handleInstallModelQuick = async (modelId: string) => {
    setRuntimeActionBusy(`model-${modelId}`);
    setRuntimeActionInfo(null);
    setSynthError(null);
    try {
      await api.installModel(modelId);
      setRuntimeActionInfo(`Downloaded '${modelId}' weights cleanly.`);
      await refreshRuntimeStatus();
    } catch (err: any) {
      setSynthError(err?.message || `Failed to download '${modelId}'`);
    } finally {
      setRuntimeActionBusy(null);
    }
  };
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const promptSelectionRef = useRef<{ start: number; end: number } | null>(null);

  // Studio Playground Mode: Text-to-Speech vs Voice Changer (Speech-to-Speech)
  const [studioPlaygroundMode, setStudioPlaygroundMode] = useState<'tts' | 'sts'>('tts');

  // VoxForge Karaoke Teleprompter state
  const [teleprompterProgress, setTeleprompterProgress] = useState<number>(0);
  const [teleprompterCurrentTime, setTeleprompterCurrentTime] = useState<number>(0);
  const [teleprompterDuration, setTeleprompterDuration] = useState<number>(0);
  const [spokenPrompt, setSpokenPrompt] = useState<string>(
    '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.'
  );
  /** Exactly what was typed, before any speech-oriented rewriting. */
  const [sourcePrompt, setSourcePrompt] = useState<string | null>(null);
  /** Named rewrites applied between the typed text and the spoken text. */
  const [spokenPromptAdjustments, setSpokenPromptAdjustments] = useState<string[]>([]);
  const [showPromptDiff, setShowPromptDiff] = useState<boolean>(false);

  // Speech-to-Speech Voice Conversion Studio State
  const [stsIsRecording, setStsIsRecording] = useState<boolean>(false);
  const [stsRecordingDuration, setStsRecordingDuration] = useState<number>(0);
  const [_stsAudioBlob, setStsAudioBlob] = useState<Blob | null>(null);
  const [stsAudioUrl, setStsAudioUrl] = useState<string | null>(null);
  const [stsInputBase64, setStsInputBase64] = useState<string>('');
  const [stsInputFileName, setStsInputFileName] = useState<string>('');
  const [stsIsConverting, setStsIsConverting] = useState<boolean>(false);
  const [stsIsPreparing, setStsIsPreparing] = useState<boolean>(false);
  const [stsError, setStsError] = useState<string | null>(null);
  const [stsPreserveTempo, setStsPreserveTempo] = useState<boolean>(true);
  const [stsSpeed, setStsSpeed] = useState<number>(1.0);
  const [stsConvertedUrl, setStsConvertedUrl] = useState<string | null>(null);
  const stsMediaRecorderRef = useRef<MediaRecorder | null>(null);
  const stsAudioRef = useRef<HTMLAudioElement | null>(null);
  const stsChunksRef = useRef<Blob[]>([]);
  const stsTimerRef = useRef<any>(null);
  const stsFileInputRef = useRef<HTMLInputElement | null>(null);
  const stsPrepareSeqRef = useRef<number>(0);
  const edgeCloudActionRef = useRef<'generate' | 'sts'>('generate');

  // Reference Audio Quality Assessment state
  const [cloneAssessment, setCloneAssessment] = useState<{
    duration_seconds: number;
    sample_rate: number;
    channels: number;
    peak_dbfs: number;
    rms_dbfs: number;
    snr_estimate_db: number;
    clipping_detected: boolean;
    is_silent: boolean;
    clarity_rating: 'excellent' | 'good' | 'fair' | 'noisy';
    recommendations: string[];
  } | null>(null);
  const [isAssessingQuality, setIsAssessingQuality] = useState<boolean>(false);
  const [showBatchModal, setShowBatchModal] = useState<boolean>(false);

  // Non-destructive reference auto-clean preview state
  const [cleanPreview, setCleanPreview] = useState<{
    audio_base64: string;
    sample_rate: number;
    original_metrics: {
      duration_seconds: number; sample_rate: number; channels: number;
      peak_dbfs: number; rms_dbfs: number; snr_estimate_db: number;
      clipping_detected: boolean; is_silent: boolean;
    };
    cleaned_metrics: {
      duration_seconds: number; sample_rate: number; channels: number;
      peak_dbfs: number; rms_dbfs: number; snr_estimate_db: number;
      clipping_detected: boolean; is_silent: boolean;
    };
    changes: string[];
    trimmed_seconds: number;
    gain_db: number;
    original_preserved: boolean;
  } | null>(null);
  const [cleanPreviewUrl, setCleanPreviewUrl] = useState<string | null>(null);
  const cleanPreviewUrlRef = useRef<string | null>(null);
  const cleanPreviewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [isCleanPreviewPlaying, setIsCleanPreviewPlaying] = useState<boolean>(false);
  const [isCleaningReference, setIsCleaningReference] = useState<boolean>(false);
  const [cleanAppliedResult, setCleanAppliedResult] = useState<typeof cleanPreview>(null);
  const [preCleanSnapshot, setPreCleanSnapshot] = useState<{
    audioBase64: string;
    cloneFileName: string;
    assessment: typeof cloneAssessment;
    audioQuality: AudioQualityAssessment | null;
  } | null>(null);

  // Voice Design Studio State
  const [showDesignModal, setShowDesignModal] = useState<boolean>(false);
  const [showPronunciationModal, setShowPronunciationModal] = useState<boolean>(false);
  const [showManuscriptModal, setShowManuscriptModal] = useState<boolean>(false);
  const [showTipsModal, setShowTipsModal] = useState<boolean>(false);
  const [designPrompt, setDesignPrompt] = useState<string>('');
  const [designName, setDesignName] = useState<string>('');
  const [designGender, setDesignGender] = useState<'male' | 'female' | 'neutral'>('neutral');
  const [designLanguage, setDesignLanguage] = useState<string>('en-US');
  const [designDirector, setDesignDirector] = useState<{
    energy: number;
    emotion: number;
    pace: number;
    intimacy: number;
    formality: number;
  }>({ energy: 0, emotion: 0, pace: 0, intimacy: 0, formality: 0 });
  const [isDesigning, setIsDesigning] = useState<boolean>(false);
  const [designStatus, setDesignStatus] = useState<string | null>(null);

  // Voice Blend Studio State
  const [showBlendModal, setShowBlendModal] = useState<boolean>(false);
  const [blendName, setBlendName] = useState<string>('');
  const [blendVoiceA, setBlendVoiceA] = useState<string>('');
  const [blendVoiceB, setBlendVoiceB] = useState<string>('');
  const [blendWeightB, setBlendWeightB] = useState<number>(0.5);
  const [blendDescription, setBlendDescription] = useState<string>('');
  const [isBlending, setIsBlending] = useState<boolean>(false);
  const [blendStatus, setBlendStatus] = useState<string | null>(null);
  const [blendResultMetrics, setBlendResultMetrics] = useState<{
    simA: number;
    simB: number;
  } | null>(null);

  // Persona Bundle Ref
  const personaFileInputRef = useRef<HTMLInputElement | null>(null);

  // Takes & Provenance Reel state
  const [takes, setTakes] = useState<VoiceTake[]>([]);
  const [activeTakeId, setActiveTakeId] = useState<string | null>(null);
  const takesReelRef = useRef<HTMLDivElement | null>(null);

  // Biometric Voice Identity Verification State
  const [lastSynthesizedBlob, setLastSynthesizedBlob] = useState<Blob | null>(null);
  const [isVerifyingVoice, setIsVerifyingVoice] = useState<boolean>(false);
  const [verificationResult, setVerificationResult] = useState<{
    similarity_score: number;
    embedding_similarity: number;
    is_match: boolean;
    confidence_rating: 'high' | 'medium' | 'low';
    reference_f0_hz: number;
    test_f0_hz: number;
    pitch_match_percent: number;
    timbre_match_percent: number;
    formant_match_percent: number;
    cadence_match_percent: number;
    overall_biometric_score: number;
    recommendations: string[];
  } | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);

  const handleVerifyVoice = async () => {
    if (!lastSynthesizedBlob && !audioUrl) return;
    setIsVerifyingVoice(true);
    setVerificationError(null);
    try {
      let b64 = '';
      if (lastSynthesizedBlob) {
        b64 = await AudioProcessor.blobToBase64(lastSynthesizedBlob);
      } else if (audioUrl) {
        const resp = await fetch(audioUrl);
        const b = await resp.blob();
        b64 = await AudioProcessor.blobToBase64(b);
      }
      if (!b64) {
        throw new Error('Unable to encode audio for biometric verification');
      }
      const res = await api.verifyVoice({
        test_audio_base64: b64,
        voice_profile_id: selectedVoiceId,
      });
      setVerificationResult(res);
    } catch (err: any) {
      console.warn('Voice verification note:', err);
      setVerificationError(
        err?.message || 'Biometric verification offline or reference profile missing'
      );
    } finally {
      setIsVerifyingVoice(false);
    }
  };
  const manualVoiceOverrideRef = useRef<boolean>(false);

  useEffect(() => {
    if (!initialVoiceId) return;
    if (localVoices.some((v) => v.id === initialVoiceId)) {
      manualVoiceOverrideRef.current = true;
      setSelectedVoiceId(initialVoiceId);
    }
    onInitialVoiceApplied?.();
  }, [initialVoiceId, localVoices, onInitialVoiceApplied]);

  useEffect(() => {
    if (showBlendModal) {
      const customOnes = localVoices.filter(isCustomVoice);
      if (customOnes.length > 0 && !blendVoiceA) {
        setBlendVoiceA(customOnes[0].id);
      }
      if (customOnes.length > 1 && (!blendVoiceB || blendVoiceB === customOnes[0].id)) {
        setBlendVoiceB(customOnes[1].id);
      } else if (customOnes.length > 0 && !blendVoiceB) {
        setBlendVoiceB(customOnes[0].id);
      }
      setBlendStatus(null);
      setBlendResultMetrics(null);
    }
  }, [showBlendModal, localVoices]);

  const savePromptSelection = (el: HTMLTextAreaElement) => {
    promptSelectionRef.current = {
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
    };
  };

  const handleInsertTag = (tag: string) => {
    const el = promptTextareaRef.current;
    const isFocused = el !== null && typeof document !== 'undefined' && document.activeElement === el;
    const selection = isFocused
      ? { start: el.selectionStart ?? text.length, end: el.selectionEnd ?? text.length }
      : promptSelectionRef.current;
    const { text: nextText, cursor } = insertTagAtSelection(text, tag, selection);
    promptSelectionRef.current = { start: cursor, end: cursor };
    setText(nextText);
    if (typeof window !== 'undefined' && el) {
      window.requestAnimationFrame(() => {
        const target = promptTextareaRef.current;
        if (!target) return;
        target.focus();
        target.setSelectionRange(cursor, cursor);
      });
    }
  };

  // Pro Studio Audio Mastering and Cadence Humanizer state
  const [studioMode, setStudioMode] = useState<boolean>(
    () => safeGetStorage('voxforge_studio_pro_mode') === 'true'
  );
  const [studioConfig, setStudioConfig] = useState<StudioMasteringConfig>(() => {
    return { ...DEFAULT_STUDIO_MASTERING, enabled: true };
  });
  const [activeStudioTab, setActiveStudioTab] = useState<'mastering' | 'slang' | 'presets'>('mastering');
  const [selectedSlangId, setSelectedSlangId] = useState<string>('en-us-casual');
  const [humanizeCadence, setHumanizeCadence] = useState<boolean>(true);

  // Custom Voice Preset Management State
  const [customPresets, setCustomPresets] = useState<CustomVoicePreset[]>(() => {
    return PresetService.loadCustomPresets();
  });
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [newPresetName, setNewPresetName] = useState<string>('');
  const [presetUploadStatus, setPresetUploadStatus] = useState<{
    text: string;
    error: boolean;
  } | null>(null);
  const presetStatusTimerRef = useRef<number | null>(null);
  const [isDraggingPreset, setIsDraggingPreset] = useState<boolean>(false);
  const presetFileInputRef = useRef<HTMLInputElement | null>(null);

  // Language auto-detection, manual selection, and Romanized dialect transliteration
  const [selectedLanguageCode, setSelectedLanguageCode] = useState<string>('AUTO');
  const [autoTransliterateOnSynth, setAutoTransliterateOnSynth] = useState<boolean>(true);
  const [transliterateToast, setTransliterateToast] = useState<string | null>(null);

  // Lightweight in-app toast used in place of blocking `window.alert`.
  const [labToast, setLabToast] = useState<{ text: string; isError: boolean } | null>(null);
  const flashToast = (text: string, isError = false) => {
    setLabToast({ text, isError });
    setTimeout(() => setLabToast(null), isError ? 5000 : 3200);
  };

  const detectedLang: DetectedLanguage = React.useMemo(() => {
    if (selectedLanguageCode !== 'AUTO') {
      const opt = ALL_646_LANGUAGES.find((l) => l.code === selectedLanguageCode);
      if (opt) {
        return {
          code: opt.code,
          name: opt.name,
          flag: opt.flag,
          isRomanizedDialect: !!opt.isRomanized,
          nativeTargetCode:
            opt.code === 'ml-Latn'
              ? 'ml-IN'
              : opt.code === 'hi-Latn'
              ? 'hi-IN'
              : opt.code === 'ta-Latn'
              ? 'ta-IN'
              : undefined,
          suggestedVoiceId: opt.code.startsWith('ml')
            ? 'ml-IN-SobhanaNeural'
            : opt.code.startsWith('hi')
            ? 'hi-IN-SwaraNeural'
            : opt.code.startsWith('ta')
            ? 'ta-IN-PallaviNeural'
            : opt.code.startsWith('te')
            ? 'te-IN-ShrutiNeural'
            : opt.code.startsWith('kn')
            ? 'kn-IN-SapnaNeural'
            : 'en-US-AriaNeural',
          confidence: 1.0,
        };
      }
    }
    return detectLanguage(text);
  }, [text, selectedLanguageCode]);

  const handleTransliteratePrompt = () => {
    const targetLang = detectedLang.code;
    const transliterated = transliterateToNativeScript(text, targetLang);
    if (transliterated !== text) {
      setText(transliterated);
      setTransliterateToast(`Transliterated ${detectedLang.name} to native script!`);
      setTimeout(() => setTransliterateToast(null), 3500);
    } else {
      setTransliterateToast('Already in native script or no matched words.');
      setTimeout(() => setTransliterateToast(null), 2500);
    }
  };

  const handleSwitchToSuggestedVoice = () => {
    if (detectedLang.suggestedVoiceId) {
      const voice = localVoices.find((v) => v.id === detectedLang.suggestedVoiceId);
      if (voice) {
        setSelectedVoiceId(voice.id);
        setTransliterateToast(`Switched voice to ${voice.name}!`);
        setTimeout(() => setTransliterateToast(null), 3000);
      }
    }
  };

  const handleSelectVoice = (voice: Voice) => {
    manualVoiceOverrideRef.current = true;
    setSelectedVoiceId(voice.id);
    setShowVoiceRoster(false);
    if (isBuiltInSamplePrompt(text)) {
      const voiceLang = voice.language || 'en-US';
      setText(getSamplePromptForLanguage(voiceLang));
      setSelectedLanguageCode('AUTO');
    }
  };

  const handleLoadVoiceSample = () => {
    const targetLang =
      selectedLanguageCode !== 'AUTO'
        ? selectedLanguageCode
        : selectedVoice?.language || 'en-US';
    setText(getSamplePromptForLanguage(targetLang));
  };

  const handleSelectLanguageCode = (code: string) => {
    setSelectedLanguageCode(code);
    if (isBuiltInSamplePrompt(text) && code !== 'AUTO') {
      setText(getSamplePromptForLanguage(code));
    }
  };

  // Smart Voice Auto-Match: automatically switch active voice to match input language family
  const [autoMatchVoice, setAutoMatchVoice] = useState<boolean>(true);

  useEffect(() => {
    // If the user explicitly clicked/selected a specific voice, respect their explicit choice!
    if (manualVoiceOverrideRef.current) return;

    if (autoMatchVoice && detectedLang.suggestedVoiceId && text.trim().length >= 4) {
      const currentVoice = localVoices.find((v) => v.id === selectedVoiceId);
      if (currentVoice && isCustomVoice(currentVoice)) return;
      const targetPrefix = detectedLang.code.split('-')[0];
      const currentPrefix = currentVoice?.language ? currentVoice.language.split('-')[0] : 'en';

      if (currentPrefix !== targetPrefix) {
        const match = localVoices.find((v) => v.id === detectedLang.suggestedVoiceId);
        if (match) {
          setSelectedVoiceId(match.id);
        }
      }
    }
  }, [detectedLang.suggestedVoiceId, detectedLang.code, autoMatchVoice, text, localVoices]);

  const toggleStudioMode = () => {
    const next = !studioMode;
    setStudioMode(next);
    safeSetStorage('voxforge_studio_pro_mode', String(next));
  };

  const applyMasteringPreset = (presetName: string) => {
    switch (presetName) {
      case 'podcast':
        setStudioConfig((prev) => ({
          ...prev,
          enabled: true,
          tubeDrive: 35,
          lowWarmthGainDb: 3.5,
          midPresenceGainDb: 1.8,
          highAirGainDb: 2.2,
          deEsserStrength: 40,
          roomReverb: 'podcast',
          reverbMix: 12,
          compressorRatio: 3,
          makeupGainDb: 2.5,
        }));
        break;
      case 'radio':
        setStudioConfig((prev) => ({
          ...prev,
          enabled: true,
          tubeDrive: 60,
          lowWarmthGainDb: 5.0,
          midPresenceGainDb: 2.5,
          highAirGainDb: 1.5,
          deEsserStrength: 45,
          roomReverb: 'broadcast',
          reverbMix: 18,
          compressorRatio: 5,
          makeupGainDb: 3.5,
        }));
        break;
      case 'audiophile':
        setStudioConfig((prev) => ({
          ...prev,
          enabled: true,
          tubeDrive: 15,
          lowWarmthGainDb: 0.5,
          midPresenceGainDb: 2.8,
          highAirGainDb: 4.5,
          deEsserStrength: 50,
          roomReverb: 'booth',
          reverbMix: 8,
          compressorRatio: 2,
          makeupGainDb: 1.0,
        }));
        break;
      case 'intimate':
        setStudioConfig((prev) => ({
          ...prev,
          enabled: true,
          tubeDrive: 35,
          lowWarmthGainDb: 3.5,
          midPresenceGainDb: -1.5,
          highAirGainDb: -3.0,
          deEsserStrength: 55,
          roomReverb: 'booth',
          reverbMix: 8,
          compressorRatio: 2.5,
          makeupGainDb: 1.5,
        }));
        break;
      case 'flat':
        setStudioConfig({
          ...DEFAULT_STUDIO_MASTERING,
          enabled: true,
        });
        break;
    }
  };

  const handleApplySlangPreset = (preset: SlangPreset) => {
    setSelectedSlangId(preset.id);
    setText(preset.sampleText);
    setSpeed(preset.speed);
    setPitch(preset.pitch);
    setHumanizeCadence(true);
    const matchedVoice = localVoices.find(
      (v) => v.id === preset.recommendedVoice || v.name.toLowerCase().includes(preset.langCode.toLowerCase())
    );
    if (matchedVoice) {
      setSelectedVoiceId(matchedVoice.id);
    }
  };

  const showPresetUploadStatus = (status: { text: string; error: boolean }) => {
    setPresetUploadStatus(status);
    if (presetStatusTimerRef.current !== null) {
      window.clearTimeout(presetStatusTimerRef.current);
    }
    presetStatusTimerRef.current = window.setTimeout(() => {
      setPresetUploadStatus(null);
      presetStatusTimerRef.current = null;
    }, status.error ? 8000 : 5000);
  };

  const handleApplyCustomPreset = (preset: CustomVoicePreset) => {
    setActivePresetId(preset.id);
    if (preset.voiceId) {
      const match = localVoices.find((v) => v.id === preset.voiceId);
      if (match) {
        setSelectedVoiceId(match.id);
      }
    }
    if (typeof preset.speed === 'number') setSpeed(preset.speed);
    if (typeof preset.pitch === 'number') setPitch(preset.pitch);
    if (preset.sampleText) setText(preset.sampleText);
    if (typeof preset.humanizeCadence === 'boolean') setHumanizeCadence(preset.humanizeCadence);
    if (preset.studioConfig) {
      setStudioConfig({
        ...DEFAULT_STUDIO_MASTERING,
        ...preset.studioConfig,
        enabled: true,
      });
      if (!studioMode) {
        setStudioMode(true);
        safeSetStorage('voxforge_studio_pro_mode', 'true');
      }
    }
    showPresetUploadStatus({
      text: `Preset "${preset.name}" loaded and active!`,
      error: false,
    });
  };

  const handleSaveCurrentPreset = () => {
    const name = newPresetName.trim() || `Custom Voice ${new Date().toLocaleDateString()}`;
    const selectedVoiceObj =
      localVoices.find((v) => v.id === selectedVoiceId) || localVoices[0];
    const newPreset: CustomVoicePreset = {
      id: `preset-${Date.now()}`,
      name,
      description: `Custom preset created with ${selectedVoiceObj?.name || selectedVoiceId}`,
      author: 'User',
      version: '1.0',
      createdAt: new Date().toISOString(),
      voiceId: selectedVoiceId,
      voiceName: selectedVoiceObj?.name,
      language: selectedVoiceObj?.language,
      engineId: selectedVoiceObj?.engine_id,
      speed,
      pitch,
      sampleText: text,
      humanizeCadence,
      studioConfig: { ...studioConfig, enabled: true },
      tags: ['user-created', 'custom'],
    };

    const updated = PresetService.saveCustomPreset(newPreset);
    setCustomPresets(updated);
    setActivePresetId(newPreset.id);
    setNewPresetName('');
    showPresetUploadStatus({
      text: `Preset "${name}" saved to library!`,
      error: false,
    });
  };

  const handleDeletePreset = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const updated = PresetService.deleteCustomPreset(id);
    setCustomPresets(updated);
    if (activePresetId === id) setActivePresetId(null);
  };

  const handleExportPreset = (preset: CustomVoicePreset, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    PresetService.exportPresetFile(preset);
  };

  const handleFileUpload = async (file: File) => {
    try {
      showPresetUploadStatus({ text: 'Parsing preset file...', error: false });
      const parsedPreset = await PresetService.parsePresetFile(file);
      const updated = PresetService.saveCustomPreset(parsedPreset);
      setCustomPresets(updated);
      handleApplyCustomPreset(parsedPreset);
      showPresetUploadStatus({
        text: `Preset "${parsedPreset.name}" successfully uploaded and activated!`,
        error: false,
      });
    } catch (err: any) {
      console.error('Preset upload error:', err);
      showPresetUploadStatus({
        text: `Upload failed: ${err?.message || 'Invalid format'}`,
        error: true,
      });
    }
  };

  const handlePresetFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileUpload(file);
      e.target.value = '';
    }
  };

  const handlePresetDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingPreset(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFileUpload(file);
    }
  };

  // Router Multi-Platform config state
  const [routerProvider, setRouterProvider] = useState<'openrouter' | 'openai' | 'groq' | 'together' | 'custom'>(
    () => (safeGetStorage('voxforge_router_provider') as 'openrouter' | 'openai' | 'groq' | 'together' | 'custom') || 'openrouter'
  );
  const [apiKeyInput, setApiKeyInput] = useState<string>(
    () => safeGetStorage('voxforge_api_key') || ''
  );
  const [routerModelInput, setRouterModelInput] = useState<string>(
    () => safeGetStorage('voxforge_router_model') || 'openai/tts-1'
  );
  const [routerCustomUrl, setRouterCustomUrl] = useState<string>(
    () => safeGetStorage('voxforge_router_url') || ''
  );
  const [keySaved, setKeySaved] = useState<boolean>(false);

  // Voice cloning studio state
  const [showCloneModal, setShowCloneModal] = useState<boolean>(false);
  const [cloneMode, setCloneMode] = useState<'record' | 'upload' | 'url'>('record');
  const [cloneCaptureStyle, setCloneCaptureStyle] = useState<'guided' | 'freeform'>('guided');
  const [calibrationScriptIdx, setCalibrationScriptIdx] = useState<number>(0);
  const [calibrationTranscriptSynced, setCalibrationTranscriptSynced] = useState<boolean>(false);
  const [showCloneTranscriptEditor, setShowCloneTranscriptEditor] = useState<boolean>(false);
  const [showCloneAdvanced, setShowCloneAdvanced] = useState<boolean>(false);
  const cloneAdvancedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!showCloneAdvanced) return;
    const id = window.requestAnimationFrame(() => {
      cloneAdvancedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [showCloneAdvanced]);
  const [cloneSourceUrl, setCloneSourceUrl] = useState<string>('');
  const [isFetchingUrl, setIsFetchingUrl] = useState<boolean>(false);
  const [cloneName, setCloneName] = useState<string>('');
  const [cloneTranscript, setCloneTranscript] = useState<string>('');
  const [cloneGender, setCloneGender] = useState<'male' | 'female' | 'neutral'>('neutral');
  const [cloneLanguage, setCloneLanguage] = useState<string>('AUTO');
  const [cloneAllowToneMatch, setCloneAllowToneMatch] = useState<boolean>(false);
  const [allowToneMatch, setAllowToneMatch] = useState<boolean>(false);
  const [cloneAudioBase64, setCloneAudioBase64] = useState<string>('');
  const [cloneFileName, setCloneFileName] = useState<string>('');
  const [isCloning, setIsCloning] = useState<boolean>(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [isServerTranscribing, setIsServerTranscribing] = useState<boolean>(false);
  const [isDetectingCloneLanguage, setIsDetectingCloneLanguage] = useState<boolean>(false);
  const [detectedCloneLanguage, setDetectedCloneLanguage] = useState<{ code: string; probability?: number } | null>(null);
  const [cloneDetectNotice, setCloneDetectNotice] = useState<string | null>(null);
  const [cloneOpElapsedSecs, setCloneOpElapsedSecs] = useState<number>(0);
  const cloneModalRef = useRef<HTMLDivElement | null>(null);
  const [audioQuality, setAudioQuality] = useState<AudioQualityAssessment | null>(null);
  const [isAutoTranscribing, setIsAutoTranscribing] = useState<boolean>(false);
  const cloneLanguageRef = useRef<string>(cloneLanguage);
  cloneLanguageRef.current = cloneLanguage;
  const cloneTranscriptRef = useRef<string>(cloneTranscript);
  cloneTranscriptRef.current = cloneTranscript;
  const calibrationTranscriptSyncedRef = useRef<boolean>(calibrationTranscriptSynced);
  calibrationTranscriptSyncedRef.current = calibrationTranscriptSynced;
  const neuralReadyRef = useRef<boolean>(neuralReady);
  neuralReadyRef.current = neuralReady;
  const autoDetectedLanguageRef = useRef<string | null>(null);
  const autoDetectionAttemptRef = useRef<string | null>(null);
  const cloneDetectionSeqRef = useRef<number>(0);
  const cloneOpActive = isCloning || isServerTranscribing || isDetectingCloneLanguage;
  useEffect(() => {
    if (!cloneOpActive) {
      setCloneOpElapsedSecs(0);
      return;
    }
    setCloneOpElapsedSecs(0);
    const id = window.setInterval(() => {
      setCloneOpElapsedSecs((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [cloneOpActive]);
  // Studio parameters: Refinement Steps (Sampling Steps) and Export Precision
  const [refinementSteps, setRefinementSteps] = useState<number>(24); // 8–64 steps; 24 = balanced CPU-friendly default (matches pre-v0.11 UI)
  const [audioPrecision, setAudioPrecision] = useState<16 | 24 | 32>(16); // 16-bit, 24-bit, 32-bit float
  // Neural sidecar synthesis options (forwarded to /v1/audio/speech -> sidecar)
  const [preprocessPrompt, setPreprocessPrompt] = useState<boolean>(true);
  const [splitSentences, setSplitSentences] = useState<boolean>(true);
  const [sentencePauseMs, setSentencePauseMs] = useState<number>(180);
  const [isolateVocals, setIsolateVocals] = useState<boolean>(false);
  const [neuralMastering, setNeuralMastering] = useState<boolean>(true);
  const [masteringProfile, setMasteringProfile] = useState<'broadcast' | 'intimate'>('broadcast');
  // Deterministic seed management
  const [pinnedSeed, setPinnedSeed] = useState<number | null>(null);
  const [activeSeed, setActiveSeed] = useState<number>(() => Math.floor(Math.random() * 899999) + 100000);
  // Audio diagnostic signal report
  const [signalReport, setSignalReport] = useState<any | null>(null);
  const [signalError, setSignalError] = useState<string | null>(null);
  const [isScanningSignal, setIsScanningSignal] = useState<boolean>(false);
  const [activeSignalTakeId, setActiveSignalTakeId] = useState<string | null>(null);
  // Adaptive slow render heuristic suggestion
  const [slowRenderNotice, setSlowRenderNotice] = useState<{
    durationSec: number;
    renderTimeSec: number;
    currentSteps: number;
  } | null>(null);

  const handleCheckAudio = async (blob: Blob, takeId?: string) => {
    setIsScanningSignal(true);
    setSignalError(null);
    setActiveSignalTakeId(takeId || 'active');
    try {
      const reader = new FileReader();
      const base64Promise = new Promise<string>((resolve, reject) => {
        reader.onload = () => {
          const res = reader.result;
          if (typeof res !== 'string' || !res.includes(',') || !res.split(',')[1]) {
            reject(new Error('Audio take could not be encoded for diagnostics.'));
            return;
          }
          resolve(res.split(',')[1]);
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read audio take.'));
        reader.onabort = () => reject(new Error('Audio read was cancelled.'));
      });
      reader.readAsDataURL(blob);
      const b64 = await base64Promise;
      const report = await api.checkAudioSignal(b64);
      setSignalReport(report);
    } catch (err: any) {
      console.error('Audio signal check failed:', err);
      setSignalReport(null);
      setSignalError(err?.message || 'Audio diagnostics failed. Try generating the take again.');
    } finally {
      setIsScanningSignal(false);
    }
  };

  const [additionalSamples, setAdditionalSamples] = useState<{ id: string; name: string; base64: string }[]>([]);
  const additionalSampleInputRef = useRef<HTMLInputElement | null>(null);
  // Refine voice state
  const [isRefining, setIsRefining] = useState<boolean>(false);
  const [refineStatus, setRefineStatus] = useState<string | null>(null);
  const refineFileInputRef = useRef<HTMLInputElement | null>(null);

  // Microphone recording & preview state
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const [recordedAudioUrl, setRecordedAudioUrl] = useState<string | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicDeviceId, setSelectedMicDeviceId] = useState<string>('');
  const [micLevel, setMicLevel] = useState<number>(0);
  const [micSilentWarning, setMicSilentWarning] = useState<boolean>(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const speechRecognitionRef = useRef<any>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<any>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micPeakSeenRef = useRef<boolean>(false);
  const recordingSecondsRef = useRef<number>(0);

  const cleanupMicMonitoring = () => {
    if (micRafRef.current !== null) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (micAudioCtxRef.current) {
      micAudioCtxRef.current.close().catch((e) => console.warn('Failed to close mic audio context', e));
      micAudioCtxRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    setMicLevel(0);
  };

  const refreshMicDevices = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      setMicDevices(inputs);
    } catch {
      // Non-fatal if device enumeration denied
    }
  };

  useEffect(() => {
    if (showCloneModal) {
      refreshMicDevices();
    }
  }, [showCloneModal]);

  const runCloneTranscription = async (audioBase64: string, auto: boolean) => {
    if (!audioBase64) return;
    cloneDetectionAbortRef.current?.abort();
    const controller = new AbortController();
    cloneDetectionAbortRef.current = controller;
    const seq = cloneDetectionSeqRef.current + 1;
    cloneDetectionSeqRef.current = seq;
    const requested = cloneLanguageRef.current;
    const explicitLanguage = requested && requested !== 'AUTO' ? requested : undefined;
    setCloneDetectNotice(null);
    if (auto) {
      setIsDetectingCloneLanguage(true);
    } else {
      setIsServerTranscribing(true);
      setCloneError(null);
    }
    try {
      const res = await api.transcribeAudio(audioBase64, 'whisper-base', explicitLanguage, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || cloneDetectionSeqRef.current !== seq) return;
      if (res?.source === 'local-mock-fallback') {
        if (auto) {
          console.warn('[VoiceLab] Auto language detection skipped: neural Whisper sidecar is offline.');
          setCloneDetectNotice(
            'Language auto-detect needs the neural Whisper sidecar. Choose the language manually or start the sidecar.'
          );
        } else {
          setCloneError(
            'Neural Whisper sidecar is offline — automatic speech-to-text requires the Neural Sidecar (scripts/start-sidecar.bat). Start the sidecar or type your reference transcript manually.'
          );
        }
        return;
      }
      const detectedCode = normalizeDetectedLanguageCode(res?.language);
      if (detectedCode && detectedCode !== 'AUTO') {
        const option = detectedLanguageOption(detectedCode);
        const resolvedCode = option?.code || detectedCode;
        setDetectedCloneLanguage({
          code: resolvedCode,
          probability:
            typeof res?.language_probability === 'number' && Number.isFinite(res.language_probability)
              ? res.language_probability
              : undefined,
        });
        if (cloneLanguageRef.current === 'AUTO' && option) {
          autoDetectedLanguageRef.current = resolvedCode;
          cloneLanguageRef.current = resolvedCode;
          setCloneLanguage(resolvedCode);
          setCalibrationScriptIdx(0);
        }
      } else if (auto) {
        setCloneDetectNotice(
          'Could not detect a language from this clip. Choose the language manually or type a reference transcript.'
        );
      }
      const nextText = res?.text?.trim() || '';
      if (nextText) {
        const shouldFill =
          !cloneTranscriptRef.current.trim() ||
          calibrationTranscriptSyncedRef.current ||
          isBuiltInCalibrationScript(cloneTranscriptRef.current);
        if (shouldFill) {
          calibrationTranscriptSyncedRef.current = false;
          cloneTranscriptRef.current = nextText;
          setCalibrationTranscriptSynced(false);
          setCloneTranscript(nextText);
        }
      } else if (!auto && detectedCode) {
        setCloneError(
          `Language detected from the clip, but no reference transcript could be validated${
            res?.warning ? ` (${res.warning})` : ''
          }. Type the transcript manually.`
        );
      } else if (!auto) {
        setCloneError(
          res?.warning
            ? `No speech transcript detected (${res.warning}). Type the transcript manually.`
            : 'No speech detected in the uploaded reference clip.'
        );
      }
      if (!nextText) {
        const rejectDetail = res?.warning ? ` (${res.warning})` : '';
        if (auto) {
          setCloneDetectNotice(
            detectedCode && detectedCode !== 'AUTO'
              ? `Language detected as ${detectedCode}, but the automatic transcript was rejected${rejectDetail}. Type the reference transcript manually or retry.`
              : `No valid reference transcript was produced${rejectDetail}. Choose the language manually and type the reference transcript.`
          );
        }
      }
    } catch (err: any) {
      if (isAbortError(err) || controller.signal.aborted || cloneDetectionSeqRef.current !== seq) return;
      if (auto) {
        console.warn('[VoiceLab] Auto language detection failed:', err?.message || err);
        setCloneDetectNotice(
          `Language auto-detect failed (${err?.message || 'request failed'}). Choose the language manually.`
        );
      } else {
        setCloneError(err?.message || 'Automatic transcription failed.');
      }
    } finally {
      if (cloneDetectionAbortRef.current === controller) {
        cloneDetectionAbortRef.current = null;
      }
      if (cloneDetectionSeqRef.current === seq) {
        if (auto) {
          setIsDetectingCloneLanguage(false);
        } else {
          setIsServerTranscribing(false);
        }
      }
    }
  };

  const armCloneReferenceDetection = () => {
    cloneDetectionAbortRef.current?.abort();
    cloneDetectionAbortRef.current = null;
    cloneDetectionSeqRef.current += 1;
    const previousAuto = autoDetectedLanguageRef.current;
    if (previousAuto && cloneLanguageRef.current === previousAuto) {
      cloneLanguageRef.current = 'AUTO';
      setCloneLanguage('AUTO');
    }
    autoDetectedLanguageRef.current = null;
    autoDetectionAttemptRef.current = null;
    setDetectedCloneLanguage(null);
    setCloneDetectNotice(null);
    setIsDetectingCloneLanguage(false);
    setIsServerTranscribing(false);
  };

  // Auto-detect the clip language as soon as a reference is ready while the
  // user left the selector on AUTO and the Whisper sidecar is online. The
  // server repeats this during cloning for direct API/MCP/CLI callers.
  useEffect(() => {
    if (!showCloneModal || !cloneAudioBase64) return;
    if (cloneLanguage !== 'AUTO' || cloneLanguageRef.current !== 'AUTO') return;
    if (!neuralReady) {
      if (!isDetectingCloneLanguage && !detectedCloneLanguage) {
        setCloneDetectNotice(
          'Language auto-detect needs the neural Whisper sidecar. Choose a language manually or start the sidecar.'
        );
      }
      return;
    }
    if (autoDetectionAttemptRef.current === cloneAudioBase64) return;
    if (isDetectingCloneLanguage || isServerTranscribing || detectedCloneLanguage) return;
    autoDetectionAttemptRef.current = cloneAudioBase64;
    void runCloneTranscription(cloneAudioBase64, true);
  }, [
    showCloneModal,
    cloneAudioBase64,
    neuralReady,
    cloneLanguage,
    isDetectingCloneLanguage,
    isServerTranscribing,
    detectedCloneLanguage,
  ]);

  const calibrationScriptsForLang = getCalibrationScripts(cloneLanguage);
  const activeCalibrationScript = getCalibrationScript(cloneLanguage, calibrationScriptIdx);

  // Keep Reference Transcript synchronized with the active guided reading script
  // whenever the user hasn't typed custom prose and switches away from guided mic cleanly.
  useEffect(() => {
    if (!showCloneModal) return;
    if (cloneMode === 'record' && cloneCaptureStyle === 'guided') {
      if (
        !cloneTranscript.trim() ||
        calibrationTranscriptSynced ||
        isBuiltInCalibrationScript(cloneTranscript)
      ) {
        if (cloneTranscript !== activeCalibrationScript.text || !calibrationTranscriptSynced) {
          setCloneTranscript(activeCalibrationScript.text);
          setCalibrationTranscriptSynced(true);
        }
      }
    } else if (calibrationTranscriptSynced || isBuiltInCalibrationScript(cloneTranscript)) {
      setCloneTranscript('');
      setCalibrationTranscriptSynced(false);
    }
  }, [
    showCloneModal,
    cloneMode,
    cloneCaptureStyle,
    cloneLanguage,
    calibrationScriptIdx,
    activeCalibrationScript.text,
    calibrationTranscriptSynced,
  ]);

  useEffect(() => {
    if (previewAudioRef.current && recordedAudioUrl) {
      previewAudioRef.current.load();
    }
    setIsPreviewPlaying(false);
  }, [recordedAudioUrl]);

  // The recorder owns recordedAudioUrl and stsAudioUrl exclusively, so each revokes
  // straight from its own effect.
  useEffect(() => () => { if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl); }, [recordedAudioUrl]);
  useEffect(() => () => { if (stsAudioUrl) URL.revokeObjectURL(stsAudioUrl); }, [stsAudioUrl]);

  // The synthesized / STS URLs are aliased by the takes reel, so the reel owns them
  // and they are only swept on unmount (or when a take is dropped), never when the
  // player switches source. Refs hold the latest values for the empty-deps teardown.
  const teardownRef = useRef({ audioUrl, stsConvertedUrl, takes });
  teardownRef.current = { audioUrl, stsConvertedUrl, takes };

  // Unmount-only teardown for object URLs, timers, recorders and recognition.
  // Previously this effect had the URL values as deps, so any change revoked every
  // live URL (a new synthesis killed the recorded reference preview) and killed the
  // progress timer mid-render.
  useEffect(() => {
    return () => {
      const { audioUrl: a, stsConvertedUrl: s, takes: t } = teardownRef.current;
      const revoked = new Set<string>();
      const revokeOnce = (url: string | null) => {
        if (url && !revoked.has(url)) {
          revoked.add(url);
          URL.revokeObjectURL(url);
        }
      };
      revokeOnce(a);
      revokeOnce(s);
      t.forEach((take) => revokeOnce(take.audioUrl));
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      stsPrepareSeqRef.current += 1;
      if (stsTimerRef.current) {
        clearInterval(stsTimerRef.current);
      }
      if (stsMediaRecorderRef.current && stsMediaRecorderRef.current.state !== 'inactive') {
        try {
          stsMediaRecorderRef.current.stream.getTracks().forEach((t) => t.stop());
          stsMediaRecorderRef.current.stop();
        } catch (e) {
          console.warn('Failed to stop STS recorder during teardown', e);
        }
      }
      if (speechRecognitionRef.current) {
        try {
          speechRecognitionRef.current.stop();
        } catch (e) {
          console.warn('Failed to stop speech recognition during teardown', e);
        }
      }
      cleanupMicMonitoring();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const voiceLanguageOptions = React.useMemo(
    () => deriveVoiceLanguageOptions(localVoices),
    [localVoices]
  );
  const installedVoiceModels = React.useMemo(
    () => deriveInstalledVoiceModels(localVoices, runtimeStatus),
    [localVoices, runtimeStatus]
  );
  const effectiveVoiceLangFilter = React.useMemo(() => {
    if (voiceLangFilter.trim().toLowerCase() === ALL_VOICE_LANGUAGES) {
      return ALL_VOICE_LANGUAGES;
    }
    return voiceLanguageOptions.some(
      (option) => option.code.toLowerCase() === voiceLangFilter.toLowerCase()
    )
      ? voiceLangFilter
      : ALL_VOICE_LANGUAGES;
  }, [voiceLangFilter, voiceLanguageOptions]);
  const effectiveVoiceModelFilter = React.useMemo(() => {
    if (voiceModelFilter === ALL_VOICE_MODELS) return ALL_VOICE_MODELS;
    return installedVoiceModels.some((option) => option.value === voiceModelFilter)
      ? voiceModelFilter
      : ALL_VOICE_MODELS;
  }, [voiceModelFilter, installedVoiceModels]);
  React.useEffect(() => {
    if (effectiveVoiceLangFilter !== voiceLangFilter) {
      setVoiceLangFilter(effectiveVoiceLangFilter);
    }
  }, [effectiveVoiceLangFilter, voiceLangFilter]);
  React.useEffect(() => {
    if (effectiveVoiceModelFilter !== voiceModelFilter) {
      setVoiceModelFilter(effectiveVoiceModelFilter);
    }
  }, [effectiveVoiceModelFilter, voiceModelFilter]);

  const estimateVoiceFidelity = (v: Voice): number => {
    const idLow = v.id.toLowerCase();
    const isLowRes = idLow.includes('x_low') || idLow.endsWith('-low');
    if (v.engine_id === 'qwen3-tts' || v.tags?.includes('cloned')) {
      const sim = typeof v.similarity_score === 'number' ? Math.round(v.similarity_score * 20) : 12;
      return 85 + sim;
    }
    if (v.engine_id === 'kokoro') return 84;
    if (v.engine_id === 'edge-tts') return 82;
    if (v.engine_id === 'piper-tts') return isLowRes ? 42 : 74;
    return 65;
  };

  // Clean neural voices list: eliminate mock sine voices, apply category/language filters & sort cleanly
  const filteredVoices = localVoices
    .filter((v) => v.engine_id !== 'mock-tts')
    .filter((v) => {
      if (voiceRosterFilter === 'favorites') return favoriteVoiceIds.includes(v.id);
      if (voiceRosterFilter === 'cloned') return isCustomVoice(v);
      if (voiceRosterFilter === 'neural') return !isCustomVoice(v);
      if (voiceRosterFilter === 'offline') {
        return v.engine_id === 'piper-tts' || v.engine_id === 'kokoro' || v.engine_id === 'qwen3-tts';
      }
      return true;
    })
    .filter((v) => matchesVoiceLanguage(v, effectiveVoiceLangFilter))
    .filter((v) => matchesVoiceModelFilter(v, effectiveVoiceModelFilter))
    .filter((v) => {
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const compactQuery = compact(q);
      return [
        v.name,
        v.id,
        v.language,
        v.engine_id,
        v.description || '',
        ...(v.tags || []),
      ].some((field) => {
        const value = (field || '').toLowerCase();
        return value.includes(q) || (compactQuery.length > 0 && compact(value).includes(compactQuery));
      });
    })
    .sort((a, b) => {
      if (voiceSortBy === 'az') return a.name.localeCompare(b.name);
      if (voiceSortBy === 'za') return b.name.localeCompare(a.name);
      if (voiceSortBy === 'language') {
        return (a.language || '').localeCompare(b.language || '') || a.name.localeCompare(b.name);
      }
      if (voiceSortBy === 'fidelity') {
        return estimateVoiceFidelity(b) - estimateVoiceFidelity(a) || a.name.localeCompare(b.name);
      }
      const getPriority = (v: Voice) => {
        if (favoriteVoiceIds.includes(v.id)) return -1;
        if (v.tags?.includes('cloned')) return 0;
        if (v.engine_id === 'edge-tts') return 1;
        if (v.engine_id === 'kokoro') return 2;
        if (v.engine_id === 'piper-tts') {
          const lowRes = v.id.toLowerCase().includes('x_low') || v.id.toLowerCase().endsWith('-low');
          return lowRes ? 5 : 3;
        }
        return 4;
      };
      return getPriority(a) - getPriority(b) || a.name.localeCompare(b.name);
    });

  const favoriteVoiceCount = React.useMemo(
    () =>
      localVoices.filter(
        (v) => v.engine_id !== 'mock-tts' && favoriteVoiceIds.includes(v.id)
      ).length,
    [localVoices, favoriteVoiceIds]
  );

  const totalDirectoryVoiceCount = React.useMemo(
    () => localVoices.filter((v) => v.engine_id !== 'mock-tts').length,
    [localVoices]
  );

  const clonedVoiceCount = React.useMemo(
    () =>
      localVoices.filter(
        (v) => v.engine_id !== 'mock-tts' && isCustomVoice(v)
      ).length,
    [localVoices]
  );

  const handleClearVoiceFilters = () => {
    setVoiceLangFilter(ALL_VOICE_LANGUAGES);
    setVoiceModelFilter(ALL_VOICE_MODELS);
    setSearchQuery('');
  };

  // Keep the user's selected voice active even when a roster filter/search
  // hides it; filters only control the visible list, not what will synthesize.
  const selectedVoice =
    localVoices.find((v) => v.id === selectedVoiceId) ||
    localVoices.find((v) => v.engine_id === 'edge-tts') ||
    localVoices[0] ||
    voices[0];

  const hasLocalRouterOverride = Boolean(apiKeyInput.trim() && routerModelInput.trim());
  const canGenerate = true;

  const handleCancelGenerate = () => {
    if (synthAbortRef.current) {
      synthAbortRef.current.abort();
      synthAbortRef.current = null;
    }
  };

  const handleGenerate = async (options?: { skipCloudGate?: boolean }) => {
    if (!text.trim() || !canGenerate) return;
    if (!selectedVoice) {
      setSynthError('No voice is available yet. Wait for the voice roster to load, then try again.');
      return;
    }

    // Ensure target voice matches language family ONLY when a standard preset is active (never override cloned speakers)
    const isSelectedCustom = isCustomVoice(selectedVoice);
    let voiceToSynthesize = selectedVoice.id;
    if (!isSelectedCustom && !manualVoiceOverrideRef.current && autoMatchVoice && detectedLang.suggestedVoiceId) {
      const currentPrefix = selectedVoice.language ? selectedVoice.language.split('-')[0] : 'en';
      const targetPrefix = detectedLang.code.split('-')[0];
      if (currentPrefix !== targetPrefix) {
        voiceToSynthesize = detectedLang.suggestedVoiceId;
      }
    }
    const effectiveTargetLang =
      selectedLanguageCode !== 'AUTO'
        ? selectedLanguageCode
        : detectedLang.code !== 'unknown'
        ? detectedLang.nativeTargetCode || detectedLang.code
        : undefined;
    const targetVoiceObj = localVoices.find((v) => v.id === voiceToSynthesize) || selectedVoice;
    const targetModel =
      targetVoiceObj?.engine_id ||
      (isCustomVoice(targetVoiceObj) ? 'qwen3-tts' : undefined);

    if (
      targetVoiceObj?.engine_id === 'edge-tts' &&
      options?.skipCloudGate !== true &&
      !hasEdgeTtsCloudAcknowledgment()
    ) {
      edgeCloudActionRef.current = 'generate';
      setShowEdgeCloudModal(true);
      return;
    }

    synthAbortRef.current?.abort();
    const controller = new AbortController();
    synthAbortRef.current = controller;
    setSynthError(null);
    setSynthNotice(null);
    try {
      setIsGenerating(true);
      if (audioUrl) {
        // Only revoke URLs the player owns; a take's URL is still referenced by
        // the takes reel and must outlive the player.
        if (!takes.some((t) => t.audioUrl === audioUrl)) {
          URL.revokeObjectURL(audioUrl);
        }
        setAudioUrl(null);
      }
      // Pre-process text with conversational cadence humanization if enabled in Pro Studio mode
      let promptText = text;
      const adjustments: string[] = [];

      // If Romanized dialect (Manglish/Hinglish/Tanglish) and auto-transliteration is enabled,
      // convert to native script for the synthesis engine to pronounce naturally with native inflection
      if (autoTransliterateOnSynth && detectedLang.isRomanizedDialect && detectedLang.nativeTargetCode) {
        const transliterated = transliterateToNativeScript(promptText, detectedLang.code);
        if (transliterated !== promptText) {
          adjustments.push(`Transliterated to ${detectedLang.code} script`);
          promptText = transliterated;
        }
      }

      if (studioMode && humanizeCadence) {
        const humanized = promptText.replace(
          /\b(and|but|because|although|however|meanwhile|since|ennitt|enkilum|athukond|pinne|aur|lekin|kyunki|magar|isliye|aana|analum)\b/gi,
          (_match, p1, offset, whole) => {
            const before = whole.slice(0, offset);
            const after = whole.slice(offset + p1.length);
            // Never punctuate the start of a sentence or an existing comma/semicolon.
            if (/(?:^|[.!?]\s+|[,;:]\s*)$/.test(before)) return p1;
            if (!/^\s/.test(after)) return p1;
            if (offset > 15 && offset < whole.length - 15) {
              return `, ${p1}`;
            }
            return p1;
          }
        );
        if (humanized !== promptText) {
          adjustments.push('Cadence humanizer inserted pauses');
          promptText = humanized;
        }
      }
      // Whatever was actually synthesized has to be visible: silently speaking
      // something other than the typed text is how "the output is not exact"
      // happens with no way to tell why.
      setSourcePrompt(text);
      setSpokenPromptAdjustments(adjustments);
      if (adjustments.length === 0) setShowPromptDiff(false);

      let blob: Blob;
      const renderStartTime = performance.now();
      const currentSeed = pinnedSeed ?? activeSeed;

      const synthesisResult = await api.synthesizeDirectWithMeta({
        input: promptText,
        voice: voiceToSynthesize,
        model: targetModel,
        language: effectiveTargetLang,
        speed,
        pitch,
        instruct: instruct.trim() || undefined,
        num_step: refinementSteps,
        precision: audioPrecision,
        seed: currentSeed,
        preprocess_prompt: preprocessPrompt,
        split_sentences: splitSentences,
        sentence_pause_ms: sentencePauseMs,
        isolate_vocals: isolateVocals,
        mastering: neuralMastering,
        mastering_profile: masteringProfile,
        allow_tone_match: allowToneMatch,
        signal: controller.signal,
      });
      blob = synthesisResult.blob;
      if (controller.signal.aborted) return;
      const synthNotices = [...synthesisResult.metadata.warnings];
      if (synthesisResult.metadata.backend === 'local-dsp') {
        synthNotices.unshift(
          'Non-neural Tone Match (Edge-TTS + DSP) was used — no cloning-capable neural sidecar was ready, and Tone Match was explicitly opted in.'
        );
      }
      if (synthNotices.length > 0) {
        setSynthNotice(synthNotices.join(' '));
      }

      // Apply Pro Studio Mastering DSP chain (Tube Warmth, 4-Band EQ, De-Esser, Reverb)
      let effectsApplied = false;
      if (studioMode && studioConfig.enabled) {
        try {
          const mastered = await AudioProcessor.applyStudioMastering(
            blob,
            studioConfig,
            audioPrecision
          );
          blob = mastered.blob;
          effectsApplied = true;
        } catch (masteringErr) {
          const detail =
            masteringErr instanceof Error ? masteringErr.message : String(masteringErr);
          console.warn('Studio mastering DSP error, using direct audio:', masteringErr);
          synthNotices.push(`Sound polish skipped — returning raw audio (${detail}).`);
        }
      }
      if (synthNotices.length > 0) {
        setSynthNotice(synthNotices.join(' '));
      }
      if (controller.signal.aborted) return;

      const renderTimeMs = Math.round(performance.now() - renderStartTime);
      const renderTimeSec = renderTimeMs / 1000;
      if (renderTimeSec >= 15 && refinementSteps > 24) {
        setSlowRenderNotice({
          durationSec: Math.max(1, Math.round(promptText.length / 15)),
          renderTimeSec: Math.round(renderTimeSec),
          currentSteps: refinementSteps,
        });
      } else {
        setSlowRenderNotice(null);
      }

      const url = URL.createObjectURL(blob);
      setAudioUrl(url);
      setLastSynthesizedBlob(blob);
      setVerificationResult(null);
      setVerificationError(null);
      setSpokenPrompt(promptText);

      const newTake: VoiceTake = {
        id: `take_${Date.now()}`,
        takeNumber: takes.length + 1,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        voiceName: selectedVoice?.name || voiceToSynthesize,
        voiceId: voiceToSynthesize,
        text: promptText,
        audioUrl: url,
        blob,
        effectsApplied,
        speed,
        pitch,
        instruct: instruct.trim() || undefined,
        seed: currentSeed,
        precision: audioPrecision,
        num_step: refinementSteps,
        renderTimeMs,
        backend: synthesisResult.metadata.backend,
        device: synthesisResult.metadata.device,
        transcriptSource: synthesisResult.metadata.transcriptSource,
        warnings: synthesisResult.metadata.warnings,
      };
      setTakes((prev) => [newTake, ...prev]);
      setActiveTakeId(newTake.id);
      if (!pinnedSeed) {
        setActiveSeed(Math.floor(Math.random() * 899999) + 100000);
      }
    } catch (err: any) {
      if (isAbortError(err)) {
        setSynthNotice('Audio generation cancelled.');
      } else {
        console.error('Synthesis error:', err);
        setSynthError(
          err?.message ||
            'Speech synthesis failed. Check that the VoxForge server is online and selected voice supports this language.'
        );
      }
    } finally {
      if (synthAbortRef.current === controller) {
        synthAbortRef.current = null;
      }
      setIsGenerating(false);
    }
  };

  const handleProviderChange = (provider: 'openrouter' | 'openai' | 'groq' | 'together' | 'custom') => {
    setRouterProvider(provider);
    let defaultModel = routerModelInput;
    if (provider === 'openrouter') defaultModel = 'openai/tts-1';
    else if (provider === 'openai') defaultModel = 'tts-1';
    else if (provider === 'groq') defaultModel = 'whisper-large-v3';
    else if (provider === 'together') defaultModel = 'cartesia/sonic';

    setRouterModelInput(defaultModel);
    safeSetStorage('voxforge_router_provider', provider);
    safeSetStorage('voxforge_router_model', defaultModel);
  };

  const handleSaveRouterConfig = () => {
    safeSetStorage('voxforge_router_provider', routerProvider);
    if (apiKeyInput.trim()) {
      safeSetStorage('voxforge_api_key', apiKeyInput.trim());
    } else {
      safeRemoveStorage('voxforge_api_key');
    }
    safeSetStorage('voxforge_router_model', routerModelInput.trim());
    if (routerCustomUrl.trim()) {
      safeSetStorage('voxforge_router_url', routerCustomUrl.trim());
    } else {
      safeRemoveStorage('voxforge_router_url');
    }
    setKeySaved(true);
    setTimeout(() => setKeySaved(false), 2500);
  };

  const handleClearRouterKey = () => {
    setApiKeyInput('');
    safeRemoveStorage('voxforge_api_key');
    setKeySaved(false);
  };

  const assessReferenceClip = async (b64: string) => {
    if (!b64 || b64.length < 50) {
      setCloneAssessment(null);
      return;
    }
    try {
      setIsAssessingQuality(true);
      const res = await api.assessAudio(b64);
      setCloneAssessment(res);
    } catch (err) {
      console.warn('Reference audio quality assessment error:', err);
    } finally {
      setIsAssessingQuality(false);
    }
  };

  /** Decode/normalize any source recording to WAV before the server sees it. */
  const prepareStsAudio = async (blob: Blob, label: string) => {
    const seq = ++stsPrepareSeqRef.current;
    setStsIsPreparing(true);
    setStsInputBase64('');
    setStsError(null);
    setStsInputFileName(label);
    try {
      const prepared = await AudioProcessor.normalizeForVoiceConversion(blob);
      if (seq !== stsPrepareSeqRef.current) return;
      setStsInputBase64(prepared.wavBase64);
    } catch (err: any) {
      if (seq !== stsPrepareSeqRef.current) return;
      console.error('Failed to prepare Voice Changer source audio:', err);
      setStsError(
        err?.message ||
          'Unable to decode this audio. Choose a WAV, MP3, OGG, M4A, or WebM file.'
      );
    } finally {
      if (seq === stsPrepareSeqRef.current) {
        setStsIsPreparing(false);
      }
    }
  };

  const handleStartStsRecording = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStsError('Microphone capture is not supported in this browser context.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stsChunksRef.current = [];
      const mr = new MediaRecorder(stream);
      stsMediaRecorderRef.current = mr;

      mr.ondataavailable = (e) => {
        if (e.data.size > 0) {
          stsChunksRef.current.push(e.data);
        }
      };

      mr.onstop = () => {
        const blob = new Blob(stsChunksRef.current, { type: mr.mimeType || 'audio/webm' });
        if (stsAudioUrl) URL.revokeObjectURL(stsAudioUrl);
        const url = URL.createObjectURL(blob);
        setStsAudioBlob(blob);
        setStsAudioUrl(url);
        const label = `Microphone Sample (${stsRecordingDuration}s)`;
        setStsInputFileName(label);
        // MediaRecorder emits WebM/Opus in Chromium; the server decoder accepts
        // WAV/MP3/OGG/FLAC/M4A, so normalize through Web Audio first.
        void prepareStsAudio(blob, label);
        stream.getTracks().forEach((t) => t.stop());
      };

      mr.start(250);
      setStsIsRecording(true);
      setStsRecordingDuration(0);
      if (stsTimerRef.current) clearInterval(stsTimerRef.current);
      stsTimerRef.current = setInterval(() => {
        setStsRecordingDuration((prev) => prev + 1);
      }, 1000);
    } catch (err: any) {
      console.error('Error starting STS microphone recording:', err);
      setStsError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission was denied. Allow microphone access and try again.'
          : err?.message || 'Could not start microphone recording.'
      );
    }
  };

  const handleStopStsRecording = () => {
    if (stsMediaRecorderRef.current && stsIsRecording) {
      stsMediaRecorderRef.current.stop();
      setStsIsRecording(false);
      if (stsTimerRef.current) {
        clearInterval(stsTimerRef.current);
        stsTimerRef.current = null;
      }
    }
  };

  const handleStsFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (stsAudioUrl) URL.revokeObjectURL(stsAudioUrl);
    const url = URL.createObjectURL(file);
    setStsAudioBlob(file);
    setStsAudioUrl(url);
    void prepareStsAudio(file, file.name);
    e.target.value = '';
  };

  const handleCancelSts = () => {
    if (stsAbortRef.current) {
      stsAbortRef.current.abort();
      stsAbortRef.current = null;
    }
  };

  const handleConvertVoice = async (options?: { skipCloudGate?: boolean }) => {
    if (!stsInputBase64 || stsIsPreparing || stsIsRecording) return;
    if (
      selectedVoice?.engine_id === 'edge-tts' &&
      options?.skipCloudGate !== true &&
      !hasEdgeTtsCloudAcknowledgment()
    ) {
      edgeCloudActionRef.current = 'sts';
      setShowEdgeCloudModal(true);
      return;
    }
    stsAbortRef.current?.abort();
    const controller = new AbortController();
    stsAbortRef.current = controller;
    setStsError(null);
    setSynthNotice(null);
    try {
      setStsIsConverting(true);
      if (stsConvertedUrl) {
        // The converted URL is owned by its takes-reel entry, so it is revoked
        // when that take is dropped (or on unmount), not here.
        setStsConvertedUrl(null);
      }

      const effectiveStsLang =
        selectedLanguageCode !== 'AUTO'
          ? selectedLanguageCode
          : detectedLang.code !== 'unknown'
          ? detectedLang.nativeTargetCode || detectedLang.code
          : undefined;

      const stsResult = await api.speechToSpeechWithMeta({
        audio_base64: stsInputBase64,
        target_voice: selectedVoiceId,
        speed: stsSpeed,
        preserve_tempo: stsPreserveTempo,
        language: effectiveStsLang,
        instruct: instruct.trim() || undefined,
        seed: pinnedSeed ?? activeSeed,
        precision: audioPrecision,
        allow_tone_match: allowToneMatch,
        signal: controller.signal,
      });
      const blob = stsResult.blob;
      if (controller.signal.aborted) return;
      if (stsResult.metadata.warnings.length > 0) {
        setSynthNotice(stsResult.metadata.warnings.join(' '));
      }

      const url = URL.createObjectURL(blob);
      setStsConvertedUrl(url);
      setAudioUrl(url);
      setSpokenPrompt(`[Voice Conversion to ${selectedVoice?.name || selectedVoiceId}]`);

      const newTake: VoiceTake = {
        id: `take_sts_${Date.now()}`,
        takeNumber: takes.length + 1,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        voiceName: `${selectedVoice?.name || selectedVoiceId} (STS)`,
        voiceId: selectedVoiceId,
        text: `[Voice Conversion from ${stsInputFileName || 'Input Audio'}]`,
        audioUrl: url,
        blob,
        effectsApplied: false,
        speed: stsSpeed,
        pitch: 0,
        backend: stsResult.metadata.backend,
        device: stsResult.metadata.device,
        transcriptSource: stsResult.metadata.transcriptSource,
        warnings: stsResult.metadata.warnings,
      };
      setTakes((prev) => [newTake, ...prev]);
      setActiveTakeId(newTake.id);
    } catch (err: any) {
      if (isAbortError(err)) {
        setSynthNotice('Voice conversion cancelled.');
      } else {
        console.error('Speech-to-Speech conversion failed:', err);
        setStsError(err?.message || 'Speech-to-Speech conversion failed.');
      }
    } finally {
      if (stsAbortRef.current === controller) {
        stsAbortRef.current = null;
      }
      setStsIsConverting(false);
    }
  };

  const handleConfirmEdgeCloud = () => {
    try {
      window.localStorage.setItem(EDGE_TTS_CLOUD_ACK_KEY, 'true');
    } catch {
      // Private-mode / quota failures still allow this session to proceed.
    }
    setShowEdgeCloudModal(false);
    const pendingAction = edgeCloudActionRef.current;
    edgeCloudActionRef.current = 'generate';
    if (pendingAction === 'sts') {
      void handleConvertVoice({ skipCloudGate: true });
    } else {
      void handleGenerate({ skipCloudGate: true });
    }
  };

  // Microphone audio capture with live VU monitoring and device selection
  const startRecording = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCloneError('Microphone capture is not supported in this browser context.');
      return;
    }
    try {
      cleanupMicMonitoring();
      audioChunksRef.current = [];
      setCloneError(null);
      setPreviewError(null);
      setMicSilentWarning(false);
      micPeakSeenRef.current = false;
      recordingSecondsRef.current = 0;

      const baseConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: selectedMicDeviceId
            ? { ...baseConstraints, deviceId: { exact: selectedMicDeviceId } }
            : baseConstraints,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      micStreamRef.current = stream;
      refreshMicDevices();

      // Live Web Audio AnalyserNode for instant mic signal VU feedback
      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        micAudioCtxRef.current = ctx;

        const dataBuf = new Uint8Array(analyser.fftSize);
        const tickMeter = () => {
          analyser.getByteTimeDomainData(dataBuf);
          let peakAbs = 0;
          for (let i = 0; i < dataBuf.length; i++) {
            const dev = Math.abs((dataBuf[i] - 128) / 128);
            if (dev > peakAbs) peakAbs = dev;
          }
          if (peakAbs > 0.015) {
            micPeakSeenRef.current = true;
            setMicSilentWarning(false);
          }
          setMicLevel(Math.min(100, Math.round(peakAbs * 220)));
          micRafRef.current = requestAnimationFrame(tickMeter);
        };
        micRafRef.current = requestAnimationFrame(tickMeter);
      } catch {
        // Non-fatal if AudioContext VU fails
      }

      // Cross-browser MIME type check
      const supportedMime = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/mp4',
      ].find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) || '';

      const recorderOptions = supportedMime ? { mimeType: supportedMime } : undefined;
      const mediaRecorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = mediaRecorder;

      // Sync exact calibration transcript when Guided Script recording starts;
      // use browser SpeechRecognition only in Freeform mode so native scripts aren't overwritten.
      if (cloneMode === 'record' && cloneCaptureStyle === 'guided') {
        if (
          !cloneTranscript.trim() ||
          calibrationTranscriptSynced ||
          isBuiltInCalibrationScript(cloneTranscript)
        ) {
          setCloneTranscript(activeCalibrationScript.text);
          setCalibrationTranscriptSynced(true);
        }
      } else if (typeof window !== 'undefined') {
        const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (SpeechRec) {
          try {
            const recognizer = new SpeechRec();
            recognizer.continuous = true;
            recognizer.interimResults = true;
            recognizer.lang =
              cloneLanguage !== 'AUTO' ? normalizeDetectedLanguageCode(cloneLanguage) || 'en-US' : 'en-US';
            recognizer.onresult = (event: any) => {
              let transcript = '';
              for (let i = 0; i < event.results.length; i++) {
                transcript += event.results[i][0].transcript + ' ';
              }
              if (transcript.trim()) {
                setCalibrationTranscriptSynced(false);
                setCloneTranscript(transcript.trim());
              }
            };
            recognizer.onerror = () => setIsAutoTranscribing(false);
            recognizer.onend = () => setIsAutoTranscribing(false);
            recognizer.start();
            speechRecognitionRef.current = recognizer;
            setIsAutoTranscribing(true);
          } catch (e) {
            console.warn('Auto-transcription could not start', e);
          }
        }
      }

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const chosenMime = mediaRecorder.mimeType || supportedMime || 'audio/webm';
        const rawBlob = new Blob(audioChunksRef.current, { type: chosenMime });
        cleanupMicMonitoring();

        if (rawBlob.size === 0) {
          setCloneError('No audio data captured from microphone. Check permissions or input device.');
          return;
        }

        try {
          clearCleanState();
          // Preprocess: 80Hz rumble cut, silence gating, -1.0 dBFS normalization, 24kHz 16-bit WAV
          const result = await AudioProcessor.preprocessForCloning(rawBlob);
          if (recordedAudioUrl) {
            URL.revokeObjectURL(recordedAudioUrl);
          }
          const url = URL.createObjectURL(result.wavBlob);
          setRecordedAudioUrl(url);
          armCloneReferenceDetection();
          setCloneAudioBase64(result.wavBase64);
          assessReferenceClip(result.wavBase64);
          setAudioQuality(result.metrics);
          setCloneFileName(`Enhanced Studio WAV (${result.durationFormatted})`);
          if (result.metrics.isSilent) {
            setCloneError(
              'Captured audio is completely silent (-96 dBFS). Verify the selected microphone is unmuted and speaks live on the VU meter before recording.'
            );
          }
        } catch {
          // Fallback to direct raw blob if Web Audio decode is unsupported
          if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
          const url = URL.createObjectURL(rawBlob);
          setRecordedAudioUrl(url);
          const reader = new FileReader();
          reader.onloadend = () => {
            const base64data = reader.result;
            if (typeof base64data !== 'string') {
              setCloneError('Failed to read the recorded audio. Try recording again.');
              return;
            }
            const base64 = base64data.includes(',') ? base64data.split(',')[1] : base64data;
            if (!base64) {
              setCloneError('No audio data captured. Try recording again.');
              return;
            }
            armCloneReferenceDetection();
            setCloneAudioBase64(base64);
            assessReferenceClip(base64);
            setCloneFileName(`Microphone Sample (${recordingSecondsRef.current}s)`);
          };
          reader.onerror = () => setCloneError('Failed to read the recorded audio. Try recording again.');
          reader.readAsDataURL(rawBlob);
        }
      };

      mediaRecorder.start(250);
      setIsRecording(true);
      setRecordingSeconds(0);

      timerRef.current = setInterval(() => {
        recordingSecondsRef.current += 1;
        setRecordingSeconds(recordingSecondsRef.current);
      }, 1000);
    } catch (err: any) {
      cleanupMicMonitoring();
      setCloneError(`Microphone access error: ${err.message}`);
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch (e) {
        console.warn('Failed to stop speech recognition', e);
      }
      speechRecognitionRef.current = null;
    }
    setIsAutoTranscribing(false);
    setIsRecording(false);
  };

  useEffect(() => {
    if (isRecording && recordingSeconds >= 20) {
      stopRecording();
    } else if (isRecording && recordingSeconds >= 2 && !micPeakSeenRef.current) {
      setMicSilentWarning(true);
    }
  }, [isRecording, recordingSeconds]);

  const wavBase64ToObjectUrl = (b64: string): string => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  };

  const releaseCleanPreviewUrl = () => {
    if (cleanPreviewUrlRef.current) {
      URL.revokeObjectURL(cleanPreviewUrlRef.current);
      cleanPreviewUrlRef.current = null;
    }
    setCleanPreviewUrl(null);
    setIsCleanPreviewPlaying(false);
  };

  const clearCleanPreview = () => {
    releaseCleanPreviewUrl();
    setCleanPreview(null);
  };

  const clearCleanState = () => {
    clearCleanPreview();
    setCleanAppliedResult(null);
    setPreCleanSnapshot(null);
  };

  const handleCleanReference = async () => {
    if (!cloneAudioBase64 || isCleaningReference) return;
    setIsCleaningReference(true);
    setCloneError(null);
    setIsCleanPreviewPlaying(false);
    try {
      const res = await api.cleanReferenceAudio({ audio_base64: cloneAudioBase64 });
      releaseCleanPreviewUrl();
      const url = wavBase64ToObjectUrl(res.audio_base64);
      cleanPreviewUrlRef.current = url;
      setCleanPreviewUrl(url);
      setCleanPreview(res);
    } catch (err: any) {
      setCloneError(err?.message || 'Auto-clean failed. Try again or keep the original clip.');
    } finally {
      setIsCleaningReference(false);
    }
  };

  const handleApplyCleanReference = () => {
    if (!cleanPreview || !cleanPreviewUrlRef.current) return;
    const cleanedUrl = cleanPreviewUrlRef.current;
    // Transfer ownership of the preview URL to the active reference; the
    // original clip is snapshotted first so Restore is always lossless.
    cleanPreviewUrlRef.current = null;
    setCleanPreviewUrl(null);
    setIsCleanPreviewPlaying(false);
    setPreCleanSnapshot({
      audioBase64: cloneAudioBase64,
      cloneFileName,
      assessment: cloneAssessment,
      audioQuality,
    });
    if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
    const cleaned = cleanPreview;
    const m = cleaned.cleaned_metrics;
    const rating: 'excellent' | 'good' | 'fair' | 'noisy' = m.clipping_detected
      ? 'fair'
      : m.snr_estimate_db >= 25
        ? 'excellent'
        : m.snr_estimate_db >= 15
          ? 'good'
          : 'fair';
    setRecordedAudioUrl(cleanedUrl);
    setCloneAudioBase64(cleaned.audio_base64);
    autoDetectionAttemptRef.current = cleaned.audio_base64;
    setCloneFileName(`${cloneFileName ? cloneFileName.replace(/ \(Auto-cleaned\)$/, '') : 'Reference clip'} (Auto-cleaned)`);
    setCleanAppliedResult(cleaned);
    setCleanPreview(null);
    setCloneAssessment({
      duration_seconds: m.duration_seconds,
      sample_rate: m.sample_rate,
      channels: m.channels,
      peak_dbfs: m.peak_dbfs,
      rms_dbfs: m.rms_dbfs,
      snr_estimate_db: m.snr_estimate_db,
      clipping_detected: m.clipping_detected,
      is_silent: m.is_silent,
      clarity_rating: rating,
      recommendations: cleaned.changes,
    });
    setAudioQuality({
      durationSeconds: m.duration_seconds,
      durationQuality: m.duration_seconds < 5 ? 'short' : m.duration_seconds > 20 ? 'long' : 'optimal',
      durationMessage: `${m.duration_seconds.toFixed(1)}s cleaned reference`,
      peakDbfs: m.peak_dbfs,
      rmsDbfs: m.rms_dbfs,
      snrEstimateDb: m.snr_estimate_db,
      clarityRating: rating,
      clarityMessage: 'Auto-cleaned reference clip',
      clippingDetected: m.clipping_detected,
      isSilent: m.is_silent,
      sampleRate: m.sample_rate,
      channelCount: m.channels,
    });
  };

  const handleRestoreCleanReference = () => {
    if (!preCleanSnapshot) return;
    const snap = preCleanSnapshot;
    if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
    // Blob URLs are revoked on apply, so rebuild a fresh object URL from the
    // snapshotted original WAV bytes instead of resurrecting a dead URL.
    setRecordedAudioUrl(wavBase64ToObjectUrl(snap.audioBase64));
    setCloneAudioBase64(snap.audioBase64);
    autoDetectionAttemptRef.current = snap.audioBase64;
    setCloneFileName(snap.cloneFileName);
    setCloneAssessment(snap.assessment);
    setAudioQuality(snap.audioQuality);
    setPreCleanSnapshot(null);
    setCleanAppliedResult(null);
    setCleanPreview(null);
    setIsCleanPreviewPlaying(false);
  };

  const resetRecording = () => {
    clearCleanState();
    cleanupMicMonitoring();
    if (recordedAudioUrl) {
      URL.revokeObjectURL(recordedAudioUrl);
    }
    armCloneReferenceDetection();
    setRecordedAudioUrl(null);
    setPreviewError(null);
    setIsPreviewPlaying(false);
    setCloneAudioBase64('');
    setCloneAssessment(null);
    setCloneError(null);
    setMicSilentWarning(false);
    setCloneFileName('');
    setAudioQuality(null);
    setRecordingSeconds(0);
    recordingSecondsRef.current = 0;
    if (speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch (e) {
        console.warn('Failed to stop speech recognition', e);
      }
      speechRecognitionRef.current = null;
    }
    setIsAutoTranscribing(false);
  };

  const closeCloneModal = (clearSamples = false) => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      stopRecording();
    }
    cloneDetectionAbortRef.current?.abort();
    cloneDetectionAbortRef.current = null;
    cloneDetectionSeqRef.current += 1;
    setIsDetectingCloneLanguage(false);
    setIsServerTranscribing(false);
    setCloneDetectNotice(null);
    setCloneError(null);
    if (clearSamples) setAdditionalSamples([]);
    setShowCloneModal(false);
  };

  // Modal keyboard accessibility: focus the dialog on open, Escape closes,
  // Tab stays inside the dialog, and focus returns to the opener on close.
  useEffect(() => {
    if (!showCloneModal) return;
    const modal = cloneModalRef.current;
    const previousActive = document.activeElement as HTMLElement | null;
    modal?.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCloneModal(false);
        return;
      }
      if (e.key !== 'Tab' || !modal) return;
      const focusable = modal.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === modal)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previousActive?.focus?.();
    };
  }, [showCloneModal]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 25 * 1024 * 1024) {
        flashToast("Selected audio file exceeds 25MB limit. Please choose a shorter reference sample (3-15 seconds recommended).", true);
        return;
      }
      const allowedExts = ['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.webm', '.aac'];
      const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
      if (!file.type.startsWith('audio/') && !allowedExts.includes(ext)) {
        flashToast("Please upload a valid audio file (.wav, .mp3, .m4a, .ogg, .flac).", true);
        return;
      }

      clearCleanState();
      setCloneFileName(file.name);
      setCloneError(null);
      setPreviewError(null);
      try {
        const result = await AudioProcessor.preprocessForCloning(file);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(result.wavBase64);
        assessReferenceClip(result.wavBase64);
        setAudioQuality(result.metrics);
        setCloneFileName(`${file.name} (Enhanced 24kHz Studio WAV)`);
        if (result.metrics.isSilent) {
          setCloneError('Uploaded audio file appears silent. Select a file with clear speech.');
        }
      } catch {
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(file));
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result;
          if (typeof result !== 'string') {
            setCloneError('Failed to read the selected audio file. Try another file.');
            return;
          }
          const base64 = result.includes(',') ? result.split(',')[1] : result;
          if (!base64) {
            setCloneError('The selected audio file is empty. Choose a file with speech.');
            return;
          }
          armCloneReferenceDetection();
          setCloneAudioBase64(base64);
          assessReferenceClip(base64);
        };
        reader.onerror = () => setCloneError('Failed to read the selected audio file. Try another file.');
        reader.readAsDataURL(file);
      }
    }
  };


  const handleFetchCloneUrl = async () => {
    const trimmed = cloneSourceUrl.trim();
    if (!trimmed || isFetchingUrl) return;
    setIsFetchingUrl(true);
    setCloneError(null);
    setPreviewError(null);
    try {
      const fetched = await api.fetchRemoteAudioUrl(trimmed);
      const byteString = atob(fetched.audio_base64);
      const bytes = new Uint8Array(byteString.length);
      for (let i = 0; i < byteString.length; i++) {
        bytes[i] = byteString.charCodeAt(i);
      }
      const rawBlob = new Blob([bytes], { type: fetched.content_type || 'audio/wav' });
      clearCleanState();
      try {
        const result = await AudioProcessor.preprocessForCloning(rawBlob);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(result.wavBase64);
        assessReferenceClip(result.wavBase64);
        setAudioQuality(result.metrics);
        setCloneFileName(`${fetched.filename} (Enhanced 24kHz Studio WAV)`);
      } catch {
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(rawBlob));
        armCloneReferenceDetection();
        setCloneAudioBase64(fetched.audio_base64);
        assessReferenceClip(fetched.audio_base64);
        setCloneFileName(fetched.filename);
      }
    } catch (err: any) {
      setCloneError(err?.message || 'Failed fetching audio from URL.');
    } finally {
      setIsFetchingUrl(false);
    }
  };

  const handleServerTranscribeClone = async () => {
    if (!cloneAudioBase64 || isServerTranscribing || isDetectingCloneLanguage) return;
    autoDetectionAttemptRef.current = cloneAudioBase64;
    await runCloneTranscription(cloneAudioBase64, false);
  };

  const handleCloneSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneName || !cloneAudioBase64) return;
    setIsCloning(true);
    setCloneError(null);
    try {
      // "Auto-detect" means the *reference clip*, so the server decides from the
      // reference transcript. It used to inherit the language of whatever text
      // happened to be in the main synthesis box, which mislabelled the profile.
      const resolvedLang = cloneLanguage;

      const isGuidedCalibration = cloneMode === 'record' && cloneCaptureStyle === 'guided';
      const res = await api.cloneVoice({
        name: cloneName,
        engine_id: 'qwen3-tts',
        reference_audio_base64: cloneAudioBase64,
        reference_transcript: cloneTranscript || undefined,
        additional_reference_audio_base64: additionalSamples.length > 0
          ? additionalSamples.map((s) => s.base64)
          : undefined,
        gender: cloneGender,
        language: resolvedLang,
        allow_tone_match: cloneAllowToneMatch,
        metadata: {
          num_step: refinementSteps.toString(),
          precision: audioPrecision.toString(),
          calibration_mode: isGuidedCalibration ? 'guided-script' : cloneCaptureStyle,
          ...(isGuidedCalibration ? { calibration_script_id: activeCalibrationScript.id } : {}),
        },
      });

      const isToneMatchProfile =
        res.metadata?.cloning_mode === 'tone-match' || res.metadata?.zero_shot === 'false';
      const sampleLabel =
        additionalSamples.length > 0
          ? `${1 + additionalSamples.length} reference samples`
          : 'reference sample';
      const newVoice: Voice = {
        id: res.id,
        name: `${cloneName} (Cloned)`,
        engine_id: 'qwen3-tts',
        language: res.language || resolvedLang,
        gender: cloneGender,
        sample_rate_hz: 24000,
        tags: isToneMatchProfile
          ? ['cloned', 'tone-match', 'non-neural', 'cross-lingual']
          : ['cloned', 'reference-conditioned', 'cross-lingual'],
        description: isToneMatchProfile
          ? `Non-neural Tone Match profile (Edge-TTS + DSP heuristics, not neural cloning) generated from ${sampleLabel} (${res.language || resolvedLang})`
          : `Neural reference-conditioned voice profile generated from ${sampleLabel} (${res.language || resolvedLang})`,
        similarity_score: res.similarity_score,
        version: res.version,
        sample_count: res.sample_count,
      };
      const cloningWarning = res.metadata?.cloning_warning;
      if (cloningWarning) {
        setSynthNotice(cloningWarning);
      }
      setLocalVoices((prev) => [newVoice, ...prev.filter((v) => v.id !== newVoice.id)]);
      onVoiceCreated?.(newVoice);
      manualVoiceOverrideRef.current = true;
      setSelectedVoiceId(newVoice.id);
      setShowCloneModal(false);
      setCloneDetectNotice(null);
      setCloneName('');
      setCloneTranscript('');
      setCloneAudioBase64('');
      setCloneSourceUrl('');
      setCloneFileName('');
      setCloneLanguage('AUTO');
      setCloneAllowToneMatch(false);
      setCalibrationScriptIdx(0);
      setCalibrationTranscriptSynced(false);
      setAdditionalSamples([]);
      resetRecording();
    } catch (err: any) {
      console.error('Cloning error:', err);
      setCloneError(err?.message || 'Voice cloning failed. Verify the backend server and audio sample.');
    } finally {
      setIsCloning(false);
    }
  };

  const handleRefineVoice = async (file?: File) => {
    if (!file || !selectedVoice || !isCustomVoice(selectedVoice)) return;
    setIsRefining(true);
    setRefineStatus(null);
    try {
      const result = await AudioProcessor.preprocessForCloning(file);
      const refined = await api.refineVoice(selectedVoice.id, {
        audio_base64: result.wavBase64,
      });
      const updatedVoice: Voice = {
        ...selectedVoice,
        similarity_score: (refined as any).similarity_score,
        version: (refined as any).version,
        sample_count: (refined as any).sample_count,
        refined_at: (refined as any).refined_at,
      };
      setLocalVoices((prev) => prev.map((v) => (v.id === updatedVoice.id ? updatedVoice : v)));
      onVoiceCreated?.(updatedVoice);
      setRefineStatus(`Profile refined to v${(refined as any).version ?? 2} with ${(refined as any).sample_count ?? 2} samples.`);
      setTimeout(() => setRefineStatus(null), 5000);
    } catch (err: any) {
      console.error('Voice refinement failed:', err);
      setRefineStatus(`Refinement failed: ${err?.message || 'backend unavailable or sample rejected.'}`);
      setTimeout(() => setRefineStatus(null), 8000);
    } finally {
      setIsRefining(false);
      if (refineFileInputRef.current) refineFileInputRef.current.value = '';
    }
  };

  const handleDesignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!designPrompt.trim()) return;
    setIsDesigning(true);
    setDesignStatus(null);
    try {
      const res = await api.designVoice({
        prompt: designPrompt.trim(),
        name: designName.trim() || undefined,
        gender: designGender,
        language: designLanguage,
        director: designDirector,
      });

      const newVoice: Voice = {
        id: res.id,
        name: res.name,
        engine_id: res.engine_id || 'qwen3-tts',
        language: res.language || designLanguage,
        gender: res.gender || designGender,
        sample_rate_hz: 24000,
        tags: ['designed', 'ai-archetype', 'synthetic'],
        description: res.description || `AI designed voice: "${designPrompt.trim()}"`,
      };

      setLocalVoices((prev) => [newVoice, ...prev.filter((v) => v.id !== newVoice.id)]);
      onVoiceCreated?.(newVoice);
      manualVoiceOverrideRef.current = true;
      setSelectedVoiceId(newVoice.id);
      setShowDesignModal(false);
      setDesignPrompt('');
      setDesignName('');
    } catch (err: any) {
      setDesignStatus(`Voice design failed: ${err.message || err}`);
    } finally {
      setIsDesigning(false);
    }
  };

  const handleBlendSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!blendName.trim() || !blendVoiceA || !blendVoiceB) return;
    setIsBlending(true);
    setBlendStatus(null);
    setBlendResultMetrics(null);
    try {
      const res = await api.blendVoices({
        name: blendName.trim(),
        profile_id_a: blendVoiceA,
        profile_id_b: blendVoiceB,
        weight_b: blendWeightB,
        description: blendDescription.trim() || undefined,
      });

      const voiceAObj = localVoices.find((v) => v.id === blendVoiceA);
      const voiceBObj = localVoices.find((v) => v.id === blendVoiceB);

      const newVoice: Voice = {
        id: res.blended_profile.id,
        name: res.blended_profile.name,
        engine_id: res.blended_profile.engine_id || 'qwen3-tts',
        language: res.blended_profile.language || voiceAObj?.language || 'en-US',
        gender: (res.blended_profile.gender as any) || voiceAObj?.gender || 'neutral',
        sample_rate_hz: 24000,
        tags: ['blended', 'hybrid', 'reference-conditioned', 'cross-lingual'],
        description:
          blendDescription.trim() ||
          `Hybrid blend: ${voiceAObj?.name || 'Voice A'} (${((1 - blendWeightB) * 100).toFixed(0)}%) + ${
            voiceBObj?.name || 'Voice B'
          } (${(blendWeightB * 100).toFixed(0)}%)`,
        similarity_score: Math.max(res.cosine_similarity_to_a, res.cosine_similarity_to_b),
      };

      setLocalVoices((prev) => [newVoice, ...prev.filter((v) => v.id !== newVoice.id)]);
      onVoiceCreated?.(newVoice);
      manualVoiceOverrideRef.current = true;
      setSelectedVoiceId(newVoice.id);
      setBlendResultMetrics({
        simA: res.cosine_similarity_to_a,
        simB: res.cosine_similarity_to_b,
      });
      setBlendStatus(`Successfully blended voice "${newVoice.name}"!`);
      setTimeout(() => {
        setShowBlendModal(false);
        setBlendName('');
        setBlendDescription('');
        setBlendStatus(null);
        setBlendResultMetrics(null);
      }, 1500);
    } catch (err: any) {
      setBlendStatus(`Voice blending failed: ${err.message || err}`);
    } finally {
      setIsBlending(false);
    }
  };

  const handleExportPersona = async (voiceId: string, voiceName?: string) => {
    try {
      const bundle = await api.exportPersona(voiceId);
      const jsonStr = JSON.stringify(bundle, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const filename = personaFilename(
        bundle.profile?.name || voiceName,
        bundle.profile?.id || voiceId
      );
      downloadBlob(blob, filename);
      flashToast(`Exported persona as ${filename}`);
    } catch (err: any) {
      flashToast(`Persona export failed: ${err.message || err}`, true);
    }
  };

  const handleImportPersonaFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      const imported = await api.importPersona(bundle);
      const newVoice: Voice = {
        id: imported.id,
        name: imported.name,
        engine_id: imported.engine_id || 'qwen3-tts',
        language: imported.language || 'en-US',
        gender: imported.gender || 'neutral',
        sample_rate_hz: 24000,
        tags: ['imported', 'persona-bundle'],
        description: imported.description || 'Imported .voxpersona bundle',
      };
      setLocalVoices((prev) => [newVoice, ...prev.filter((v) => v.id !== newVoice.id)]);
      onVoiceCreated?.(newVoice);
      manualVoiceOverrideRef.current = true;
      setSelectedVoiceId(newVoice.id);
      flashToast(`Successfully imported voice persona: ${imported.name}`);
    } catch (err: any) {
      flashToast(`Import failed: ${err.message || err}`, true);
    } finally {
      if (e.target) e.target.value = '';
    }
  };

  const handleLoadDemoSample = async (type: 'broadcaster' | 'dispatcher') => {
    try {
      setCloneError(null);
      setPreviewError(null);
      clearCleanState();
      const demo = await AudioProcessor.createDemoReferenceSample(type);
      if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
      setRecordedAudioUrl(URL.createObjectURL(demo.wavBlob));
      armCloneReferenceDetection();
      setCloneAudioBase64(demo.wavBase64);
      assessReferenceClip(demo.wavBase64);
      setAudioQuality(demo.metrics);
      // Only suggest a name from the demo when the user has not typed one —
      // loading a reference clip must not silently replace their choice.
      if (!cloneName.trim()) setCloneName(demo.name);
      setCalibrationTranscriptSynced(false);
      setCloneTranscript(demo.transcript);
      setCloneFileName(`${demo.name} (Enhanced 24kHz Reference WAV)`);
      setCloneMode('upload');
    } catch (err) {
      console.error(err);
    }
  };

  const getEngineBadge = (engineId: string) => {
    const labels: Record<string, string> = {
      'edge-tts': 'Cloud relay',
      'piper-tts': 'Piper ONNX',
      kokoro: 'Kokoro 82M',
      'openai-router': 'API router',
      'qwen3-tts': 'VoxForge Studio',
      'mock-tts': 'Test tone',
    };
    const label = labels[engineId] || getEngineDisplayName(engineId);
    return (
      <span className="inline-flex items-center gap-1.5 text-2xs text-content-secondary px-2 py-0.5 rounded-md bg-elevated border border-line">
        {engineId === 'edge-tts' && <span className="w-1.5 h-1.5 rounded-full bg-success" />}
        <span>{label}</span>
      </span>
    );
  };

  const openCloneModalClean = () => {
    const preferredLang =
      selectedLanguageCode && selectedLanguageCode !== 'AUTO'
        ? selectedLanguageCode
        : selectedVoice?.language || 'AUTO';
    cloneDetectionAbortRef.current?.abort();
    cloneDetectionAbortRef.current = null;
    cloneDetectionSeqRef.current += 1;
    autoDetectedLanguageRef.current = null;
    autoDetectionAttemptRef.current = null;
    setDetectedCloneLanguage(null);
    setCloneDetectNotice(null);
    setIsDetectingCloneLanguage(false);
    setCloneLanguage(preferredLang);
    cloneLanguageRef.current = preferredLang;
    setCalibrationScriptIdx(0);
    setCalibrationTranscriptSynced(false);
    if (calibrationTranscriptSyncedRef.current || isBuiltInCalibrationScript(cloneTranscriptRef.current)) {
      setCloneTranscript('');
      cloneTranscriptRef.current = '';
      setShowCloneTranscriptEditor(false);
    }
    setShowCloneModal(true);
  };

  const cudaGpu = hardware?.hardware_profile?.gpus?.find((g) => g.has_cuda);
  // Trust the live sidecar's reported device: a sidecar already running on a
  // GPU is proof that a CUDA-enabled PyTorch is available, even if the runtime
  // probe picked a different Python interpreter.
  const sidecarOnGpu = Boolean(
    neuralRunning &&
      neuralReady &&
      neuralSidecar?.device &&
      !['cpu', 'unknown'].includes(String(neuralSidecar.device).toLowerCase())
  );
  const sidecarCpuOnCudaGpu = Boolean(
    cudaGpu &&
      neuralRunning &&
      neuralReady &&
      String(neuralSidecar?.device || '').toLowerCase() === 'cpu'
  );
  const sidecarCpuFallback = Boolean(
    sidecarCpuOnCudaGpu && neuralSidecar?.device_fallback
  );
  const cpuOnlyOnCudaGpu = Boolean(
    cudaGpu &&
      !sidecarOnGpu &&
      ((runtimeStatus?.python_packages?.torch &&
        runtimeStatus?.python_packages?.cuda_torch === false) ||
        sidecarCpuOnCudaGpu)
  );

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden bg-app relative">
      {showVoiceRoster && (
        <div
          className="fixed inset-0 z-30 bg-ink-1000/80 backdrop-blur-sm md:hidden"
          onClick={() => setShowVoiceRoster(false)}
          aria-hidden
        />
      )}

      <input
        ref={personaFileInputRef}
        type="file"
        accept=".voxpersona,.json"
        onChange={handleImportPersonaFile}
        className="hidden"
      />

      <VoiceRoster
        showMobileDrawer={showVoiceRoster}
        onCloseMobileDrawer={() => setShowVoiceRoster(false)}
        filteredVoices={filteredVoices}
        selectedVoiceId={selectedVoiceId}
        onSelectVoice={handleSelectVoice}
        onDeleteCustomVoice={handleDeleteCustomVoice}
        onOpenClone={openCloneModalClean}
        onOpenDesign={() => setShowDesignModal(true)}
        onOpenBlend={() => setShowBlendModal(true)}
        onTriggerImport={() => personaFileInputRef.current?.click()}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        rosterFilter={voiceRosterFilter}
        onRosterFilterChange={setVoiceRosterFilter}
        langFilter={effectiveVoiceLangFilter}
        onLangFilterChange={setVoiceLangFilter}
        availableLanguageOptions={voiceLanguageOptions}
        modelFilter={effectiveVoiceModelFilter}
        onModelFilterChange={setVoiceModelFilter}
        installedModels={installedVoiceModels}
        onClearFilters={handleClearVoiceFilters}
        totalVoiceCount={totalDirectoryVoiceCount}
        clonedVoiceCount={clonedVoiceCount}
        runtimeStatusLoaded={runtimeStatus !== null}
        runtimeStatusError={runtimeStatusError}
        sortBy={voiceSortBy}
        onSortByChange={setVoiceSortBy}
        favoriteVoiceIds={favoriteVoiceIds}
        favoriteVoiceCount={favoriteVoiceCount}
        onToggleFavoriteVoice={(voiceId) => dispatch(toggleFavoriteVoice(voiceId))}
        simpleMode={isSimpleMode}
      />

      {/* Synthesis Playground */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
        {/* Clean Single-Row Studio Header */}
        <div className="shrink-0 px-3 sm:px-5 py-2.5 border-b border-line bg-surface flex flex-wrap items-center justify-between gap-2 relative z-20">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setShowVoiceRoster(true)}
              className="vf-btn h-8 px-2.5 md:hidden shrink-0"
              aria-label="Browse voices"
            >
              <Mic className="w-3.5 h-3.5 text-content" />
              <span>Voices</span>
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-base font-semibold text-content tracking-tight truncate">
                  {selectedVoice?.name || 'Selected Voice'}
                </h1>
                {selectedVoice && (
                  <button
                    type="button"
                    onClick={() => dispatch(toggleFavoriteVoice(selectedVoice.id))}
                    aria-pressed={favoriteVoiceIds.includes(selectedVoice.id)}
                    aria-label={
                      favoriteVoiceIds.includes(selectedVoice.id)
                        ? `Remove ${selectedVoice.name} from favorites`
                        : `Add ${selectedVoice.name} to favorites`
                    }
                    title={
                      favoriteVoiceIds.includes(selectedVoice.id)
                        ? 'Remove current voice from favorites'
                        : 'Add current voice to favorites'
                    }
                    className={`vf-icon-btn w-7 h-7 shrink-0 ${
                      favoriteVoiceIds.includes(selectedVoice.id)
                        ? 'text-brand'
                        : 'text-content-muted hover:text-brand'
                    }`}
                  >
                    <Star
                      className="w-3.5 h-3.5"
                      fill={favoriteVoiceIds.includes(selectedVoice.id) ? 'currentColor' : 'none'}
                      aria-hidden
                    />
                  </button>
                )}
                {selectedVoice && selectedVoice.engine_id !== 'edge-tts' && getEngineBadge(selectedVoice.engine_id)}
              </div>
              <div className="flex items-center gap-2 text-2xs text-content-muted font-mono vf-tnum mt-0.5">
                <span>{languageLabel(selectedVoice?.language)} · {selectedVoice?.sample_rate_hz} Hz</span>
                {!isSimpleMode && selectedVoice && ENGINE_REFERENCE_MAP[selectedVoice.engine_id] && (() => {
                  const fit = assessEngineSystemFit(selectedVoice.engine_id, hardware, runtimeStatus);
                  return (
                    <button
                      type="button"
                      onClick={() => setShowEngineGuide((v) => !v)}
                      className="inline-flex items-center gap-1 text-content-secondary hover:text-content transition-colors"
                      title="View engine specifications, docs, and system compatibility"
                    >
                      <span>·</span>
                      <span className="text-success font-medium">{fit.label}</span>
                      {showEngineGuide ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    </button>
                  );
                })()}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
            <button
              type="button"
              onClick={openCloneModalClean}
              className="vf-btn h-8 px-2.5 md:hidden"
              title="Open Voice Cloning Studio"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>Clone</span>
            </button>

            {/* TTS / Voice Changer Switch */}
            <div className="vf-segment" role="tablist" aria-label="Studio mode">
              <button
                type="button"
                role="tab"
                aria-selected={studioPlaygroundMode === 'tts'}
                onClick={() => setStudioPlaygroundMode('tts')}
                className={`vf-segment-item h-7 ${studioPlaygroundMode === 'tts' ? 'is-active' : ''}`}
              >
                <Activity className="w-3.5 h-3.5" />
                <span>Text to speech</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioPlaygroundMode === 'sts'}
                onClick={() => setStudioPlaygroundMode('sts')}
                title="Convert an existing recording into this voice (speech-to-speech)"
                className={`vf-segment-item h-7 ${studioPlaygroundMode === 'sts' ? 'is-active' : ''}`}
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>Voice changer</span>
              </button>
            </div>

            {!isSimpleMode && (
              <VoiceLabToolsMenu
                open={showToolsMenu}
                toolsMenuRef={toolsMenuRef}
                selectedVoice={selectedVoice}
                isRefining={isRefining}
                showStartSidecar={
                  !neuralRunning &&
                  !neuralStarting &&
                  Boolean(runtimeStatus?.python_packages.omnivoice)
                }
                sidecarStarting={runtimeActionBusy === 'start-omnivoice'}
                runtimeActionBusy={runtimeActionBusy}
                onToggleOpen={() => setShowToolsMenu((v) => !v)}
                onClose={() => setShowToolsMenu(false)}
                onOpenPronunciation={() => setShowPronunciationModal(true)}
                onOpenManuscript={() => setShowManuscriptModal(true)}
                onOpenBatch={() => setShowBatchModal(true)}
                onUploadPreset={() => presetFileInputRef.current?.click()}
                onExportPersona={handleExportPersona}
                onRefineVoice={() => refineFileInputRef.current?.click()}
                onOpenTips={() => setShowTipsModal(true)}
                onStartSidecar={() => handleStartSidecarQuick('omnivoice', 9000)}
              />
            )}

            {isSimpleMode ? (
              takes.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setInspectorTab('takes');
                    setShowInspector((v) => (inspectorTab === 'takes' ? !v : true));
                  }}
                  className={`vf-btn h-8 ${
                    showInspector && inspectorTab === 'takes'
                      ? 'bg-elevated text-content border-line-strong'
                      : ''
                  }`}
                  title="Show recent generated takes"
                >
                  <History className="w-3.5 h-3.5 text-content" />
                  <span className="vf-tnum">Takes ({takes.length})</span>
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => setShowInspector((v) => !v)}
                className={`vf-btn h-8 ${showInspector ? 'bg-elevated text-content border-line-strong' : ''}`}
                title="Toggle Voice Tuning & Takes Inspector"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-content" />
                <span className="hidden sm:inline">Inspector</span>
                {takes.length > 0 && (
                  <span className="text-2xs font-mono text-content vf-tnum">({takes.length})</span>
                )}
              </button>
            )}
          </div>

          <input
            ref={presetFileInputRef}
            type="file"
            accept=".json,.voxpreset"
            onChange={handlePresetFileInputChange}
            className="hidden"
          />
          <input
            ref={refineFileInputRef}
            type="file"
            accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleRefineVoice(file);
            }}
          />
        </div>

        {!isSimpleMode && showEngineGuide && selectedVoice && (
          <VoiceEngineGuideDrawer
            engineId={selectedVoice.engine_id}
            hardware={hardware}
            runtimeStatus={runtimeStatus}
            onClose={() => setShowEngineGuide(false)}
          />
        )}

        {/* Main 2-Pane Split: Center Script Stage + Right Tuning/Takes Inspector */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div className="flex-1 p-4 lg:p-5 overflow-y-auto vf-scroll">
            <div className="w-full max-w-4xl mx-auto space-y-3.5">
              {refineStatus && (
                <div
                  role={refineStatus.startsWith('Refinement failed') ? 'alert' : 'status'}
                  className={`p-2 rounded-lg bg-well border text-2xs font-mono ${
                    refineStatus.startsWith('Refinement failed')
                      ? 'border-danger/30 text-danger'
                      : 'border-line text-content-secondary'
                  }`}
                >
                  {refineStatus}
                </div>
              )}

          {studioPlaygroundMode === 'sts' ? (
            <div className="p-4 sm:p-5 rounded-md bg-surface border border-line space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="p-1.5 rounded bg-elevated text-content border border-line shrink-0">
                    <ArrowRightLeft className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-content">
                      Voice Changer (Speech-to-Speech)
                    </h3>
                    <p className="text-xs text-content-secondary mt-0.5 truncate">
                      Record or upload speech to convert into <strong>{selectedVoice?.name || 'Selected Voice'}</strong>.
                    </p>
                  </div>
                </div>
                <span className="vf-chip font-mono shrink-0">Server conversion</span>
              </div>

              {/* Step 1: Input Audio */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                {/* Microphone Recording Card */}
                <div className="p-4 rounded-md bg-well border border-line flex flex-col justify-between gap-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content flex items-center gap-1.5">
                      <Mic className="w-3.5 h-3.5 text-content-muted" />
                      <span>Microphone Input</span>
                    </span>
                    {stsIsRecording && (
                      <span className="flex items-center gap-1.5 text-danger text-xs font-mono font-semibold vf-tnum">
                        <span className="w-2 h-2 rounded-full bg-danger" />
                        <span>00:{stsRecordingDuration.toString().padStart(2, '0')}</span>
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-center py-1.5">
                    {stsIsRecording ? (
                      <button
                        type="button"
                        onClick={handleStopStsRecording}
                        className="vf-btn vf-tint-danger h-8 px-4 text-xs"
                      >
                        <Square className="w-3.5 h-3.5 fill-current" />
                        <span>Stop Recording</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleStartStsRecording}
                        className="vf-btn vf-btn-primary h-8 px-4 text-xs"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        <span>Record Microphone</span>
                      </button>
                    )}
                  </div>

                  <p className="text-2xs text-content-muted text-center">
                    Audio is transcribed, then re-voiced in the target voice.
                  </p>
                </div>

                {/* File Upload Card */}
                <div className="p-4 rounded-md bg-well border border-line flex flex-col justify-between gap-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content flex items-center gap-1.5">
                      <Upload className="w-3.5 h-3.5 text-content-muted" />
                      <span>Audio File Input</span>
                    </span>
                    <span className="text-2xs text-content-muted font-mono">WAV, MP3, OGG, M4A, WEBM</span>
                  </div>

                  <div className="flex items-center justify-center py-1.5">
                    <button
                      type="button"
                      onClick={() => stsFileInputRef.current?.click()}
                      className="vf-btn h-8 px-4 text-xs"
                    >
                      <FileUp className="w-3.5 h-3.5 text-content-secondary" />
                      <span>Select Audio File</span>
                    </button>
                    <input
                      ref={stsFileInputRef}
                      type="file"
                      accept="audio/*"
                      onChange={handleStsFileUpload}
                      className="hidden"
                    />
                  </div>

                  <p className="text-2xs text-content-muted text-center font-mono truncate">
                    {stsIsPreparing
                      ? 'Decoding audio for conversion…'
                      : stsInputFileName || 'No input audio loaded yet'}
                  </p>
                </div>
              </div>

              {/* Input Audio Preview Deck */}
              {stsAudioUrl && (
                <div className="space-y-1.5">
                  <audio ref={stsAudioRef} src={stsAudioUrl} className="hidden" preload="metadata" />
                  <StudioAudioDeck
                    audioElement={stsAudioRef.current}
                    src={stsAudioUrl}
                    label={stsInputFileName || 'Source recording'}
                    meta="Source input"
                    compact
                  />
                </div>
              )}

              {/* Controls: Speed & Tempo */}
              <div className="p-3.5 bg-well rounded-md border border-line grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                <StudioFader
                  label="Playback speed"
                  min={0.6}
                  max={1.8}
                  step={0.05}
                  defaultValue={1.0}
                  value={stsSpeed}
                  onChange={setStsSpeed}
                  valueDisplay={`${stsSpeed.toFixed(2)}x`}
                />

                <div className="flex items-center sm:justify-end">
                  <StudioSwitch
                    checked={stsPreserveTempo}
                    onChange={setStsPreserveTempo}
                    label="Match source pacing (approx.)"
                    description="Estimates speed from source duration; pauses are not copied"
                    size="sm"
                  />
                </div>
              </div>

              {/* Action Button */}
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => void handleConvertVoice()}
                  disabled={!stsInputBase64 || stsIsPreparing || stsIsRecording || stsIsConverting}
                  className="vf-btn vf-btn-primary h-9 px-5 text-xs disabled:opacity-50"
                >
                  {stsIsPreparing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Preparing audio…</span>
                    </>
                  ) : stsIsConverting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Converting voice…</span>
                    </>
                  ) : (
                    <>
                      <ArrowRightLeft className="w-4 h-4" />
                      <span>Convert voice to {selectedVoice?.name || 'Target Voice'}</span>
                    </>
                  )}
                </button>
                {stsIsConverting && (
                  <button
                    type="button"
                    onClick={handleCancelSts}
                    className="vf-btn vf-tint-danger h-9 px-4 text-xs"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>Cancel</span>
                  </button>
                )}
              </div>
              {stsError && (
                <div className="p-3 rounded-md bg-danger/10 border border-danger/30 text-danger text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
                      <div className="min-w-0 space-y-1">
                        <p className="break-words whitespace-pre-wrap select-text">{stsError}</p>
                        {/transcri|whisper|no local model|asr/i.test(stsError) && (
                          <p className="text-content-secondary break-words">
                            Voice Changer transcribes the source first. Start the neural sidecar
                            from Tools, or configure a Whisper backend, then try again.
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setStsError(null)}
                      aria-label="Dismiss error"
                      className="text-danger/70 hover:text-danger p-1 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {stsConvertedUrl && (
                <div className="pt-2 border-t border-line space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="vf-label block">Converted Output Monitor</span>
                    <span className="text-2xs text-content-muted font-mono">
                      Saved to Takes · playback and WAV download in deck below
                    </span>
                  </div>
                  <AudioVisualizer audioElement={audioRef.current} isPlaying={isPlaying} />
                </div>
              )}
            </div>
          ) : (
            <>

          {presetUploadStatus && (
            <div
              role={presetUploadStatus.error ? 'alert' : 'status'}
              className={`p-3 rounded-lg bg-well border text-xs font-mono flex items-center justify-between animate-in fade-in duration-150 ${
                presetUploadStatus.error
                  ? 'border-danger/30 text-danger'
                  : 'border-line text-content-secondary'
              }`}
            >
              <div className="flex items-center space-x-2">
                {presetUploadStatus.error ? (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-content-secondary shrink-0" />
                )}
                <span>{presetUploadStatus.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setPresetUploadStatus(null)}
                className="text-content-muted hover:text-content"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {runtimeActionInfo && (
            <div className="p-3 rounded-lg bg-well border border-line text-content-secondary text-xs flex items-center justify-between">
              <span>{runtimeActionInfo}</span>
              <button
                type="button"
                onClick={() => setRuntimeActionInfo(null)}
                className="text-content-muted hover:text-content p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Contextual Engine Diagnostics & Actions */}
          {selectedVoice?.engine_id === 'piper-tts' && (() => {
            const voiceId = selectedVoice.id;
            const catalogModelId = resolvePiperCatalogModelId(voiceId);
            const modelInstalled = isPiperVoiceInstalled(voiceId, runtimeStatus);
            const cliReady = Boolean(runtimeStatus?.piper_cli_available);
            return (
              <div className="p-3.5 rounded-lg bg-well border border-line flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-start space-x-3">
                  <Layers className="w-4 h-4 text-content flex-shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-content">
                      Piper ONNX Local Engine — {cliReady && modelInstalled ? 'Ready Offline' : 'Setup Required'}
                    </div>
                      <p className="text-content-secondary text-2xs mt-0.5">
                      {!cliReady && !modelInstalled
                        ? `Requires Piper CLI runtime and '${catalogModelId}' weights.`
                        : !cliReady
                        ? `Voice weights found, but Piper CLI runtime is not installed on this machine.`
                        : !modelInstalled
                        ? `Requires '${catalogModelId}' ONNX weights to synthesize speech locally.`
                        : `Local Piper binary and '${catalogModelId}' weights detected cleanly.`}
                    </p>
                  </div>
                </div>
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  {!cliReady && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallRuntimeQuick('piper')}
                      className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'install-piper' ? 'Installing Piper...' : 'Install Native Piper (No Python)'}
                    </button>
                  )}
                  {!modelInstalled && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallModelQuick(catalogModelId)}
                      className="px-2.5 py-1 rounded bg-elevated hover:bg-elevated text-content border border-line font-semibold text-2xs transition-colors"
                    >
                      {runtimeActionBusy === `model-${catalogModelId}` ? 'Downloading...' : `Download ${voiceId}`}
                    </button>
                  )}
                  {onNavigateTab && (
                    <button
                      type="button"
                      onClick={() => onNavigateTab('catalog')}
                      className="vf-btn h-7 px-2.5 text-2xs"
                    >
                      Model Catalog
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {selectedVoice?.engine_id === 'kokoro' && (
            <div
              className={`p-3.5 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
                runtimeStatus?.kokoro_sidecar.running
                  ? 'bg-well border-line'
                  : 'bg-elevated border-line'
              }`}
            >
              <div className="flex items-start space-x-3">
                <Layers className="w-4 h-4 text-content-secondary flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-content-secondary">
                    Kokoro-82M Neural Engine —{' '}
                    {runtimeStatus?.kokoro_sidecar.running ? 'Sidecar Running (:8880)' : 'Local Runtime Required'}
                  </div>
                    <p className="text-content-secondary text-2xs mt-0.5">
                    {runtimeStatus?.kokoro_sidecar.running
                      ? 'Connected to Kokoro inference server at http://127.0.0.1:8880.'
                      : 'Kokoro voices require the Kokoro Python package & sidecar server on port 8880 (no silent mock beep fallback).'}
                  </p>
                </div>
              </div>
              {!runtimeStatus?.kokoro_sidecar.running && (
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  {runtimeStatus?.python_packages.kokoro ? (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleStartSidecarQuick('kokoro', 8880)}
                      className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'start-kokoro' ? 'Starting...' : 'Start Kokoro Sidecar'}
                    </button>
                  ) : runtimeStatus?.python_available && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallRuntimeQuick('kokoro')}
                      className="vf-btn h-7 px-2.5 text-2xs"
                    >
                      {runtimeActionBusy === 'install-kokoro' ? 'Installing...' : 'Install Kokoro Runtime'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const aria = localVoices.find((v) => v.id === 'en-US-AriaNeural');
                      if (aria) {
                        manualVoiceOverrideRef.current = true;
                        setSelectedVoiceId(aria.id);
                      }
                    }}
                    className="vf-btn h-7 px-2.5 text-2xs"
                  >
                    Switch to Aria (Edge-TTS)
                  </button>
                </div>
              )}
            </div>
          )}

          {selectedVoice?.engine_id === 'openai-router' && (
            <div className="p-4 rounded-md bg-well border border-line space-y-3.5 text-xs">
              <div className="flex items-center justify-between border-b border-line pb-2">
                <div className="flex items-center gap-2 text-content-secondary font-semibold">
                  <Key className="w-4 h-4" />
                  <span>External Router Platform &amp; Credentials</span>
                </div>
                <span className="text-2xs font-mono text-content-muted">Browser override</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Router Provider
                  </label>
                  <StudioSelect
                    aria-label="Router Provider"
                    value={routerProvider}
                    onChange={(v) => handleProviderChange(v as 'openrouter' | 'openai' | 'groq' | 'together' | 'custom')}
                    options={[
                      { value: 'openrouter', label: 'OpenRouter (openrouter.ai)' },
                      { value: 'openai', label: 'OpenAI Direct (api.openai.com)' },
                      { value: 'groq', label: 'Groq Cloud (api.groq.com)' },
                      { value: 'together', label: 'Together AI (together.xyz)' },
                      { value: 'custom', label: 'Custom Server / Local URL' },
                    ]}
                    searchable={false}
                  />
                </div>

                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Model ID (optional with server env)
                  </label>
                  <input
                    type="text"
                    value={routerModelInput}
                    onChange={(e) => setRouterModelInput(e.target.value)}
                    placeholder="e.g. openai/tts-1, tts-1"
                    className="vf-input w-full h-8 px-2.5 text-xs font-mono"
                  />
                </div>
              </div>

              {routerProvider === 'custom' && (
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Custom Base URL
                  </label>
                  <input
                    type="text"
                    value={routerCustomUrl}
                    onChange={(e) => setRouterCustomUrl(e.target.value)}
                    placeholder="e.g. http://localhost:8000/v1 or https://my-proxy/v1"
                    className="vf-input w-full h-8 px-2.5 text-xs font-mono"
                  />
                </div>
              )}

              <div>
                <label className="block text-2xs font-mono text-content-secondary mb-1">
                  API Key / Bearer Token (optional if set on server)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    placeholder={
                      routerProvider === 'openrouter'
                        ? 'sk-or-v1-...'
                        : routerProvider === 'openai'
                        ? 'sk-proj-...'
                        : routerProvider === 'groq'
                        ? 'gsk_...'
                        : 'Enter provider API key...'
                    }
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    className="vf-input flex-1 h-8 px-3 text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleSaveRouterConfig}
                    className="vf-btn h-8 px-3 text-2xs"
                  >
                    {keySaved ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-success" />
                        <span>Saved</span>
                      </>
                    ) : (
                      <span>Save override</span>
                    )}
                  </button>
                  {apiKeyInput && (
                    <button
                      type="button"
                      onClick={handleClearRouterKey}
                      className="vf-btn h-8 px-2.5 text-2xs"
                      title="Remove saved router key from browser localStorage"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <p className="mt-1 text-2xs text-content-muted font-mono">
                  Saved in browser localStorage only when you click Save override — avoid shared machines.
                </p>
              </div>

              {!hasLocalRouterOverride && (
                <div className="p-2 rounded bg-surface border border-line text-content-secondary text-2xs font-mono">
                  Requests forward to server router settings (<code className="text-content">--router-url</code> / <code className="text-content">VOXFORGE_ROUTER_API_KEY</code>) unless overridden above.
                </div>
              )}
            </div>
          )}

          {selectedVoice?.engine_id === 'mock-tts' && (
            <div className="p-3 rounded-lg bg-well border border-line flex flex-wrap items-center justify-between gap-2 text-xs text-content-secondary">
              <div className="flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-content flex-shrink-0" />
                <span>
                  <strong>Calibration Test Tone Generator:</strong> Emits a 440 Hz mathematical sine tone for latency/DSP testing (not human speech).
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const aria = localVoices.find((v) => v.id === 'en-US-AriaNeural');
                  if (aria) {
                    manualVoiceOverrideRef.current = true;
                    setSelectedVoiceId(aria.id);
                  }
                }}
                className="px-2.5 py-1 rounded bg-elevated hover:bg-elevated text-content border border-line text-2xs font-semibold"
              >
                Switch to Human Voice (Aria)
              </button>
            </div>
          )}

          <div className="space-y-3">
            {/* Compact 1-Line Multilingual & Sample Bar (hidden in Essentials layout) */}
            {!isSimpleMode && (
              <LanguageDialectBar
                selectedLanguageCode={selectedLanguageCode}
                onSelectLanguage={handleSelectLanguageCode}
                detectedLang={detectedLang}
                autoMatchVoice={autoMatchVoice}
                onToggleAutoMatchVoice={(checked) => {
                  setAutoMatchVoice(checked);
                  if (checked) {
                    manualVoiceOverrideRef.current = false;
                  }
                }}
                isClonedVoiceSelected={Boolean(selectedVoice && isCustomVoice(selectedVoice))}
                onLoadSample={handleLoadVoiceSample}
                selectedVoiceLanguage={selectedVoice?.language}
              />
            )}

            {/* Slim Dialect / Script Mismatch Strip (only shown when mismatched) */}
            {(detectedLang.isRomanizedDialect || (!isCustomVoice(selectedVoice) && detectedLang.suggestedVoiceId && !selectedVoice?.id.startsWith(detectedLang.code.split('-')[0]))) && (
              <div className="px-3 py-2 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-sm shrink-0">{detectedLang.flag}</span>
                  <span className="font-medium text-content truncate">
                    {detectedLang.isRomanizedDialect
                      ? `${detectedLang.name} (Romanized)`
                      : `${detectedLang.name} detected`}
                  </span>
                  <span className="text-2xs text-content-muted hidden sm:inline truncate">
                    {detectedLang.isRomanizedDialect
                      ? '— convert to native script for best prosody'
                      : `— switch to ${detectedLang.name} voice?`}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {detectedLang.isRomanizedDialect && (
                    <>
                      <button
                        type="button"
                        onClick={handleTransliteratePrompt}
                        className="vf-btn h-7 text-2xs"
                        title="Transliterate Romanized dialect directly into native script"
                      >
                        <ArrowRightLeft className="w-3 h-3" />
                        <span>Transliterate</span>
                      </button>
                      <div className="px-2 h-7 rounded border border-line bg-ink-900 flex items-center">
                        <StudioSwitch
                          checked={autoTransliterateOnSynth}
                          onChange={setAutoTransliterateOnSynth}
                          size="sm"
                          label="Auto"
                          aria-label="Auto transliterate on synthesis"
                        />
                      </div>
                    </>
                  )}

                  {detectedLang.suggestedVoiceId && selectedVoice?.id !== detectedLang.suggestedVoiceId && (
                    <button
                      type="button"
                      onClick={handleSwitchToSuggestedVoice}
                      className="vf-btn vf-btn-primary h-7 text-2xs"
                      title={`Switch to recommended ${detectedLang.name} voice`}
                    >
                      <span>Switch Voice</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Malayalam Voice + English Text Routing Notice */}
            {!detectedLang.isRomanizedDialect &&
              (selectedVoice?.id.startsWith('ml-IN-') ||
                (selectedVoice?.language || '').toLowerCase().startsWith('ml')) &&
              /[A-Za-z]/.test(text) &&
              !/[\u0D00-\u0D7F]/.test(text) && (
                <div className="px-3 py-2 rounded-lg bg-elevated border border-line text-content-secondary text-2xs flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Malayalam voice with English text — click <strong>Sample</strong> for മലയാളം or route English cleanly:
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const targetId =
                        selectedVoice?.gender === 'male'
                          ? 'en-IN-PrabhatNeural'
                          : 'en-IN-NeerjaExpressiveNeural';
                      const match =
                        localVoices.find((v) => v.id === targetId) ||
                        localVoices.find((v) => v.id === 'en-US-AriaNeural');
                      if (match) {
                        handleSelectVoice(match);
                      }
                    }}
                    className="vf-btn h-7 text-2xs border-line text-content-secondary"
                  >
                    Use Indian English
                  </button>
                </div>
              )}

            {/* Transliteration Toast Alert */}
            {transliterateToast && (
              <div className="p-2 rounded-lg bg-well border border-line text-content text-xs font-mono flex items-center gap-2">
                <Check className="w-3.5 h-3.5 shrink-0 text-success" />
                <span>{transliterateToast}</span>
              </div>
            )}

            {/* In-app toast (replaces blocking window.alert) */}
            {labToast && (
              <div
                role="status"
                aria-live="polite"
                className={`p-2 rounded-lg border text-xs font-mono flex items-center gap-2 ${
                  labToast.isError
                    ? 'bg-danger/10 border-danger/30 text-danger'
                    : 'bg-well border-line text-content'
                }`}
              >
                {labToast.isError ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-danger" />
                ) : (
                  <Check className="w-3.5 h-3.5 shrink-0 text-success" />
                )}
                <span>{labToast.text}</span>
              </div>
            )}

            {/* Unified Quality & Resource Advisor (1 focused actionable upgrade at a time) */}
            {(() => {
              const voiceLowRes =
                selectedVoice &&
                (selectedVoice.id.toLowerCase().includes('x_low') ||
                  selectedVoice.id.toLowerCase().endsWith('-low'));
              const mlHasDashOrBareNum =
                /[\u0D00-\u0D7F]/.test(text) &&
                (/[—–]/.test(text) ||
                  /(^|[.!?।;\n]\s*)(?:[1-9]|ഒന്ന്|രണ്ട്|മൂന്ന്|നാല്|അഞ്ച്|ആറ്|ഏഴ്)\s*[.)—–-]+/.test(text));
              const isIndicPrompt = /^(ml|hi|ta|te|kn|bn|mr|gu|pa|or|as)\b/i.test(detectedLang.code);

              if (selectedVoice?.engine_id === 'qwen3-tts' && cpuOnlyOnCudaGpu) {
                return (
                  <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-content-secondary min-w-0">
                      <AlertTriangle className="w-4 h-4 text-content shrink-0" />
                      <span>
                        {sidecarCpuFallback ? (
                          <>
                            <strong className="text-content">Neural sidecar fell back to CPU</strong> while {cudaGpu?.name} is present
                            {neuralSidecar?.device_fallback_reason ? ` — ${neuralSidecar.device_fallback_reason}` : ''}. Short clips still work on CPU; restart the engine or re-run Runtime Setup to retry the GPU.
                          </>
                        ) : sidecarCpuOnCudaGpu ? (
                          <>
                            <strong className="text-content">Neural sidecar running on CPU</strong> while {cudaGpu?.name} is present
                            {neuralSidecar?.torch_version ? ` (PyTorch ${neuralSidecar.torch_version})` : ''} — restart the engine to use the GPU, or re-run Runtime Setup if CUDA wheels are missing.
                          </>
                        ) : (
                          <>
                            <strong className="text-content">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — re-run Runtime Setup so the managed CUDA environment powers cloning (~10× faster).
                          </>
                        )}
                        {neuralSidecar?.python_executable ? (
                          <>
                            {' '}
                            Sidecar Python: <span className="font-mono">{neuralSidecar.python_executable}</span>.
                            {runtimeStatus?.python_executable &&
                              runtimeStatus.python_executable.toLowerCase() !==
                                neuralSidecar.python_executable.toLowerCase() && (
                                <>
                                  {' '}
                                  Host Python: <span className="font-mono">{runtimeStatus.python_executable}</span>.
                                </>
                              )}
                          </>
                        ) : (
                          runtimeStatus?.python_executable && (
                            <>
                              {' '}
                              Host Python: <span className="font-mono">{runtimeStatus.python_executable}</span>.
                            </>
                          )
                        )}
                      </span>
                    </div>
                    {sidecarCpuFallback ? (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => void runStartSidecarQuick('omnivoice', 9000, true, true)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>{runtimeActionBusy === 'start-omnivoice' ? 'Restarting…' : 'Restart Engine'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn h-7 text-2xs shrink-0"
                        >
                          <span>Runtime Setup</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => dispatch(setWizardOpen(true))}
                        className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                      >
                        <span>Enable GPU CUDA</span>
                      </button>
                    )}
                  </div>
                );
              }

              if (selectedVoice?.engine_id === 'qwen3-tts' && runtimeStatus) {
                const canStartIndic = Boolean(isIndicPrompt && runtimeStatus?.python_packages?.indicf5);
                const canStartOmni = Boolean(runtimeStatus?.python_packages?.omnivoice);
                const backendLabel = neuralBackendLabel || getEngineBackendDisplayName(neuralSidecar?.backend);
                const deviceName = neuralDeviceDetail ? ` (${neuralDeviceDetail})` : '';
                if (neuralStarting) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Loader2 className="w-4 h-4 text-content shrink-0 animate-spin" />
                        <span>
                          <strong className="text-content">Neural sidecar loading…</strong>{' '}
                          OmniVoice weights are loading into memory. This can take several minutes on CPU — synthesis will use it automatically when ready.
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={runtimeActionBusy !== null}
                        onClick={() => refreshRuntimeStatus()}
                        className="vf-btn h-7 text-2xs shrink-0"
                      >
                        <span>Refresh status</span>
                      </button>
                    </div>
                  );
                }
                if (neuralRunning && neuralReady && neuralSidecar?.cloning_capable === false) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <AlertTriangle className="w-4 h-4 text-content shrink-0" />
                        <span>
                          <strong className="text-content">Sidecar ready ({backendLabel}{deviceName})</strong>{' '}
                          but this backend does not support neural voice cloning. Start OmniVoice for cloned profiles.
                        </span>
                      </div>
                      {canStartOmni ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Use OmniVoice (:9000)</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Setup Neural Runtime</span>
                        </button>
                      )}
                    </div>
                  );
                }
                if (neuralRunning && neuralReady) {
                  return (
                    <div className="px-3.5 py-2 rounded-lg bg-well border border-line text-2xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                        <span>
                          <strong className="text-content">Neural sidecar ready:</strong>{' '}
                          {backendLabel}{deviceName} · neural cloning active for this voice.
                        </span>
                      </div>
                      {runtimeActionInfo && (
                        <span className="font-mono text-content-muted truncate max-w-[260px]" title={runtimeActionInfo}>
                          {runtimeActionInfo}
                        </span>
                      )}
                    </div>
                  );
                }
                if (neuralRunning && !neuralReady) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-danger/10 border border-danger/30 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <AlertTriangle className="w-4 h-4 text-danger shrink-0" />
                        <span>
                          <strong className="text-content">Sidecar running, backend failed to load:</strong>{' '}
                          {neuralSidecar?.error || 'no speech backend is ready.'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {neuralSidecar?.log_path && (
                          <span className="font-mono text-2xs text-content-muted hidden md:inline max-w-[220px] truncate" title={neuralSidecar.log_path}>
                            log: {neuralSidecar.log_path}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => refreshRuntimeStatus()}
                          className="vf-btn h-7 text-2xs shrink-0"
                        >
                          <span>Recheck</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Runtime Setup</span>
                        </button>
                      </div>
                    </div>
                  );
                }
                if (!neuralRunning) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-md bg-elevated border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Radio className="w-4 h-4 text-caution shrink-0" />
                        <span>
                          <strong className="text-content">Sidecar offline:</strong>{' '}
                          {canStartOmni
                            ? 'OmniVoice is installed but the sidecar is not running. Start it to enable neural cloning (Tone Match requires explicit opt-in).'
                            : canStartIndic
                            ? 'start IndicF5 (:9000) for studio Indic cloning accuracy.'
                            : 'install OmniVoice / IndicF5 in Runtime Setup for neural cloning; offline Tone Match requires explicit opt-in.'}
                        </span>
                      </div>
                      {canStartOmni ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>{runtimeActionBusy === 'start-omnivoice' ? 'Starting…' : 'Start OmniVoice (:9000)'}</span>
                        </button>
                      ) : canStartIndic ? (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('indicf5', 9000)}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Start IndicF5 (:9000)</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                        >
                          <span>Setup Neural Runtime</span>
                        </button>
                      )}
                    </div>
                  );
                }
                return null;
              }

              if (voiceLowRes) {
                const upgradeCandidate = localVoices.find(
                  (v) =>
                    v.engine_id !== 'mock-tts' &&
                    !v.id.toLowerCase().includes('x_low') &&
                    !v.id.toLowerCase().endsWith('-low') &&
                    (v.language || '').split('-')[0] === (selectedVoice.language || '').split('-')[0]
                ) || localVoices.find((v) => v.id === 'en-US-AriaNeural');
                return (
                  <div className="px-3.5 py-2.5 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-content-secondary min-w-0">
                      <Gauge className="w-4 h-4 text-content shrink-0" />
                      <span>
                        <strong className="text-content">Compact edge voice selected</strong> — switch to a Medium/Neural voice for richer natural articulation.
                      </span>
                    </div>
                    {upgradeCandidate && (
                      <button
                        type="button"
                        onClick={() => handleSelectVoice(upgradeCandidate)}
                        className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                      >
                        <span>Upgrade to {upgradeCandidate.name.split(' ')[0]}</span>
                      </button>
                    )}
                  </div>
                );
              }

              if (isCustomVoice(selectedVoice) && refinementSteps < 16) {
                return (
                  <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <span className="text-content-secondary">
                      <strong className="text-content">Fast preview steps ({refinementSteps}):</strong> raise to 32 steps (OmniVoice default) for cleanest vocal clarity.
                    </span>
                    <button
                      type="button"
                      onClick={() => setRefinementSteps(32)}
                      className="vf-btn h-7 text-2xs border-line text-content shrink-0"
                    >
                      Set 32 Steps
                    </button>
                  </div>
                );
              }

              if (mlHasDashOrBareNum) {
                return (
                  <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs flex flex-wrap items-center justify-between gap-2">
                    <span className="text-content-secondary">
                      <strong className="text-content">Indic phrasing tip:</strong> convert em-dashes and bare list digits into ordinals for clearer Malayalam rhythm.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const ordMap = ['ഒന്നാമത്തെ', 'രണ്ടാമത്തെ', 'മൂന്നാമത്തെ', 'നാലാമത്തെ', 'അഞ്ചാമത്തെ', 'ആറാമത്തെ', 'ഏഴാമത്തെ', 'എട്ടാമത്തെ', 'ഒൻപതാമത്തെ'];
                        const wordIdx: Record<string, number> = {
                          'ഒന്ന്': 0, 'ഒന്നു': 0, 'രണ്ട്': 1, 'രണ്ടു': 1, 'മൂന്ന്': 2, 'മൂന്നു': 2,
                          'നാല്': 3, 'നാലു': 3, 'അഞ്ച്': 4, 'അഞ്ചു': 4, 'ആറ്': 5, 'ആറു': 5, 'ഏഴ്': 6, 'ഏഴു': 6,
                        };
                        let fixed = text
                          .replace(
                            /(^|[.!?।;\n]\s*)(?:([1-9])|(ഒന്ന്|ഒന്നു|രണ്ട്|രണ്ടു|മൂന്ന്|മൂന്നു|നാല്|നാലു|അഞ്ച്|അഞ്ചു|ആറ്|ആറു|ഏഴ്|ഏഴു))\s*[.)—–-]+\s*/gm,
                            (_m, lead, d, w) => `${lead || ''}${ordMap[d ? Number(d) - 1 : (wordIdx[w] ?? 0)]}, `
                          )
                          .replace(/\s*[—–]+\s*/g, ', ');
                        const chMap: Record<string, string> = {
                          'ഒന്ന്': 'ഒന്നു', 'രണ്ട്': 'രണ്ടു', 'മൂന്ന്': 'മൂന്നു',
                          'നാല്': 'നാലു', 'അഞ്ച്': 'അഞ്ചു', 'ആറ്': 'ആറു', 'ഏഴ്': 'ഏഴു',
                        };
                        fixed = fixed.replace(
                          /(^|[^\u0D00-\u0D7F])(ഒന്ന്|രണ്ട്|മൂന്ന്|നാല്|അഞ്ച്|ആറ്|ഏഴ്)(?=$|[^\u0D00-\u0D7F])/g,
                          (_m, pre, w) => `${pre}${chMap[w] || w}`
                        );
                        setText(fixed);
                        flashToast('Optimized Malayalam phrasing, ordinals & dash pauses.');
                      }}
                      className="vf-btn h-7 text-2xs border-line text-content shrink-0"
                    >
                      Optimize Indic Phrasing
                    </button>
                  </div>
                );
              }
              return null;
            })()}

            {/* Calm, Elevated Script Editor Card */}
            <div className="bg-surface border border-line rounded-lg overflow-hidden flex flex-col focus-within:border-line-strong transition-colors">
              <textarea
                ref={promptTextareaRef}
                aria-label="Text to synthesize"
                dir="auto"
                rows={8}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  savePromptSelection(e.target);
                }}
                onSelect={(e) => savePromptSelection(e.currentTarget)}
                onKeyUp={(e) => savePromptSelection(e.currentTarget)}
                onMouseUp={(e) => savePromptSelection(e.currentTarget)}
                onBlur={(e) => savePromptSelection(e.currentTarget)}
                onKeyDown={(e) => {
                  // Ctrl/Cmd+Enter renders without reaching for the button.
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    if (!isGenerating && text.trim()) void handleGenerate();
                  }
                }}
                className="w-full bg-transparent p-4 sm:p-5 text-content text-base focus:outline-none resize-y leading-relaxed min-h-[210px]"
                placeholder='Type in any language or dialect (English, മലയാളം, Manglish "adipoli machane", हिन्दी, Hinglish "kya haal hai bhai", Tamil, etc.)…'
              />

              {isSimpleMode && (
                <div className="px-4 pb-2 flex justify-end text-2xs font-mono text-content-muted vf-tnum select-none">
                  {text.length} chars · {text.trim().split(/\s+/).filter(Boolean).length} words
                </div>
              )}

              {showEmotionTags && (() => {
                const isOmniVoiceActive =
                  selectedVoice?.engine_id === 'qwen3-tts' &&
                  neuralRunning &&
                  neuralReady &&
                  (neuralBackendLabel || '').toLowerCase().includes('omnivoice');
                const tagDefs: Array<{ tag: string; title: string; omniNative?: boolean; dspOnlyOnOmni?: boolean }> = [
                  { tag: '[whisper]', title: 'Start whisper (or wrap selected text in [whisper]…[/whisper])', omniNative: true },
                  { tag: '[/whisper]', title: 'End whispered span', omniNative: true },
                  { tag: '[laugh]', title: 'Natural laughter (auto-maps to [laughter] on OmniVoice)', omniNative: true },
                  { tag: '[sigh]', title: 'Audible exhale / sigh', omniNative: true },
                  { tag: '[breath]', title: 'Natural breath / inhale', omniNative: true },
                  { tag: '[sniff]', title: 'Soft sniff', omniNative: true },
                  { tag: '[pause:350ms]', title: 'Insert 350 ms silence pause', omniNative: true },
                  { tag: '[chuckle]', title: 'Soft chuckle (maps to [laughter] on OmniVoice)' },
                  { tag: '[gasp]', title: 'Sharp inhale gasp (maps to [breath] on OmniVoice)' },
                  { tag: '[cough]', title: 'Cough (DSP/non-OmniVoice engines only)', dspOnlyOnOmni: true },
                  { tag: '[groan]', title: 'Groan (DSP/non-OmniVoice engines only)', dspOnlyOnOmni: true },
                  { tag: '[clear throat]', title: 'Clear throat (DSP/non-OmniVoice engines only)', dspOnlyOnOmni: true },
                ];
                return (
                  <div className="px-4 py-2 border-t border-line bg-ink-900/60 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs font-mono text-content-muted mr-1">Insert at cursor:</span>
                      {tagDefs.map(({ tag, title, dspOnlyOnOmni }) => {
                        const dimmed = isOmniVoiceActive && dspOnlyOnOmni;
                        return (
                          <button
                            key={tag}
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleInsertTag(tag)}
                            className={`px-2 py-0.5 rounded border text-2xs font-mono transition-colors ${
                              dimmed
                                ? 'bg-well text-content-muted border-line/60 hover:text-content-secondary hover:border-line'
                                : 'bg-elevated hover:bg-elevated text-content-secondary hover:text-content border-line hover:border-line-strong'
                            }`}
                            title={title}
                          >
                            {tag}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-2xs text-content-muted">
                      {isOmniVoiceActive
                        ? 'OmniVoice renders [laugh]/[laughter], [sigh], [breath], [sniff], [whisper]…[/whisper], and [pause:350ms] natively. Select text then click [whisper] to wrap. Dimmed tags are not supported by OmniVoice.'
                        : 'Place cursor anywhere between words or sentences, then click a tag. Select text and click [whisper] to wrap a whispered span.'}
                    </p>
                  </div>
                );
              })()}

              <div className="px-4 py-2.5 border-t border-line bg-ink-900 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5 text-2xs text-content-muted min-w-0">
                  {isSimpleMode && (
                    <>
                      <StudioSelect
                        aria-label="Output language"
                        size="sm"
                        value={selectedLanguageCode}
                        onChange={handleSelectLanguageCode}
                        className="w-[122px]"
                        searchPlaceholder="Search language…"
                        options={ALL_646_LANGUAGES.map((l) => ({
                          value: l.code,
                          label: l.code === 'AUTO' ? 'Auto' : l.name,
                          badge: l.code === 'AUTO' ? undefined : l.code,
                          keywords: `${l.code} ${l.name} ${l.nativeScript || ''}`,
                        }))}
                      />
                      {selectedVoice?.engine_id === 'qwen3-tts' && (
                        <StudioSelect
                          aria-label="Quality preset"
                          size="sm"
                          searchable={false}
                          value={
                            refinementSteps <= 16
                              ? '16'
                              : refinementSteps <= 24
                                ? '24'
                                : '32'
                          }
                          onChange={(val) => setRefinementSteps(Number(val))}
                          className="w-[118px]"
                          options={[
                            { value: '16', label: 'Fast · 16' },
                            { value: '24', label: 'Balanced · 24' },
                            { value: '32', label: 'High · 32' },
                          ]}
                        />
                      )}
                      <button
                        type="button"
                        onClick={handleLoadVoiceSample}
                        className="px-2 py-1 rounded-md text-2xs bg-elevated border border-line text-content-secondary hover:text-content transition-colors"
                        title="Insert a sample sentence in this voice's language"
                      >
                        Sample
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          dispatch(setUiMode('studio'));
                          setShowInspector(true);
                          setInspectorTab('controls');
                        }}
                        className="vf-icon-btn w-7 h-7"
                        aria-label="Open Studio controls"
                        title="Switch to Studio layout for full tuning, mastering, seed, and takes"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                  {!isSimpleMode && (
                    <span className="font-mono vf-tnum">
                      {text.length} chars · {text.trim().split(/\s+/).filter(Boolean).length} words
                    </span>
                  )}
                  {!isSimpleMode && activePresetId && (
                    <span className="text-content truncate max-w-[140px]">
                      · {customPresets.find((p) => p.id === activePresetId)?.name || 'Custom'}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowEmotionTags((v) => !v)}
                    className={`px-2 py-1 rounded-md text-2xs border transition-colors ${
                      showEmotionTags
                        ? 'vf-tint-brand'
                        : 'bg-elevated border-line text-content-secondary hover:text-content'
                    }`}
                  >
                    + Emotion tags
                  </button>
                  {text && (
                    <button
                      type="button"
                      onClick={() => setText('')}
                      className="px-2 py-1 rounded-md text-2xs text-content-muted hover:text-content hover:bg-elevated transition-colors"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {studioPlaygroundMode === 'tts' &&
                  (canGenerate ? (
                    <div className="flex items-center gap-2">
                      {isGenerating && (
                        <button
                          type="button"
                          onClick={handleCancelGenerate}
                          className="vf-btn vf-tint-danger h-8 text-2xs"
                        >
                          <Square className="w-3 h-3 fill-current" />
                          <span>Cancel</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleGenerate()}
                        disabled={isGenerating || !text.trim()}
                        className="vf-btn vf-btn-primary h-8 px-4"
                      >
                        {isGenerating ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span className="vf-tnum">Synthesizing · {synthElapsedSecs}s…</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3.5 h-3.5 fill-current" />
                            <span>Generate Audio</span>
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    <span className="text-2xs text-content">Configure API Key above to generate</span>
                  ))}
              </div>
            </div>
          </div>

          {!isSimpleMode && studioMode && (
            <VoiceMasteringRack
              activeTab={activeStudioTab}
              onTabChange={setActiveStudioTab}
              studioConfig={studioConfig}
              onConfigChange={setStudioConfig}
              onApplyPreset={applyMasteringPreset}
              onSetInstruct={setInstruct}
              humanizeCadence={humanizeCadence}
              onHumanizeCadenceChange={setHumanizeCadence}
              selectedSlangId={selectedSlangId}
              onApplySlangPreset={handleApplySlangPreset}
              customPresets={customPresets}
              activePresetId={activePresetId}
              isDraggingPreset={isDraggingPreset}
              onDraggingPresetChange={setIsDraggingPreset}
              onPresetDrop={handlePresetDrop}
              onOpenPresetBrowser={() => presetFileInputRef.current?.click()}
              newPresetName={newPresetName}
              onNewPresetNameChange={setNewPresetName}
              onSavePreset={handleSaveCurrentPreset}
              onApplyCustomPreset={handleApplyCustomPreset}
              onExportPreset={handleExportPreset}
              onDeletePreset={handleDeletePreset}
            />
          )}

          <div className="space-y-4">
            {slowRenderNotice && (
              <div className="p-3 rounded-lg bg-well border border-line flex flex-wrap items-center justify-between gap-2.5 text-xs font-mono text-content-secondary animate-in fade-in duration-150">
                <div className="flex items-center space-x-2">
                  <Gauge className="w-4 h-4 text-content shrink-0" />
                  <span>
                    Previous take took <strong>{slowRenderNotice.renderTimeSec}s</strong> at {slowRenderNotice.currentSteps} refinement steps. OmniVoice fidelity stabilizes at 32 steps; fewer steps render faster but may sound less stable.
                  </span>
                </div>
                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => {
                      setRefinementSteps(24);
                      setSlowRenderNotice(null);
                    }}
                    className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                  >
                    Use 24 Steps (Faster)
                  </button>
                  <button
                    type="button"
                    onClick={() => setSlowRenderNotice(null)}
                    className="px-2 py-1 rounded bg-elevated text-content-secondary hover:text-content text-xs transition-colors"
                  >
                    Keep {slowRenderNotice.currentSteps}
                  </button>
                </div>
              </div>
            )}

            {synthError && (
              <div className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-center justify-between animate-in fade-in duration-150">
                <div className="flex items-center space-x-2">
                  <AlertTriangle className="w-4 h-4 text-danger shrink-0" />
                  <span>{synthError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setSynthError(null)}
                  className="text-danger/70 hover:text-danger p-1"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {synthNotice && !synthError && (
              <div className="p-3 rounded-lg bg-well border border-line text-content-secondary text-xs flex items-center justify-between">
                <span>{synthNotice}</span>
                <button
                  type="button"
                  onClick={() => setSynthNotice(null)}
                  className="text-content-muted hover:text-content p-1"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {studioPlaygroundMode === 'tts' && !canGenerate && (
                <div className="p-4 rounded-lg bg-well border border-line flex items-start space-x-3 text-xs text-content-secondary font-mono">
                  <AlertTriangle className="w-5 h-5 text-content shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-content">Generate Audio Hidden: Router Setup Required</div>
                      <div className="text-2xs text-content-secondary mt-1 leading-relaxed">
                      This voice routes through an external API. Add your working API key and exact Model ID in the configuration panel above to unlock audio generation.
                    </div>
                  </div>
                </div>
            )}

          {!audioUrl && takes.length === 0 && (
            <div className="px-3 py-2 rounded-md border border-line bg-well flex flex-wrap items-center justify-between gap-2 text-2xs text-content-muted">
              <span>
                Write text above and click <strong className="text-content-secondary">Generate Audio</strong> or press{' '}
                <kbd className="px-1 py-0.5 rounded border border-line bg-surface font-mono">Ctrl</kbd>+
                <kbd className="px-1 py-0.5 rounded border border-line bg-surface font-mono">Enter</kbd>.
              </span>
              <span className="font-mono">Standby</span>
            </div>
          )}

          {audioUrl && (
            <div className="space-y-4">
              <AudioVisualizer
                audioElement={audioRef.current}
                isPlaying={isPlaying}
              />

              {signalError && (
                <div
                  role="alert"
                  className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-start justify-between gap-3"
                >
                  <span>{signalError}</span>
                  <button
                    type="button"
                    onClick={() => setSignalError(null)}
                    aria-label="Dismiss audio diagnostics error"
                    className="text-danger hover:text-content shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {signalReport && activeSignalTakeId === (activeTakeId || 'active') && (
                <div className="rounded-lg bg-well border border-line divide-y divide-line vf-enter">
                  <div className="flex items-center justify-between px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className={`w-4 h-4 ${signalReport.is_clean ? 'text-success' : 'text-content'}`} />
                      <span className="text-xs font-semibold text-content">
                        Signal health diagnostic report
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`vf-chip font-mono ${
                          signalReport.is_clean ? 'vf-chip-success' : 'vf-tint-danger'
                        }`}
                      >
                        {signalReport.is_clean
                          ? 'Clean signal'
                          : `${signalReport.warnings_count} anomalies`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSignalReport(null)}
                        aria-label="Close diagnostic report"
                        className="text-content-muted hover:text-content p-1"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-line text-2xs font-mono vf-tnum bg-surface/60">
                    <div className="px-3.5 py-2">
                      <span className="text-content-muted font-sans block">Peak level</span>
                      <span className="text-content font-semibold">{signalReport.metrics.peak_dbfs.toFixed(1)} dBFS</span>
                    </div>
                    <div className="px-3.5 py-2">
                      <span className="text-content-muted font-sans block">RMS energy</span>
                      <span className="text-content font-semibold">{signalReport.metrics.rms_dbfs.toFixed(1)} dBFS</span>
                    </div>
                    <div className="px-3.5 py-2">
                      <span className="text-content-muted font-sans block">Est. SNR</span>
                      <span className="text-content font-semibold">{signalReport.metrics.snr_estimate_db.toFixed(1)} dB</span>
                    </div>
                    <div className="px-3.5 py-2">
                      <span className="text-content-muted font-sans block">Duration / rate</span>
                      <span className="text-content font-semibold">{signalReport.metrics.duration_seconds.toFixed(2)}s @ {signalReport.metrics.sample_rate / 1000} kHz</span>
                    </div>
                  </div>

                  {signalReport.anomalies.length > 0 ? (
                    <div className="p-2.5 space-y-1.5 max-h-36 overflow-y-auto">
                      {signalReport.anomalies.map((anomaly: any, idx: number) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between p-2 rounded bg-surface border border-line text-2xs"
                        >
                          <div className="flex items-center space-x-2">
                            <span className={`px-1.5 py-0.5 rounded text-2xs font-mono font-semibold ${
                              anomaly.severity === 'Critical'
                                ? 'bg-danger/10 text-danger border border-danger/30'
                                : 'bg-elevated text-content border border-line'
                            }`}>
                              {anomaly.kind}
                            </span>
                              <span className="text-content-secondary">{anomaly.message}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              if (audioRef.current) {
                                audioRef.current.currentTime = anomaly.timestamp_seconds;
                                audioRef.current.play().catch((e) => console.warn('Audio playback failed', e));
                              }
                            }}
                            className="px-2 py-0.5 rounded text-2xs font-mono bg-elevated hover:bg-line text-content-secondary hover:text-content border border-line transition-colors"
                          >
                            Seek {anomaly.timestamp_seconds.toFixed(2)}s
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="px-3.5 py-2 text-2xs text-content-secondary font-mono">
                      No clipping runs, prolonged silence holes, or sudden level jumps detected.
                    </p>
                  )}
                </div>
              )}

              {verificationError && (
                <div className="p-3 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-center justify-between animate-in fade-in duration-200">
                  <div className="flex items-center space-x-2">
                    <AlertTriangle className="w-4 h-4 text-danger shrink-0" />
                    <span>{verificationError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setVerificationError(null)}
                    className="text-danger hover:text-danger transition-colors"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {verificationResult && (
                <div className="p-4 rounded-lg bg-surface border border-line space-y-3 animate-in fade-in duration-200">
                  <div className="flex items-center justify-between border-b border-line pb-2.5">
                    <div className="flex items-center space-x-2.5">
                      <div className={`p-1.5 rounded-lg ${verificationResult.is_match ? 'bg-elevated text-content border border-line' : 'bg-elevated text-content'}`}>
                        <CheckCircle2 className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-content tracking-wider font-mono flex items-center gap-2">
                          <span>Biometric Voice Match Audit</span>
                          <span className={`px-2 py-0.5 rounded text-2xs font-bold tracking-wider ${
                            verificationResult.confidence_rating === 'high'
                              ? 'bg-elevated text-content border border-line'
                              : verificationResult.confidence_rating === 'medium'
                              ? 'bg-elevated text-content border border-line'
                              : 'bg-danger/10 text-danger border border-danger/30'
                          }`}>
                            {verificationResult.confidence_rating} Confidence
                          </span>
                        </div>
                          <div className="text-2xs text-content-secondary">
                          Aggregate Forensic Match: <span className="text-content font-bold font-mono">{verificationResult.overall_biometric_score.toFixed(1)}%</span>
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setVerificationResult(null)}
                      className="text-content-muted hover:text-content-secondary transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                      <div className="p-2.5 bg-app rounded-lg border border-line">
                      <div className="text-2xs text-content-muted font-mono">Acoustic Match</div>
                      <div className="text-sm font-bold text-content font-mono mt-0.5">
                        {(verificationResult.embedding_similarity * 100).toFixed(1)}%
                      </div>
                        <div className="text-2xs text-content-secondary">Feature cosine (inspection)</div>
                    </div>

                      <div className="p-2.5 bg-app rounded-lg border border-line">
                        <div className="text-2xs text-content-muted font-mono">Fundamental Pitch</div>
                      <div className="text-sm font-bold text-content font-mono mt-0.5">
                        {verificationResult.pitch_match_percent.toFixed(1)}%
                      </div>
                        <div className="text-2xs text-content-secondary">
                        {verificationResult.test_f0_hz.toFixed(0)} Hz vs {verificationResult.reference_f0_hz.toFixed(0)} Hz
                      </div>
                    </div>

                      <div className="p-2.5 bg-app rounded-lg border border-line">
                        <div className="text-2xs text-content-muted font-mono">Vocal Formants</div>
                      <div className="text-sm font-bold text-content font-mono mt-0.5">
                        {verificationResult.formant_match_percent.toFixed(1)}%
                      </div>
                        <div className="text-2xs text-content-secondary">F1/F2 Resonances</div>
                    </div>

                      <div className="p-2.5 bg-app rounded-lg border border-line">
                        <div className="text-2xs text-content-muted font-mono">Cadence & Rhythm</div>
                      <div className="text-sm font-bold text-content font-mono mt-0.5">
                        {verificationResult.cadence_match_percent.toFixed(1)}%
                      </div>
                        <div className="text-2xs text-content-secondary">Energy Dynamics</div>
                    </div>
                  </div>

                  {verificationResult.recommendations && verificationResult.recommendations.length > 0 && (
                    <div className="p-2.5 rounded-lg bg-app border border-line space-y-1">
                      <div className="text-2xs font-mono font-semibold text-content tracking-wider">
                        Acoustic Calibrations & Recommendations:
                      </div>
                        <ul className="text-2xs text-content-secondary space-y-1 list-disc pl-4">
                        {verificationResult.recommendations.map((rec, idx) => (
                          <li key={idx}>{rec}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Synchronized Teleprompter */}
              {spokenPrompt && (
                <div className="p-4 rounded-md bg-surface border border-line space-y-3">
                  <div className="flex items-center justify-between border-b border-line pb-2.5">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-block rounded-full h-2 w-2 ${
                          isPlaying ? 'bg-brand' : 'bg-content-muted'
                        }`}
                      />
                      <span className="text-xs font-semibold text-content flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-content-muted" />
                        <span>Synchronized Teleprompter</span>
                      </span>
                    </div>
                      <div className="flex items-center space-x-3 text-2xs font-mono text-content-secondary">
                      <span className="text-content font-bold">
                        {teleprompterCurrentTime.toFixed(1)}s
                      </span>
                      <span>/</span>
                      <span>{teleprompterDuration > 0 ? `${teleprompterDuration.toFixed(1)}s` : '--'}</span>
                        <span className="hidden sm:inline text-2xs text-content-muted border border-line px-1.5 py-0.5 rounded">
                        Click word to seek
                      </span>
                      {spokenPromptAdjustments.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowPromptDiff((v) => !v)}
                          className="text-2xs font-mono border border-line bg-elevated text-content px-1.5 py-0.5 rounded hover:bg-elevated"
                          title="The spoken text differs from what you typed"
                          aria-expanded={showPromptDiff}
                        >
                          Adjusted for speech · {showPromptDiff ? 'hide original' : 'see original'}
                        </button>
                      )}
                    </div>
                  </div>

                  {showPromptDiff && spokenPromptAdjustments.length > 0 && (
                    <div className="rounded-lg border border-line bg-app p-3 space-y-2 text-2xs font-mono">
                      <div className="text-content-muted">
                        Applied: {spokenPromptAdjustments.join(' · ')}
                      </div>
                      <div>
                        <div className="text-content-muted mb-1">You typed</div>
                        <p className="text-content-secondary whitespace-pre-wrap leading-relaxed max-h-24 overflow-y-auto">
                          {sourcePrompt ?? '(unknown)'}
                        </p>
                      </div>
                      <div>
                        <div className="text-content-muted mb-1">Actually spoken</div>
                        <p className="text-content whitespace-pre-wrap leading-relaxed max-h-24 overflow-y-auto">
                          {spokenPrompt}
                        </p>
                      </div>
                    </div>
                  )}

                    <div className="flex flex-wrap gap-1.5 p-3 rounded-md bg-well border border-line max-h-48 overflow-y-auto leading-relaxed select-none vf-scroll">
                    {(() => {
                      const tokens = tokenizeTeleprompterPrompt(spokenPrompt);
                      const weights = tokens.map((tok) => {
                        if (isParalinguisticTagToken(tok)) return 1.5; // cue tag has light duration
                        const cleanLen = tok.replace(/[.,!?;:—–"']/g, '').length;
                        const punctPause = /[.!?]$/.test(tok) ? 4.5 : /[,;:]$/.test(tok) ? 2.5 : 0;
                        return Math.max(1.5, cleanLen) + 2 + punctPause;
                      });
                      const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
                      let acc = 0;
                      const spans = tokens.map((word, idx) => {
                        const startRatio = acc / totalWeight;
                        acc += weights[idx];
                        const endRatio = acc / totalWeight;
                        return { word, idx, startRatio, endRatio };
                      });
                      const activeIdx =
                        teleprompterDuration > 0
                          ? spans.findIndex(
                              (s) =>
                                teleprompterProgress >= s.startRatio &&
                                teleprompterProgress <= s.endRatio
                            )
                          : -1;

                      return spans.map(({ word, idx, startRatio }) => {
                        const isPast = isPlaying && activeIdx >= 0 && idx < activeIdx;
                        const isCurrent = isPlaying && idx === activeIdx;
                        const isTag = isParalinguisticTagToken(word);

                        return (
                          <button
                            key={`${word}-${idx}`}
                            type="button"
                            onClick={() => {
                              if (audioRef.current && teleprompterDuration > 0) {
                                const targetTime = startRatio * teleprompterDuration;
                                audioRef.current.currentTime = targetTime;
                                if (audioRef.current.paused) {
                                  audioRef.current.play().catch((e) => console.warn('Audio playback failed', e));
                                }
                              }
                            }}
                            className={`px-1.5 py-0.5 rounded transition-colors duration-100 text-left ${
                              isTag ? 'text-2xs font-mono border border-line/80 bg-surface-2 ' : 'text-sm '
                            }${
                              isCurrent
                                ? 'bg-brand text-ink-1000 font-semibold border-brand'
                                : isPast
                                ? 'text-content font-medium hover:underline'
                                : isTag
                                ? 'text-content-muted hover:text-content hover:bg-elevated'
                                : 'text-content-secondary hover:text-content hover:bg-elevated'
                            }`}
                            title={`Jump to "${word}" (${(startRatio * teleprompterDuration).toFixed(1)}s)`}
                          >
                            {word}
                          </button>
                        );
                      });
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}

          </div>
        </>
      )}
          </div>
        </div>

      {/* Mobile/Tablet backdrop for Inspector */}
      {showInspector && (!isSimpleMode || inspectorTab === 'takes') && (
        <div
          className="fixed inset-0 z-30 bg-ink-1000/75 backdrop-blur-sm xl:hidden"
          onClick={() => setShowInspector(false)}
          aria-hidden
        />
      )}

      {/* Right Studio Inspector: Controls & Takes */}
      {showInspector && (!isSimpleMode || inspectorTab === 'takes') && (
        <aside className="fixed inset-y-0 right-0 z-40 w-full sm:w-[min(320px,90vw)] shadow-elev2 xl:static xl:z-auto xl:w-[288px] xl:shadow-none shrink-0 border-l border-line bg-surface flex flex-col min-h-0 select-none">
          <div className="h-10 px-2.5 border-b border-line flex items-center justify-between gap-2 shrink-0 bg-ink-900">
            <div className={`vf-segment flex-1 ${isSimpleMode ? 'grid grid-cols-1' : 'grid grid-cols-2'}`} role="tablist" aria-label="Inspector">
              {!isSimpleMode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'controls'}
                  onClick={() => setInspectorTab('controls')}
                  className={`vf-segment-item justify-center ${inspectorTab === 'controls' ? 'is-active' : ''}`}
                >
                  Tuning
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === 'takes'}
                onClick={() => setInspectorTab('takes')}
                className={`vf-segment-item justify-center vf-tnum ${inspectorTab === 'takes' ? 'is-active' : ''}`}
              >
                Takes ({takes.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowInspector(false)}
              className="vf-icon-btn w-6 h-6 xl:hidden"
              aria-label="Close inspector"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {inspectorTab === 'controls' && !isSimpleMode ? (
            (() => {
              const sidecarCaps =
                selectedVoice?.engine_id === 'qwen3-tts'
                  ? getSidecarBackendCapabilities(neuralBackendLabel)
                  : null;
              return (
            <div className="flex-1 overflow-y-auto p-3.5 space-y-4 vf-scroll">
              {/* Delivery / Style */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="vf-label">Delivery style</span>
                  {instruct && (
                    <button
                      type="button"
                      onClick={() => setInstruct('')}
                      className="text-2xs text-content-muted hover:text-content font-mono"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <input
                  type="text"
                  aria-label="Delivery instruct / prosody steering"
                  value={instruct}
                  onChange={(e) => setInstruct(e.target.value)}
                  placeholder="e.g. female, british accent, whisper"
                  disabled={Boolean(sidecarCaps && !sidecarCaps.supportsInstruct)}
                  className="vf-input text-xs h-8 disabled:opacity-50"
                />
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: 'Close-Mic Intimate', val: 'low pitch, whisper' },
                    { label: 'Whisper', val: 'whisper' },
                    { label: 'Urgent', val: 'high pitch' },
                    { label: 'Cheerful', val: 'high pitch, young adult' },
                    { label: 'Storyteller', val: 'middle-aged' },
                    { label: 'Broadcast', val: 'moderate pitch' },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={Boolean(sidecarCaps && !sidecarCaps.supportsInstruct)}
                      onClick={() => setInstruct(preset.val)}
                      className="px-2 py-0.5 rounded-md text-2xs bg-ink-900 hover:bg-elevated text-content-secondary hover:text-content border border-line transition-colors disabled:opacity-40 disabled:pointer-events-none"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <p className="text-2xs text-content-muted leading-snug">
                  {sidecarCaps
                    ? sidecarCaps.instructNote ||
                      'OmniVoice voice controls: male/female, child/teenager/young adult/middle-aged/elderly, low/moderate/high pitch, whisper, or an accent.'
                    : 'Applies local DSP delivery polish (whisper, intimate, urgent, broadcast).'}
                </p>
              </div>

              {/* Rate & Pitch */}
              <div className="space-y-3 pt-4 border-t border-line">
                <span className="vf-label block">Cadence &amp; Pitch</span>
                <div className={sidecarCaps && !sidecarCaps.supportsSpeed ? 'opacity-50' : ''}>
                  <StudioFader
                    label="Speaking rate"
                    min={0.5}
                    max={2.0}
                    step={0.05}
                    defaultValue={1.0}
                    value={speed}
                    onChange={setSpeed}
                    valueDisplay={`${speed.toFixed(2)}x`}
                    compact
                  />
                  {sidecarCaps?.speedNote && (
                    <p className="text-2xs text-content-muted mt-1">{sidecarCaps.speedNote}</p>
                  )}
                </div>
                <StudioFader
                  label="Pitch shift"
                  min={-12}
                  max={12}
                  step={0.5}
                  defaultValue={0}
                  value={pitch}
                  onChange={setPitch}
                  valueDisplay={`${pitch > 0 ? `+${pitch}` : pitch} st`}
                  compact
                />
              </div>

              {/* Quality & Seed */}
              <div className="space-y-3 pt-4 border-t border-line">
                <span className="vf-label block">Audio Format &amp; Advanced</span>
                {sidecarCaps && sidecarCaps.supportsNumStep ? (
                  <div>
                    <StudioFader
                      label="Refinement steps"
                      min={sidecarCaps.backend === 'voxcpm' ? 4 : 8}
                      max={sidecarCaps.numStepMax}
                      step={sidecarCaps.backend === 'voxcpm' ? 2 : 4}
                      defaultValue={Math.min(24, sidecarCaps.numStepMax)}
                      value={Math.min(refinementSteps, sidecarCaps.numStepMax)}
                      onChange={setRefinementSteps}
                      valueDisplay={`${Math.min(refinementSteps, sidecarCaps.numStepMax)} steps`}
                      compact
                    />
                    {sidecarCaps.numStepNote && (
                      <p className="text-2xs text-content-muted mt-1">{sidecarCaps.numStepNote}</p>
                    )}
                  </div>
                ) : (
                  sidecarCaps?.numStepNote && (
                    <p className="text-2xs text-content-muted">{sidecarCaps.numStepNote}</p>
                  )
                )}
                <div className="grid grid-cols-3 gap-0.5 bg-ink-900 p-0.5 rounded-md border border-line">
                  {[
                    { bits: 16, label: '16-bit' },
                    { bits: 24, label: '24-bit' },
                    { bits: 32, label: '32-Float' },
                  ].map((p) => (
                    <button
                      key={p.bits}
                      type="button"
                      onClick={() => setAudioPrecision(p.bits as 16 | 24 | 32)}
                      className={`py-1 rounded text-2xs transition-colors ${
                        audioPrecision === p.bits
                          ? 'bg-elevated text-content font-medium'
                          : 'text-content-muted hover:text-content-secondary'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                {selectedVoice?.engine_id === 'qwen3-tts' ? (
                  <div className="flex items-center justify-between h-8 px-2.5 rounded-lg border border-line bg-ink-900 text-xs">
                    <span className="text-content-muted">Seed</span>
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-content vf-tnum">
                        {pinnedSeed ?? activeSeed}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPinnedSeed(pinnedSeed ? null : activeSeed)}
                        className={`p-1 rounded hover:bg-elevated ${
                          pinnedSeed ? 'text-content' : 'text-content-muted'
                        }`}
                        title={pinnedSeed ? 'Unlock seed' : 'Lock deterministic seed'}
                      >
                        {pinnedSeed ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                      </button>
                      {!pinnedSeed && (
                        <button
                          type="button"
                          onClick={() => setActiveSeed(Math.floor(Math.random() * 899999) + 100000)}
                          className="p-1 rounded text-content-muted hover:text-content hover:bg-elevated"
                          title="Roll new random seed"
                        >
                          <Dice5 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="text-2xs text-content-muted leading-snug">
                    Deterministic seed applies to Studio / neural voices.
                  </p>
                )}
              </div>

              {/* Neural Synthesis Options (only forwarded to Studio / sidecar engine) */}
              {sidecarCaps ? (
                <div className="space-y-2.5 pt-4 border-t border-line">
                  <span className="vf-label block">Neural Engine Options</span>
                  <div className="space-y-2 text-2xs">
                    <div className={sidecarCaps.supportsSplitSentences ? '' : 'opacity-50'}>
                      <StudioSwitch
                        checked={splitSentences}
                        onChange={setSplitSentences}
                        label="Split long text into sentences"
                        size="sm"
                      />
                      {!sidecarCaps.supportsSplitSentences && (
                        <p className="text-2xs text-content-muted mt-1">
                          Sentence splitting is used by OmniVoice and IndicF5.
                        </p>
                      )}
                    </div>
                    <div className={splitSentences && sidecarCaps.supportsSplitSentences ? '' : 'opacity-40 pointer-events-none'}>
                      <StudioFader
                        label="Sentence pause"
                        min={0}
                        max={1000}
                        step={20}
                        defaultValue={180}
                        value={sentencePauseMs}
                        onChange={setSentencePauseMs}
                        valueDisplay={`${sentencePauseMs} ms`}
                        compact
                      />
                    </div>
                    <StudioSwitch
                      checked={preprocessPrompt}
                      onChange={setPreprocessPrompt}
                      label="Preprocess reference prompt"
                      size="sm"
                    />
                    <StudioSwitch
                      checked={isolateVocals}
                      onChange={setIsolateVocals}
                      label="Remove background music from reference"
                      size="sm"
                    />
                    <div className="text-2xs text-content-muted leading-snug">
                      Off by default — turn on if your voice sample has music or noise (requires local music separator add-on).
                    </div>
                    {isolateVocals && runtimeStatus && !runtimeStatus.python_packages?.demucs && (
                      <div className="text-2xs text-content-muted leading-snug">
                        Music separator add-on is not installed yet — your clip will be used as-is.
                      </div>
                    )}
                    <StudioSwitch
                      checked={neuralMastering}
                      onChange={setNeuralMastering}
                      label="Polish final voice sound"
                      size="sm"
                    />
                    <div className="rounded-lg border border-line bg-ink-900 px-2.5 py-2 space-y-1.5">
                      <label className="flex items-start gap-2 cursor-pointer text-2xs">
                        <input
                          type="checkbox"
                          checked={allowToneMatch}
                          onChange={(e) => setAllowToneMatch(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span className="text-content-secondary">
                          <strong className="text-content">Allow online quick fallback when offline engine is unavailable</strong>
                          {' '}(not true voice cloning)
                        </span>
                      </label>
                      {allowToneMatch && (
                        <p role="note" className="pl-5 text-2xs text-content-muted leading-snug">
                          Uses Microsoft&apos;s online voice service plus local sound tuning instead of offline voice cloning. Leave off for true cloning.
                        </p>
                      )}
                    </div>
                    <div className={neuralMastering ? '' : 'opacity-40 pointer-events-none'}>
                      <span className="block text-2xs text-content-muted mb-1">Sound style</span>
                      <StudioSelect
                        aria-label="Sound style"
                        size="sm"
                        searchable={false}
                        value={masteringProfile}
                        onChange={(val) => setMasteringProfile(val as 'broadcast' | 'intimate')}
                        options={[
                          { value: 'broadcast', label: 'Broadcast (clear, full-bodied)' },
                          { value: 'intimate', label: 'Intimate (close-mic, warm)' },
                        ]}
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="pt-4 border-t border-line">
                  <p className="text-2xs text-content-muted leading-snug">
                    Pick a cloned or Studio voice to adjust quality steps, sentence pauses, background-music removal, and sound polish.
                  </p>
                </div>
              )}

              {/* Studio Mastering Toggle */}
              <div className="space-y-2.5 pt-4 border-t border-line">
                <div className="flex items-center justify-between">
                  <span className="vf-label">Voice Enhancer</span>
                  <button
                    type="button"
                    onClick={toggleStudioMode}
                    className={`px-2.5 py-1 rounded-md text-2xs font-medium border transition-colors ${
                      studioMode
                        ? 'vf-tint-brand'
                        : 'bg-ink-900 border-line text-content-secondary hover:text-content'
                    }`}
                  >
                    {studioMode ? 'Sound Polish On' : 'Open Sound Controls'}
                  </button>
                </div>
                <p className="text-2xs text-content-muted leading-relaxed">
                  Optional warmth, clarity, harshness reduction, and subtle room tone controls.
                </p>
              </div>
            </div>
              );
            })()
          ) : (
            <div ref={takesReelRef} className="flex-1 overflow-y-auto p-3 space-y-2 vf-scroll">
              {takes.length === 0 ? (
                <div className="py-12 px-3 text-center space-y-1.5">
                  <History className="w-5 h-5 text-content-muted mx-auto" />
                  <p className="text-xs text-content-secondary">No takes yet</p>
                  <p className="text-2xs text-content-muted">
                    Click Generate Audio below to synthesize your first take.
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between pb-1">
                    <span className="vf-label">History ({takes.length})</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (audioUrl && takes.some((t) => t.audioUrl === audioUrl)) {
                          setAudioUrl(null);
                          setIsPlaying(false);
                          if (audioRef.current) {
                            audioRef.current.pause();
                            audioRef.current.removeAttribute('src');
                            audioRef.current.load();
                          }
                        }
                        takes.forEach((t) => URL.revokeObjectURL(t.audioUrl));
                        setTakes([]);
                        setActiveTakeId(null);
                      }}
                      className="text-2xs font-mono text-content-muted hover:text-danger"
                    >
                      Clear all
                    </button>
                  </div>

                  {takes.map((take) => {
                    const isActive = activeTakeId === take.id;
                    return (
                      <div
                        key={take.id}
                        className={`p-2.5 rounded-lg border transition-colors space-y-2 ${
                          isActive
                            ? 'bg-elevated border-line'
                            : 'bg-ink-900/60 border-line hover:border-line-strong'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-2xs font-mono font-semibold text-content">
                            Take #{take.takeNumber}
                          </span>
                          <span className="text-2xs font-mono text-content-muted">{take.timestamp}</span>
                        </div>
                        <div className="text-xs font-medium text-content truncate">{take.voiceName}</div>
                        {take.backend && (
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`text-2xs font-mono px-1.5 py-0.5 rounded border ${
                                take.backend === 'local-dsp'
                                  ? 'bg-caution/10 text-caution border-caution/30'
                                  : 'bg-elevated text-content-secondary border-line'
                              }`}
                            >
                              {take.backend === 'local-dsp'
                                ? 'Tone Match · non-neural'
                                : `Neural · ${getEngineBackendDisplayName(take.backend)}${take.device ? ` (${String(take.device).toUpperCase()})` : ''}`}
                            </span>
                          </div>
                        )}
                        {take.warnings && take.warnings.length > 0 && (
                          <p
                            className="text-2xs text-content-muted leading-snug line-clamp-2"
                            title={take.warnings.join(' ')}
                          >
                            {take.warnings[0]}
                          </p>
                        )}
                        <p className="text-2xs text-content-secondary line-clamp-2 italic">"{take.text}"</p>
                        <div className="flex items-center justify-between gap-1 pt-1">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTakeId(take.id);
                              setAudioUrl(take.audioUrl);
                              setLastSynthesizedBlob(take.blob);
                              setVerificationResult(null);
                              setVerificationError(null);
                              if (audioRef.current) {
                                audioRef.current.src = take.audioUrl;
                                audioRef.current.play().catch((e) => console.warn('Audio playback failed', e));
                                setIsPlaying(true);
                              }
                            }}
                            className={`vf-btn h-7 text-2xs ${isActive ? 'vf-btn-primary' : ''}`}
                          >
                            <Play className="w-3 h-3 fill-current" />
                            <span>{isActive ? 'Active' : 'Play'}</span>
                          </button>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleCheckAudio(take.blob, take.id)}
                              disabled={isScanningSignal}
                              className="vf-icon-btn w-7 h-7"
                              title="Signal diagnostics"
                            >
                              <ShieldCheck className="w-3.5 h-3.5" />
                            </button>
                            <a
                              href={take.audioUrl}
                              download={takeDownloadFilename(
                                take.takeNumber,
                                take.voiceName,
                                take.voiceId
                              )}
                              className="vf-icon-btn w-7 h-7"
                              title="Download WAV"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </a>
                            <button
                              type="button"
                              onClick={() => {
                                if (activeTakeId === take.id) {
                                  setActiveTakeId(null);
                                  if (audioUrl === take.audioUrl) {
                                    setAudioUrl(null);
                                    setIsPlaying(false);
                                    if (audioRef.current) {
                                      audioRef.current.pause();
                                      audioRef.current.removeAttribute('src');
                                      audioRef.current.load();
                                    }
                                  }
                                }
                                URL.revokeObjectURL(take.audioUrl);
                                setTakes((prev) => prev.filter((t) => t.id !== take.id));
                              }}
                              className="vf-icon-btn w-7 h-7 hover:text-danger"
                              title="Delete take"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </aside>
      )}
      </div>

      {/* Sticky Docked Transport & Output Deck */}
      <div className="shrink-0 border-t border-line bg-surface px-3 sm:px-5 py-2 flex flex-wrap items-center justify-between gap-2.5 z-10">
        <div className="flex items-center gap-2 text-2xs font-mono text-content-muted vf-tnum">
          {isGenerating ? (
            <span className="inline-flex items-center gap-2 text-content">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                Rendering {selectedVoice?.name} · {synthElapsedSecs}s
                {selectedVoice?.engine_id === 'qwen3-tts' && cpuOnlyOnCudaGpu
                  ? sidecarCpuFallback
                    ? ' (CPU fallback)'
                    : ' (CPU)'
                  : ''}
              </span>
            </span>
          ) : (
            <span>
              {selectedVoice?.name} · {selectedVoice?.sample_rate_hz || 24000} Hz · {audioPrecision}-bit
              {selectedVoice?.engine_id === 'qwen3-tts'
                ? neuralRunning && neuralReady
                  ? ` · ${neuralBackendLabel || 'Neural'} Sidecar${neuralDeviceDetail ? ` (${neuralDeviceDetail})` : ''}`
                  : neuralStarting
                  ? ' · Sidecar loading…'
                  : ' · Sidecar offline (fail-closed)'
                : ''}
            </span>
          )}
        </div>

        <audio
          ref={audioRef}
          src={audioUrl || undefined}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => setIsPlaying(false)}
          onTimeUpdate={(e) => {
            const el = e.currentTarget;
            if (el.duration && el.duration > 0) {
              setTeleprompterProgress(el.currentTime / el.duration);
              setTeleprompterCurrentTime(el.currentTime);
              setTeleprompterDuration(el.duration);
            }
          }}
          onLoadedMetadata={(e) => {
            setTeleprompterDuration(e.currentTarget.duration);
          }}
          className="hidden"
        />

        {audioUrl ? (
          <div className="basis-full sm:basis-auto flex-1 flex items-center justify-end min-w-0 sm:min-w-[300px]">
            <StudioAudioDeck
              audioElement={audioRef.current}
              src={audioUrl}
              isPlaying={isPlaying}
              compact
              className="flex-1 max-w-2xl"
              downloadName={voiceOutputFilename(selectedVoice?.name)}
              actions={
                <>
                  {Boolean(
                    selectedVoice?.tags?.includes('cloned') ||
                      selectedVoice?.id?.startsWith('cloned-') ||
                      selectedVoice?.id?.startsWith('qwen3-cloned-') ||
                      (selectedVoice as any)?.is_cloned
                  ) && (
                    <button
                      type="button"
                      onClick={handleVerifyVoice}
                      disabled={isVerifyingVoice}
                      className="vf-btn vf-tint-brand h-7 text-2xs"
                      title="Audit biometric accuracy against reference voice recording"
                    >
                      {isVerifyingVoice ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <CheckCircle2 className="w-3 h-3" />
                      )}
                      <span>{isVerifyingVoice ? 'Auditing…' : 'Audit Match'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      lastSynthesizedBlob &&
                      handleCheckAudio(lastSynthesizedBlob, activeTakeId || 'active')
                    }
                    disabled={!lastSynthesizedBlob || isScanningSignal}
                    className={`vf-btn h-7 text-2xs ${
                      signalReport && activeSignalTakeId === (activeTakeId || 'active')
                        ? signalReport.is_clean
                          ? 'vf-chip-success'
                          : 'vf-tint-danger'
                        : ''
                    }`}
                    title="Run acoustic signal diagnostics (clipping, silence, volume jumps, DC offset)"
                  >
                    {isScanningSignal && activeSignalTakeId === (activeTakeId || 'active') ? (
                      <Loader2 className="w-3 h-3 animate-spin text-content" />
                    ) : (
                      <ShieldCheck className="w-3 h-3" />
                    )}
                    <span>Check Audio</span>
                  </button>
                </>
              }
            />
          </div>
        ) : (
          <div className="text-2xs font-mono text-content-muted hidden sm:block">
            {takes.length > 0 ? `${takes.length} recorded take${takes.length > 1 ? 's' : ''}` : 'Standby · no active take'}
          </div>
        )}
      </div>
    </div>

      {/* Voice Cloning Studio Modal */}
      {showCloneModal && (
        <div
          ref={cloneModalRef}
          tabIndex={-1}
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-md p-4 sm:p-6 overflow-y-auto focus:outline-none"
          role="dialog"
          aria-modal="true"
          aria-label="Voice Cloning Studio"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeCloneModal(false);
          }}
        >
          <div className="bg-surface border border-line-strong rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col shadow-xl animate-in fade-in zoom-in-95 duration-150 overflow-hidden">
            {/* Header: shrink-0 */}
            <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 rounded-lg bg-elevated border border-line text-content-muted">
                  <Mic className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content">Voice Cloning Studio</h3>
                    <p className="text-2xs text-content-secondary">Record or upload a clean voice clip to clone any voice offline.</p>
                </div>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => setShowTipsModal(true)}
                  className="vf-btn h-7 px-2.5 text-2xs font-mono group"
                  title="Reference Audio & 100% Realism Tips"
                >
                <div className="w-3.5 h-3.5 rounded-full bg-elevated border border-line flex items-center justify-center text-2xs font-bold text-content-secondary">
                    i
                  </div>
                  <span>Clone Tips</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeCloneModal(false)}
                  aria-label="Close Voice Cloning Studio"
                  className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Form: flex-1 flex flex-col min-h-0 */}
            <form onSubmit={handleCloneSubmit} className="flex-1 flex flex-col min-h-0">
              {/* Scrollable Body */}
              <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1 vf-scroll">
                {/* Step 1: Identity & Target Language */}
                <div className="bg-well border border-line rounded-lg p-3 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div className="sm:col-span-5">
                      <label htmlFor="vox-clone-name-input" className="block text-2xs font-semibold text-content-secondary mb-1">
                        Voice Name *
                      </label>
                      <input
                        id="vox-clone-name-input"
                        type="text"
                        required
                        value={cloneName}
                        onChange={(e) => setCloneName(e.target.value)}
                        placeholder="e.g. Rachel Nova"
                        className="vf-input w-full h-9 px-3 text-xs"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-2xs font-semibold text-content-secondary mb-1">
                        Voice Profile
                      </label>
                      <div className="grid grid-cols-3 gap-1 h-9 bg-surface border border-line rounded-lg p-0.5">
                        {(['neutral', 'female', 'male'] as const).map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => setCloneGender(g)}
                            className={`rounded-md text-2xs font-medium capitalize transition-colors ${
                              cloneGender === g
                                ? 'bg-elevated text-content font-semibold'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            {g}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sm:col-span-4">
                      <label htmlFor="vox-clone-lang-select" className="block text-2xs font-semibold text-content-secondary mb-1">
                        Language
                      </label>
                      <StudioSelect
                        id="vox-clone-lang-select"
                        aria-label="Reference language"
                        value={cloneLanguage}
                        searchable
                        searchPlaceholder={`Filter ${ALL_646_LANGUAGES.length} languages…`}
                        onChange={(nextLanguage) => {
                          cloneDetectionAbortRef.current?.abort();
                          cloneDetectionAbortRef.current = null;
                          cloneDetectionSeqRef.current += 1;
                          setIsDetectingCloneLanguage(false);
                          setIsServerTranscribing(false);
                          autoDetectedLanguageRef.current = null;
                          autoDetectionAttemptRef.current = null;
                          cloneLanguageRef.current = nextLanguage;
                          setDetectedCloneLanguage(null);
                          setCloneDetectNotice(null);
                          setCloneLanguage(nextLanguage);
                          setCalibrationScriptIdx(0);
                        }}
                        options={ALL_646_LANGUAGES.map((lang): StudioSelectOption<string> => ({
                          value: lang.code,
                          label: lang.name,
                          badge: lang.code,
                        }))}
                      />
                    </div>
                  </div>

                  {isDetectingCloneLanguage && (
                    <div className="flex items-center gap-1.5 text-2xs font-mono text-content" role="status">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span>Detecting language from reference clip…</span>
                    </div>
                  )}

                  {cloneDetectNotice && !isDetectingCloneLanguage && (
                    <div className="flex items-start gap-1.5 text-2xs font-mono text-content-secondary" role="status">
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-content" />
                      <span>{cloneDetectNotice}</span>
                    </div>
                  )}

                  {detectedCloneLanguage && !isDetectingCloneLanguage && (() => {
                    const option = detectedLanguageOption(detectedCloneLanguage.code);
                    const label = option ? `${option.flag} ${option.name}` : detectedCloneLanguage.code;
                    const confidence =
                      typeof detectedCloneLanguage.probability === 'number'
                        ? ` · ${Math.round(detectedCloneLanguage.probability * 100)}% confidence`
                        : '';
                    return (
                      <div className="flex items-center gap-1.5 text-2xs font-mono text-content-secondary" role="status">
                        <CheckCircle2 className="w-3 h-3 shrink-0 text-success" />
                        <span>
                          Detected from clip: {label} ({detectedCloneLanguage.code}){confidence}
                        </span>
                      </div>
                    );
                  })()}

                  {runtimeStatusError && !runtimeStatus && (
                    <div
                      role="alert"
                      className="pt-1.5 border-t border-line/60 text-2xs font-mono text-danger"
                    >
                      Runtime status unavailable: {runtimeStatusError}. Retrying…
                    </div>
                  )}

                  {runtimeStatus?.python_warning && (
                    <div
                      role="alert"
                      className="pt-1.5 border-t border-line/60 text-2xs text-danger space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>{runtimeStatus.python_warning}</span>
                        <button
                          type="button"
                          onClick={() => dispatch(setWizardOpen(true))}
                          className="vf-btn h-6 px-2 text-2xs shrink-0 text-content"
                        >
                          Open Runtime Setup
                        </button>
                      </div>
                    </div>
                  )}

                  {!neuralRunning && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line/60 text-2xs text-content-secondary">
                      <span>
                        {neuralStarting
                          ? 'Sidecar loading OmniVoice weights… neural cloning activates automatically when ready.'
                          : `Sidecar offline · neural cloning unavailable${runtimeStatus?.python_packages.omnivoice ? '; start sidecar for OmniVoice, or opt in to non-neural Tone Match.' : '; enable Tone Match opt-in for Edge-TTS + DSP.'}`}
                      </span>
                      {!neuralStarting && runtimeStatus?.python_packages.omnivoice && (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="vf-btn h-7 px-2.5 text-2xs font-mono shrink-0"
                        >
                          {runtimeActionBusy === 'start-omnivoice' ? 'Starting...' : 'Start Sidecar'}
                        </button>
                      )}
                    </div>
                  )}
                  {neuralRunning && neuralReady && (
                    <div className="pt-1.5 border-t border-line/60 text-2xs text-content-secondary space-y-1">
                      <div className="font-mono">
                        Local voice engine ready: {neuralBackendLabel || getEngineBackendDisplayName(neuralSidecar?.backend)}
                        {neuralDeviceDetail ? ` · ${neuralDeviceDetail}` : ''} · {neuralSidecar?.cloning_capable ? 'voice cloning ready' : 'cloning unsupported by current engine'}
                      </div>
                      {String(neuralSidecar?.device || '').toLowerCase() === 'cpu' && (
                        <p className="text-content-muted">
                          {neuralSidecar?.device_fallback
                            ? 'GPU load failed; running on CPU fallback. '
                            : 'Running on CPU. '}
                          Short clips usually take 15–60s. Pick Fast (16) under Quality options for quicker previews.
                        </p>
                      )}
                    </div>
                  )}
                  {neuralRunning && !neuralReady && neuralSidecar?.error && (() => {
                    const friendly = formatFriendlyCloneError(neuralSidecar.error);
                    if (
                      cloneError &&
                      formatFriendlyCloneError(cloneError).summary === friendly.summary
                    ) {
                      return null;
                    }
                    return (
                      <div className="pt-1.5 border-t border-line/60 text-2xs text-danger space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>{friendly.summary}</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={runtimeActionBusy !== null}
                              onClick={() => void runStartSidecarQuick('omnivoice', 9000, true, true)}
                              className="vf-btn vf-btn-primary h-6 px-2 text-2xs shrink-0"
                            >
                              {runtimeActionBusy === 'start-omnivoice' ? 'Restarting…' : 'Restart Engine'}
                            </button>
                            {friendly.suggestSetup && (
                              <button
                                type="button"
                                onClick={() => dispatch(setWizardOpen(true))}
                                className="vf-btn h-6 px-2 text-2xs shrink-0"
                              >
                                Open Runtime Setup
                              </button>
                            )}
                          </div>
                        </div>
                        {friendly.detail && (
                          <details className="text-content-muted">
                            <summary className="cursor-pointer select-none hover:text-content-secondary">
                              Technical details
                            </summary>
                            <p className="font-mono break-all pt-1">{friendly.detail}</p>
                          </details>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Step 2: Reference Capture */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center bg-ink-900 p-0.5 rounded-lg border border-line text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setCloneMode('record');
                          resetRecording();
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                          cloneMode === 'record'
                            ? 'bg-elevated text-content font-semibold shadow-elev1'
                            : 'text-content-muted hover:text-content'
                        }`}
                      >
                        <Mic className="w-3.5 h-3.5" />
                        <span>Microphone</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCloneMode('upload');
                          resetRecording();
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                          cloneMode === 'upload'
                            ? 'bg-elevated text-content font-semibold shadow-elev1'
                            : 'text-content-muted hover:text-content'
                        }`}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload File</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCloneMode('url');
                          resetRecording();
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                          cloneMode === 'url'
                            ? 'bg-elevated text-content font-semibold shadow-elev1'
                            : 'text-content-muted hover:text-content'
                        }`}
                      >
                        <Globe className="w-3.5 h-3.5" />
                        <span>From URL</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5 text-2xs font-mono">
                      <span className="text-content-muted">Demo:</span>
                      <button
                        type="button"
                        onClick={() => handleLoadDemoSample('broadcaster')}
                        className="vf-btn h-7 px-2.5 text-2xs"
                      >
                        Host (5.5s)
                      </button>
                      <button
                        type="button"
                        onClick={() => handleLoadDemoSample('dispatcher')}
                        className="vf-btn h-7 px-2.5 text-2xs"
                      >
                        Dispatch (4.8s)
                      </button>
                    </div>
                  </div>

                  {cloneMode === 'record' ? (
                    <div className="border border-line bg-well rounded-lg p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1 bg-surface p-0.5 rounded-lg border border-line text-2xs">
                          <button
                            type="button"
                            disabled={isRecording}
                            onClick={() => {
                              setCloneCaptureStyle('guided');
                              setShowCloneTranscriptEditor(false);
                            }}
                            className={`px-2 py-1 rounded-md font-medium transition-colors ${
                              cloneCaptureStyle === 'guided'
                                ? 'bg-elevated text-content border border-line'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            Guided Script
                          </button>
                          <button
                            type="button"
                            disabled={isRecording}
                            onClick={() => {
                              setCloneCaptureStyle('freeform');
                              setShowCloneTranscriptEditor(true);
                              if (calibrationTranscriptSynced) {
                                setCloneTranscript('');
                                setCalibrationTranscriptSynced(false);
                              }
                            }}
                            className={`px-2 py-1 rounded-md font-medium transition-colors ${
                              cloneCaptureStyle === 'freeform'
                                ? 'bg-elevated text-content shadow-elev1'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            Freeform
                          </button>
                        </div>

                        {cloneCaptureStyle === 'guided' && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-2xs font-mono text-content-secondary bg-surface border border-line px-2 py-0.5 rounded">
                              {activeCalibrationScript.langLabel} · {activeCalibrationScript.targetSecondsRange[0]}–{activeCalibrationScript.targetSecondsRange[1]}s
                            </span>
                            {calibrationScriptsForLang.length > 1 && (
                              <button
                                type="button"
                                disabled={isRecording}
                                onClick={() => setCalibrationScriptIdx((idx) => idx + 1)}
                                className="vf-btn h-7 px-2.5 text-2xs font-mono disabled:opacity-40"
                                title="Load an alternate calibration passage in this language"
                              >
                                <RefreshCw className="w-3 h-3" />
                                <span>Next passage</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {cloneCaptureStyle === 'guided' ? (
                        <div className="space-y-1.5">
                          <div
                            dir="auto"
                            className={`rounded-lg border p-3 text-sm leading-relaxed text-content select-text transition-colors ${
                              isRecording
                                ? 'bg-ink-900 border-line-strong shadow-inner'
                                : 'bg-surface border-line'
                            }`}
                          >
                            {activeCalibrationScript.text}
                          </div>
                          {(cloneLanguage === 'AUTO' || activeCalibrationScript.isFallbackEnglish) && (
                            <p className="text-2xs text-content-muted font-mono">
                              {cloneLanguage === 'AUTO'
                                ? 'Tip: choose your spoken language above to read in native script.'
                                : 'Native script unavailable for this dialect — English passage shown (or switch to Freeform).'}
                            </p>
                          )}
                        </div>
                      ) : (
                        <p className="text-2xs text-content-secondary">
                          Speak naturally for 8–18 seconds at a steady distance from your microphone.
                        </p>
                      )}

                      {!recordedAudioUrl && micDevices.length > 0 && (
                        <div className="flex items-center gap-2">
                          <span className="text-2xs font-mono text-content-secondary shrink-0">Mic:</span>
                          <StudioSelect
                            id="vox-mic-device"
                            aria-label="Microphone device"
                            size="sm"
                            searchable={false}
                            value={selectedMicDeviceId}
                            onChange={setSelectedMicDeviceId}
                            disabled={isRecording}
                            className="flex-1 min-w-0"
                            options={[
                              { value: '', label: 'System Default Microphone' },
                              ...micDevices.map((d, idx) => ({
                                value: d.deviceId,
                                label: d.label || `Microphone ${idx + 1}`,
                              })),
                            ]}
                          />
                        </div>
                      )}

                      {isRecording ? (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-line/70">
                          <div className="flex-1 space-y-2 min-w-0">
                            <div className="flex items-center gap-2 font-mono text-xs font-bold">
                              <span className="flex items-center gap-1.5 text-danger vf-tnum">
                                <span className="w-2 h-2 rounded-full bg-danger" />
                                <span>00:{recordingSeconds.toString().padStart(2, '0')} / 00:20</span>
                              </span>
                              <span
                                className={`text-2xs px-2 py-0.5 rounded border ${
                                  recordingSeconds >= 8
                                    ? 'bg-success/15 text-success border-success/40'
                                    : 'bg-elevated text-content border-line'
                                }`}
                              >
                                {recordingSeconds >= 8
                                  ? 'Optimal range (8–18s)'
                                  : cloneCaptureStyle === 'guided'
                                  ? 'Read passage aloud…'
                                  : 'Keep speaking (8–15s)…'}
                              </span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-center">
                              <div className="h-2.5 bg-well border border-line rounded-[3px] overflow-hidden relative">
                                <div
                                  className="absolute inset-y-0 bg-success/20 border-x border-success/40"
                                  style={{ left: '40%', width: '50%' }}
                                />
                                <div
                                  className={`h-full transition-all duration-300 relative z-10 ${
                                    recordingSeconds >= 8 ? 'bg-success' : 'bg-brand'
                                  }`}
                                  style={{ width: `${Math.min(100, (recordingSeconds / 20) * 100)}%` }}
                                />
                              </div>
                              <VuMeter level={micLevel / 100} label="In" showDbScale />
                            </div>
                            {micSilentWarning && (
                              <p className="text-2xs text-content font-mono">
                                No mic audio detected yet — verify input isn&apos;t muted.
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={stopRecording}
                            className="vf-btn vf-tint-danger h-9 px-4 text-xs shrink-0"
                          >
                            <Square className="w-3.5 h-3.5 fill-current" />
                            <span>Stop Recording</span>
                          </button>
                        </div>
                      ) : !recordedAudioUrl ? (
                        <div className="flex items-center justify-between gap-3 pt-2 border-t border-line/70">
                          <span className="text-2xs text-content-muted font-mono">
                            {cloneCaptureStyle === 'guided'
                              ? 'Press Record and read the passage aloud clearly.'
                              : 'Speak 8–15 seconds clearly into your microphone.'}
                          </span>
                          <button
                            type="button"
                            onClick={startRecording}
                            className="vf-btn vf-tint-danger h-8 px-4 text-xs shrink-0 font-medium"
                          >
                            <span className="w-2 h-2 rounded-full bg-danger shrink-0" aria-hidden />
                            <span>Start recording</span>
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between text-xs text-content-secondary pt-2 border-t border-line/70">
                          <span className="flex items-center space-x-1.5 text-success font-mono">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Recording Ready ({recordingSeconds}s)</span>
                          </span>
                          <button
                            type="button"
                            onClick={resetRecording}
                            className="flex items-center space-x-1 text-xs text-content-secondary hover:text-content transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Record Again</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : cloneMode === 'url' ? (
                    <div className="border border-line bg-well rounded-lg p-3.5 space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="url"
                          value={cloneSourceUrl}
                          onChange={(e) => setCloneSourceUrl(e.target.value)}
                          placeholder="https://example.com/voice-sample.wav or public video/audio URL"
                          className="vf-input flex-1 h-8 px-3 text-xs"
                        />
                        <button
                          type="button"
                          onClick={handleFetchCloneUrl}
                          disabled={isFetchingUrl || !cloneSourceUrl.trim()}
                          className="vf-btn vf-btn-primary h-8 px-3 text-xs disabled:opacity-50"
                        >
                          {isFetchingUrl ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>Fetching...</span>
                            </>
                          ) : (
                            <>
                              <Globe className="w-3.5 h-3.5" />
                              <span>Fetch Audio</span>
                            </>
                          )}
                        </button>
                      </div>
                      <p className="text-2xs text-content-muted font-mono">
                        {cloneFileName ? `Loaded: ${cloneFileName}` : 'Direct .wav/.mp3/.flac/.ogg links or clean speech media'}
                      </p>
                    </div>
                  ) : (
                    <label className="flex flex-col items-center justify-center border border-dashed border-line hover:border-line-strong bg-app rounded-lg p-5 cursor-pointer transition-colors group">
                      <Upload className="w-6 h-6 text-content-muted group-hover:text-content mb-2 transition-colors" />
                      <span className="text-xs text-content-secondary group-hover:text-content font-medium">
                        {cloneFileName ? cloneFileName : 'Select WAV, MP3, or FLAC reference audio'}
                      </span>
                      <span className="text-2xs text-content-muted font-mono mt-1">5–15 seconds clean speech recommended</span>
                      <input
                        type="file"
                        accept="audio/*"
                        onChange={handleFileChange}
                        className="hidden"
                      />
                    </label>
                  )}

                  {/* Shared Audio Sample Preview Player */}
                  {recordedAudioUrl && (
                    <div className="space-y-2 bg-surface p-3 rounded-lg border border-line">
                      <div className="flex items-center justify-between text-2xs font-mono text-content-secondary">
                        <span className="truncate text-success">
                          Reference Preview{cloneFileName ? `: ${cloneFileName}` : ''}
                        </span>
                        <button
                          type="button"
                          onClick={resetRecording}
                          className="flex items-center space-x-1 text-content-secondary hover:text-danger shrink-0 ml-2"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Clear</span>
                        </button>
                      </div>

                      <audio
                        ref={previewAudioRef}
                        src={recordedAudioUrl}
                        preload="metadata"
                        onPlay={() => setIsPreviewPlaying(true)}
                        onPause={() => setIsPreviewPlaying(false)}
                        onEnded={() => setIsPreviewPlaying(false)}
                        onError={() => {
                          setIsPreviewPlaying(false);
                          setPreviewError('Browser could not decode this audio preview format.');
                        }}
                        className="hidden"
                      />

                      <StudioAudioDeck
                        audioElement={previewAudioRef.current}
                        src={recordedAudioUrl}
                        isPlaying={isPreviewPlaying}
                        compact
                      />

                      {previewError && (
                        <div className="text-2xs text-danger font-mono">
                          {previewError}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Single Unified Audio Quality Summary Strip (merges client + neural check cleanly) */}
                  {(isAssessingQuality || cloneAssessment || audioQuality) && (
                    <div className="bg-well border border-line rounded-lg px-3 py-2.5 text-2xs font-mono space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-content-secondary">
                          {isAssessingQuality ? (
                            <span className="inline-flex items-center gap-1.5 text-content animate-pulse">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              <span>Analyzing signal clarity…</span>
                            </span>
                          ) : cloneAssessment ? (
                            <>
                              <span
                                className={`px-1.5 py-0.5 rounded border font-semibold capitalize ${
                                  cloneAssessment.clarity_rating === 'excellent'
                                    ? 'text-success bg-success/10 border-success/25'
                                    : cloneAssessment.clarity_rating === 'good'
                                    ? 'text-content-secondary bg-elevated border-line'
                                    : cloneAssessment.clarity_rating === 'fair'
                                    ? 'text-content bg-elevated border-line'
                                    : 'text-danger bg-danger/10 border-danger/25'
                                }`}
                              >
                                {cloneAssessment.clarity_rating}
                              </span>
                              {audioQuality && <span>{audioQuality.durationSeconds}s</span>}
                              <span>· SNR {cloneAssessment.snr_estimate_db.toFixed(1)} dB</span>
                              <span>· {cloneAssessment.clipping_detected ? 'Clipped' : 'Clean headroom'}</span>
                            </>
                          ) : audioQuality ? (
                            <>
                              <span className="text-success font-semibold capitalize">{audioQuality.clarityRating}</span>
                              <span>· {audioQuality.durationSeconds}s</span>
                              <span>· ~{audioQuality.snrEstimateDb} dB SNR</span>
                              <span>· Peak {audioQuality.peakDbfs} dBFS</span>
                            </>
                          ) : null}
                        </div>
                        <span className="text-content-muted">24kHz WAV ready</span>
                      </div>
                      {cloneAssessment?.recommendations?.[0] && (
                        <div className="text-content-muted truncate">
                          Tip: {cloneAssessment.recommendations[0]}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Non-destructive server-side Auto-Clean preview/apply */}
                  {cloneAudioBase64 && (
                    <div
                      data-testid="auto-clean-panel"
                      className="bg-well border border-line rounded-lg px-3 py-2.5 text-2xs font-mono space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-content-secondary">
                          <Eraser className="w-3.5 h-3.5 text-content" />
                          <span className="text-content font-semibold">Auto-clean reference</span>
                          <span className="text-content-muted hidden sm:inline">· rumble cut, silence trim, peak normalize</span>
                        </div>
                        {!cleanPreview && !preCleanSnapshot && (
                          <button
                            type="button"
                            data-testid="auto-clean-reference"
                            onClick={() => void handleCleanReference()}
                            disabled={isCleaningReference}
                            className="vf-btn h-7 px-2.5 text-2xs disabled:opacity-50"
                          >
                            {isCleaningReference ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                <span>Cleaning…</span>
                              </>
                            ) : (
                              <>
                                <Eraser className="w-3 h-3" />
                                <span>Preview clean</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>

                      {cleanPreview && cleanPreviewUrl && (
                        <div
                          data-testid="auto-clean-preview"
                          className="rounded-md border border-line bg-surface p-2.5 space-y-2"
                        >
                          <div className="text-content-secondary">
                            Preview only — original clip stays untouched until you apply.
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-0.5 text-content-muted">
                            <span>
                              Before: {cleanPreview.original_metrics.duration_seconds.toFixed(2)}s · peak{' '}
                              {cleanPreview.original_metrics.peak_dbfs.toFixed(1)} dBFS · SNR{' '}
                              {cleanPreview.original_metrics.snr_estimate_db.toFixed(1)} dB
                            </span>
                            <span className="text-content-secondary">
                              After: {cleanPreview.cleaned_metrics.duration_seconds.toFixed(2)}s · peak{' '}
                              {cleanPreview.cleaned_metrics.peak_dbfs.toFixed(1)} dBFS · SNR{' '}
                              {cleanPreview.cleaned_metrics.snr_estimate_db.toFixed(1)} dB
                            </span>
                          </div>
                          {cleanPreview.changes.length > 0 && (
                            <ul className="space-y-0.5 text-content-secondary">
                              {cleanPreview.changes.map((change, idx) => (
                                <li key={idx}>· {change}</li>
                              ))}
                            </ul>
                          )}
                          <audio
                            ref={cleanPreviewAudioRef}
                            src={cleanPreviewUrl}
                            preload="metadata"
                            onPlay={() => setIsCleanPreviewPlaying(true)}
                            onPause={() => setIsCleanPreviewPlaying(false)}
                            onEnded={() => setIsCleanPreviewPlaying(false)}
                            onError={() => setIsCleanPreviewPlaying(false)}
                            className="hidden"
                          />
                          <StudioAudioDeck
                            audioElement={cleanPreviewAudioRef.current}
                            src={cleanPreviewUrl}
                            isPlaying={isCleanPreviewPlaying}
                            compact
                          />
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={clearCleanPreview}
                              className="vf-btn h-7 px-2.5 text-2xs"
                            >
                              Discard preview
                            </button>
                            <button
                              type="button"
                              data-testid="auto-clean-apply"
                              onClick={handleApplyCleanReference}
                              className="vf-btn vf-btn-primary h-7 px-2.5 text-2xs"
                            >
                              <Check className="w-3 h-3" />
                              <span>Use cleaned reference</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {preCleanSnapshot && cleanAppliedResult && (
                        <div
                          data-testid="auto-clean-applied"
                          className="rounded-md border border-success/25 bg-success/5 p-2.5 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-success">
                              Cleaned clip is active. Original clip is kept in memory until you restore or load a new reference.
                            </span>
                            <button
                              type="button"
                              data-testid="auto-clean-restore"
                              onClick={handleRestoreCleanReference}
                              className="vf-btn h-7 px-2.5 text-2xs shrink-0"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Restore original</span>
                            </button>
                          </div>
                          {cleanAppliedResult.changes.length > 0 && (
                            <div className="text-content-muted">
                              {cleanAppliedResult.changes.join(' · ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Step 3: Transcript Sync (Collapsed 1-liner when auto-matched to Guided Script) */}
                {cloneMode === 'record' &&
                cloneCaptureStyle === 'guided' &&
                calibrationTranscriptSynced &&
                !showCloneTranscriptEditor ? (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-success/10 border border-success/25 text-2xs font-mono text-success">
                    <span className="flex items-center gap-1.5 truncate">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        Reference transcript auto-matched to guided script ({activeCalibrationScript.wordCount} words)
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowCloneTranscriptEditor(true)}
                      className="text-content-secondary hover:text-content underline shrink-0"
                    >
                      Edit
                    </button>
                  </div>
                ) : (
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                      <label htmlFor="vox-clone-transcript" className="block text-2xs font-semibold text-content-secondary">
                        Reference Transcript{' '}
                        {isAutoTranscribing ? (
                          <span className="text-content font-mono animate-pulse">(Transcribing…)</span>
                        ) : cloneTranscript ? (
                          <span className="text-success font-mono">(Ready)</span>
                        ) : (
                          <span className="text-content-muted font-normal">(recommended)</span>
                        )}
                      </label>
                      <div className="flex items-center gap-2">
                        {calibrationTranscriptSynced && cloneMode === 'record' && cloneCaptureStyle === 'guided' && (
                          <button
                            type="button"
                            onClick={() => setShowCloneTranscriptEditor(false)}
                            className="text-2xs font-mono text-content-muted hover:text-content"
                          >
                            Hide
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleServerTranscribeClone}
                          disabled={!cloneAudioBase64 || isServerTranscribing || isDetectingCloneLanguage}
                          className="flex items-center space-x-1 px-2 py-0.5 rounded bg-surface hover:bg-raised border border-line hover:border-line-strong text-2xs font-mono text-content disabled:opacity-40 transition-colors"
                          title="Transcribe reference audio via backend Whisper sidecar and detect its language"
                        >
                          {isServerTranscribing || isDetectingCloneLanguage ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3 h-3" />
                          )}
                          <span>
                            {isDetectingCloneLanguage
                              ? 'Detecting...'
                              : isServerTranscribing
                              ? 'Transcribing...'
                              : 'Auto-Transcribe'}
                          </span>
                        </button>
                      </div>
                    </div>
                    <textarea
                      id="vox-clone-transcript"
                      dir="auto"
                      rows={2}
                      value={cloneTranscript}
                      onChange={(e) => {
                        setCalibrationTranscriptSynced(false);
                        setCloneTranscript(e.target.value);
                      }}
                      placeholder="What was spoken in the reference audio sample..."
                      className="vf-input w-full h-auto p-2.5 text-xs resize-none leading-relaxed"
                    />
                  </div>
                )}

                {/* Collapsible Advanced Controls (Steps, Precision, Extra Clips) */}
                <div ref={cloneAdvancedRef} className="bg-well border border-line rounded-lg overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowCloneAdvanced((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-elevated/50 transition-colors"
                    aria-expanded={showCloneAdvanced}
                  >
                    <div className="flex items-center gap-2 text-xs font-medium text-content-secondary">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-content" />
                      <span>Quality &amp; Multi-Clip Options</span>
                    </div>
                    <div className="flex items-center gap-2 text-2xs font-mono text-content-muted">
                      <span>
                        {refinementSteps <= 16 ? 'Fast' : refinementSteps < 32 ? 'Balanced' : 'Studio'} ({refinementSteps}) · {audioPrecision}-bit
                        {additionalSamples.length > 0 ? ` · +${additionalSamples.length} clips` : ''}
                      </span>
                      {showCloneAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    </div>
                  </button>

                  {showCloneAdvanced && (
                    <div className="px-3.5 pb-3.5 pt-2 border-t border-line space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-2xs font-semibold text-content-secondary">Refinement Speed</span>
                        <div className="flex items-center gap-1 bg-surface p-0.5 rounded-lg border border-line text-2xs font-mono">
                          {[
                            { steps: 16, label: 'Fast (16)' },
                            { steps: 24, label: 'Balanced (24)' },
                            { steps: 32, label: 'Studio (32)' },
                            { steps: 48, label: 'Max (48)' },
                          ].map((preset) => (
                            <button
                              key={preset.steps}
                              type="button"
                              onClick={() => setRefinementSteps(preset.steps)}
                              className={`px-2 py-0.5 rounded transition-colors ${
                                refinementSteps === preset.steps
                                  ? 'bg-elevated text-content font-semibold'
                                  : 'text-content-muted hover:text-content'
                              }`}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <StudioFader
                        label="Custom steps"
                        min={8}
                        max={64}
                        step={4}
                        defaultValue={24}
                        value={refinementSteps}
                        onChange={setRefinementSteps}
                        valueDisplay={`${refinementSteps} steps`}
                      />

                      <div>
                        <label className="block text-2xs text-content-secondary font-semibold mb-1">
                          WAV Export Precision
                        </label>
                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { bits: 16, label: '16-bit', desc: 'Standard' },
                            { bits: 24, label: '24-bit', desc: 'Editing' },
                            { bits: 32, label: '32-bit float', desc: 'Archival' },
                          ].map((p) => (
                            <button
                              key={p.bits}
                              type="button"
                              onClick={() => setAudioPrecision(p.bits as 16 | 24 | 32)}
                              className={`p-2 rounded-lg border text-left transition-all ${
                                audioPrecision === p.bits
                                  ? 'bg-elevated border-brand text-content font-semibold'
                                  : 'bg-surface border-line text-content-secondary hover:border-line-strong'
                              }`}
                            >
                              <div className="text-2xs font-medium">{p.label}</div>
                              <div className="text-2xs text-content-muted font-mono">{p.desc}</div>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-2xs font-semibold text-content-secondary">
                            Extra Reference Clips (optional, up to 7)
                          </span>
                          {additionalSamples.length > 0 && (
                            <span className="text-2xs font-mono text-content">
                              {additionalSamples.length} / 7 added
                            </span>
                          )}
                        </div>
                        {additionalSamples.length > 0 && (
                          <div className="space-y-1 mb-2">
                            {additionalSamples.map((s) => (
                              <div
                                key={s.id}
                                className="flex items-center justify-between bg-surface border border-line rounded-lg px-2.5 py-1.5"
                              >
                                <span className="text-2xs font-mono text-content-secondary truncate flex-1 mr-2">{s.name}</span>
                                <button
                                  type="button"
                                  onClick={() => setAdditionalSamples((prev) => prev.filter((x) => x.id !== s.id))}
                                  className="p-0.5 rounded text-content-muted hover:text-danger transition-colors shrink-0"
                                  aria-label={`Remove sample ${s.name}`}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        {additionalSamples.length < 7 && (
                          <button
                            type="button"
                            onClick={() => additionalSampleInputRef.current?.click()}
                            className="w-full flex items-center justify-center space-x-1.5 py-1.5 px-3 rounded-lg bg-surface border border-dashed border-line-strong hover:border-line-strong text-content-muted hover:text-content text-2xs font-mono transition-colors"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Add extra reference clip</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <input
                    ref={additionalSampleInputRef}
                    type="file"
                    accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      try {
                        const result = await AudioProcessor.preprocessForCloning(file);
                        setAdditionalSamples((prev) => [
                          ...prev,
                          { id: generateCryptoSafeId('clip'), name: file.name, base64: result.wavBase64 },
                        ]);
                      } catch {
                        const reader = new FileReader();
                        reader.onloadend = () => {
                          const r = reader.result;
                          if (typeof r !== 'string') {
                            setCloneError(`Could not read ${file.name}. Try another clip.`);
                            return;
                          }
                          const b64 = r.includes(',') ? r.split(',')[1] : r;
                          if (!b64) {
                            setCloneError(`${file.name} is empty. Choose a clip with speech.`);
                            return;
                          }
                          setAdditionalSamples((prev) => [
                            ...prev,
                            { id: generateCryptoSafeId('clip'), name: file.name, base64: b64 },
                          ]);
                        };
                        reader.onerror = () => setCloneError(`Could not read ${file.name}. Try another clip.`);
                        reader.readAsDataURL(file);
                      }
                      if (e.target) e.target.value = '';
                    }}
                  />
                </div>
              </div>

              {/* Sticky Modal Footer */}
              <div className="p-4 border-t border-line bg-ink-900 shrink-0">
                {cloneOpActive && (
                  <div
                    role="status"
                    className="mb-2.5 px-3 py-2 rounded-lg bg-surface border border-line text-content-secondary text-xs flex items-center gap-2 font-mono"
                  >
                    <Loader2 className="w-4 h-4 animate-spin shrink-0 text-content" />
                    <span className="vf-tnum">
                      {isCloning
                        ? `Extracting voice profile… ${cloneOpElapsedSecs}s`
                        : isDetectingCloneLanguage
                        ? `Detecting reference language with Whisper… ${cloneOpElapsedSecs}s`
                        : `Transcribing reference clip with Whisper… ${cloneOpElapsedSecs}s`}
                    </span>
                  </div>
                )}
                {cloneError && (() => {
                  const friendly = formatFriendlyCloneError(cloneError);
                  return (
                    <div
                      role="alert"
                      className="mb-2.5 px-3 py-2 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertTriangle className="w-4 h-4 shrink-0 text-danger mt-0.5" />
                          <span>{friendly.summary}</span>
                        </div>
                        {friendly.suggestSetup && (
                          <button
                            type="button"
                            onClick={() => dispatch(setWizardOpen(true))}
                            className="vf-btn h-7 px-2.5 text-2xs shrink-0 text-content"
                          >
                            Runtime Setup
                          </button>
                        )}
                      </div>
                      {friendly.detail && (
                        <details className="pl-6 text-2xs text-content-muted">
                          <summary className="cursor-pointer select-none hover:text-content-secondary">
                            Technical details
                          </summary>
                          <p className="font-mono break-all pt-1">{friendly.detail}</p>
                        </details>
                      )}
                    </div>
                  );
                })()}
                {additionalSamples.length > 0 && (
                  <p className="text-2xs font-mono text-content mb-2 text-right">
                    Using {1 + additionalSamples.length} reference samples — embedding centroid will be averaged for higher accuracy.
                  </p>
                )}
                <div className="mb-2.5 rounded-lg border border-line bg-surface px-3 py-2 text-2xs">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cloneAllowToneMatch}
                      onChange={(e) => setCloneAllowToneMatch(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span className="text-content-secondary">
                      <strong className="text-content">Use instant Tone Match fallback (cloud Edge-TTS + tuning)</strong> — works immediately when the local voice cloning engine is not ready.
                    </span>
                  </label>
                  {cloneAllowToneMatch && (
                    <p role="note" className="mt-1.5 pl-5 text-2xs text-content-muted leading-snug">
                      Edge cloud disclosure: Tone Match is not neural voice cloning. It synthesizes with
                      Microsoft Edge online TTS (text is sent to Microsoft&apos;s online relay) and applies local
                      DSP timbre/prosody matching.
                    </p>
                  )}
                </div>
                <p className="text-2xs text-content-muted mb-2 text-right leading-snug">
                  Record or upload clean speech without background music for best voice similarity. Enable vocal isolation in Synthesis if your clip has music.
                </p>
                <div className="flex items-center justify-end space-x-3">
                <button
                  type="button"
                  onClick={() => closeCloneModal(true)}
                  className="vf-btn h-8 px-3"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isCloning ||
                    !cloneName ||
                    !cloneAudioBase64 ||
                    Boolean(audioQuality?.isSilent || cloneAssessment?.is_silent)
                  }
                  title={
                    audioQuality?.isSilent || cloneAssessment?.is_silent
                      ? 'Reference clip is silent — record or upload audible speech first'
                      : undefined
                  }
                  className="vf-btn vf-btn-primary h-8 px-4 text-xs disabled:opacity-50"
                >
                  {isCloning ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Extracting Profile...</span>
                    </>
                  ) : (
                    <>
                      <Mic className="w-3.5 h-3.5" />
                      <span>Clone Profile{additionalSamples.length > 0 ? ` (${1 + additionalSamples.length} samples)` : ''}</span>
                    </>
                  )}
                </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      <VoiceDesignModal
        isOpen={showDesignModal}
        onClose={() => setShowDesignModal(false)}
        prompt={designPrompt}
        onPromptChange={setDesignPrompt}
        name={designName}
        onNameChange={setDesignName}
        gender={designGender}
        onGenderChange={setDesignGender}
        language={designLanguage}
        onLanguageChange={setDesignLanguage}
        director={designDirector}
        onDirectorChange={setDesignDirector}
        status={designStatus}
        isDesigning={isDesigning}
        onSubmit={handleDesignSubmit}
      />

      <VoiceBlendModal
        isOpen={showBlendModal}
        onClose={() => setShowBlendModal(false)}
        customVoices={localVoices.filter(isCustomVoice)}
        blendName={blendName}
        onBlendNameChange={setBlendName}
        voiceA={blendVoiceA}
        onVoiceAChange={setBlendVoiceA}
        voiceB={blendVoiceB}
        onVoiceBChange={setBlendVoiceB}
        weightB={blendWeightB}
        onWeightBChange={setBlendWeightB}
        description={blendDescription}
        onDescriptionChange={setBlendDescription}
        status={blendStatus}
        metrics={blendResultMetrics}
        isBlending={isBlending}
        onSubmit={handleBlendSubmit}
      />

      {/* Pronunciation Lexicon Modal */}
      <PronunciationModal
        isOpen={showPronunciationModal}
        onClose={() => setShowPronunciationModal(false)}
      />

      {/* Audiobook Manuscript Modal */}
      <ManuscriptModal
        isOpen={showManuscriptModal}
        onClose={() => setShowManuscriptModal(false)}
        onLoadChapter={(chapterText, _chapterTitle) => {
          setText(chapterText);
          setSpokenPrompt(chapterText);
        }}
      />

      {/* Batch script/CSV renderer */}
      <BatchRenderModal
        isOpen={showBatchModal}
        onClose={() => setShowBatchModal(false)}
        voices={localVoices}
        defaultVoiceId={selectedVoiceId}
      />

      {/* Voice Optimization & Realism Tips Modal */}
      <VoiceTipsModal
        isOpen={showTipsModal}
        onClose={() => setShowTipsModal(false)}
        onApplyPrompt={(newPrompt) => {
          setText(newPrompt);
          setSpokenPrompt(newPrompt);
        }}
      />

      <VoiceLabConsentModals
        showEdgeCloudModal={showEdgeCloudModal}
        onCloseEdgeCloud={() => setShowEdgeCloudModal(false)}
        onConfirmEdgeCloud={handleConfirmEdgeCloud}
        sidecarLicensePrompt={sidecarLicensePrompt}
        onCloseSidecarLicense={() => setSidecarLicensePrompt(null)}
        onConfirmSidecarLicense={(prompt) => {
          setSidecarLicensePrompt(null);
          void runStartSidecarQuick(prompt.backend, prompt.port, true);
        }}
      />
    </div>
  );
};
