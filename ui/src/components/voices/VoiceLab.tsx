import React, { useState, useRef, useEffect } from 'react';
import {
  Play,
  Pause,
  Loader2,
  Search,
  Sparkles,
  Upload,
  X,
  Mic,
  Square,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Key,
  Layers,
  Check,
  Sliders,
  Globe,
  Radio,
  Activity,
  Wand2,
  SlidersHorizontal,
  Download,
  FolderDown,
  Save,
  Trash2,
  Plus,
  FileUp,
  ArrowRightLeft,
  BookA,
  BookOpen,
  History,
  Lock,
  Unlock,
  Dice5,
  ShieldCheck,
  Gauge,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  RefreshCw,
} from 'lucide-react';
import { HardwareInfo, RuntimeEndpointStatus, RuntimeStatusResponse, Voice } from '../../types';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { api, isAbortError } from '../../services/api';
import { useAppDispatch } from '../../store';
import { setWizardOpen } from '../../store/setupSlice';
import {
  assessEngineSystemFit,
  ENGINE_REFERENCE_MAP,
  getFitBadgeClasses,
} from '../../services/engineMetadata';
import { AudioVisualizer } from '../common/AudioVisualizer';
import { PronunciationModal } from './PronunciationModal';
import { VoiceTipsModal } from './VoiceTipsModal';
import { ManuscriptModal } from './ManuscriptModal';
import { LanguageDialectBar } from './LanguageDialectBar';
import {
  AudioProcessor,
  AudioQualityAssessment,
  StudioMasteringConfig,
  DEFAULT_STUDIO_MASTERING,
} from '../../services/audioProcessor';
import {
  MULTILINGUAL_SLANG_PRESETS,
  SlangPreset,
} from '../../services/slangPresets';
import {
  CustomVoicePreset,
  PresetService,
} from '../../services/presetService';
import {
  detectLanguage,
  DetectedLanguage,
  SUPPORTED_LANGUAGES,
  ALL_646_LANGUAGES,
  normalizeDetectedLanguageCode,
  getSamplePromptForLanguage,
  isBuiltInSamplePrompt,
} from '../../services/languageDetector';
import {
  getCalibrationScript,
  getCalibrationScripts,
} from '../../services/calibrationScripts';
import {
  transliterateToNativeScript,
} from '../../services/transliterateService';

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
}

/** A profile may legitimately have no resolved language ("AUTO"); render that as a choice, not a code. */
const languageLabel = (language?: string | null): string =>
  !language || language.trim().toUpperCase() === 'AUTO' ? 'Auto-detect' : language;

const detectedLanguageOption = (code: string) =>
  ALL_646_LANGUAGES.find((lang) => lang.code.toLowerCase() === code.toLowerCase());

interface VoiceLabProps {
  voices: Voice[];
  hardware?: HardwareInfo | null;
  onVoiceCreated?: (voice: Voice) => void;
  onVoiceDeleted?: (voiceId: string) => void;
  onNavigateTab?: (tab: 'workflows' | 'canvas' | 'timeline' | 'voices' | 'catalog' | 'hardware' | 'qa') => void;
  initialText?: string;
}

export const VoiceLab: React.FC<VoiceLabProps> = ({
  voices,
  hardware,
  onVoiceCreated,
  onVoiceDeleted,
  onNavigateTab,
  initialText,
}) => {
  const dispatch = useAppDispatch();
  const [showEngineGuide, setShowEngineGuide] = useState<boolean>(false);
  const [showVoiceRoster, setShowVoiceRoster] = useState<boolean>(false);
  const [showInspector, setShowInspector] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1280
  );
  const [inspectorTab, setInspectorTab] = useState<'controls' | 'takes'>('controls');
  const [showToolsMenu, setShowToolsMenu] = useState<boolean>(false);
  const [showEmotionTags, setShowEmotionTags] = useState<boolean>(false);
  const [voiceRosterFilter, setVoiceRosterFilter] = useState<'all' | 'cloned' | 'neural' | 'offline'>('all');
  const [voiceLangFilter, setVoiceLangFilter] = useState<string>('all');
  const [voiceSortBy, setVoiceSortBy] = useState<'recommended' | 'fidelity' | 'az' | 'za' | 'language'>('recommended');
  const [localVoices, setLocalVoices] = useState<Voice[]>(voices);
  useEffect(() => {
    setLocalVoices(voices);
  }, [voices]);

  const isCustomVoice = (v: Voice) =>
    v.tags?.some((t) => ['cloned', 'designed', 'imported', 'custom', 'blended'].includes(t)) ||
    v.id.startsWith('cloned-') ||
    v.id.startsWith('qwen3-cloned-') ||
    v.id.startsWith('designed-') ||
    v.id.startsWith('persona-') ||
    v.id.startsWith('custom-') ||
    v.id.startsWith('blended-') ||
    v.id.startsWith('qwen3-blended-');

  const handleDeleteCustomVoice = (voiceId: string, voiceName: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Delete custom voice profile "${voiceName}"?`)) return;
    setLocalVoices((prev) => prev.filter((v) => v.id !== voiceId));
    if (selectedVoiceId === voiceId) {
      setSelectedVoiceId('en-US-AriaNeural');
    }
    onVoiceDeleted?.(voiceId);
  };
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('en-US-AriaNeural');
  const [text, setText] = useState<string>(
    initialText ||
      '"Do you see how the morning sun transforms the room into a golden paradise?" he whispered with wonder in his voice as his eyes watched the play of light on the old wooden floorboards.'
  );

  useEffect(() => {
    if (initialText) {
      setText(initialText);
      setSpokenPrompt(initialText);
    }
  }, [initialText]);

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
  const autoStartSidecarRef = useRef<boolean>(false);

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
    ? `${neuralSidecar.backend}${neuralSidecar.device ? ` · ${String(neuralSidecar.device).toUpperCase()}` : ''}`
    : '';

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

  const handleStartSidecarQuick = async (backend: 'auto' | 'omnivoice' | 'indicf5' | 'kokoro', port: number) => {
    setRuntimeActionBusy(`start-${backend}`);
    setRuntimeActionInfo(null);
    setSynthError(null);
    try {
      const res = await api.startSidecar(backend, port);
      setRuntimeActionInfo(res.message || `Requested ${backend} sidecar start`);
      await refreshRuntimeStatus();
    } catch (err: any) {
      setSynthError(err?.message || `Failed to start ${backend} sidecar`);
      await refreshRuntimeStatus();
    } finally {
      setRuntimeActionBusy(null);
    }
  };

  // Auto-activate the neural sidecar once per page load when OmniVoice is
  // installed and the sidecar is neither running nor already starting.
  useEffect(() => {
    if (autoStartSidecarRef.current || !runtimeStatus) return;
    if (runtimeActionBusy) return;
    const ns = runtimeStatus.neural_sidecar;
    if (ns.running || ns.starting) return;
    if (runtimeStatus.python_packages?.omnivoice && runtimeStatus.python_available) {
      autoStartSidecarRef.current = true;
      handleStartSidecarQuick('omnivoice', 9000);
    }
  }, [runtimeStatus, runtimeActionBusy]);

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
  const [stsError, setStsError] = useState<string | null>(null);
  const [stsPreserveTempo, setStsPreserveTempo] = useState<boolean>(true);
  const [stsSpeed, setStsSpeed] = useState<number>(1.0);
  const [stsConvertedUrl, setStsConvertedUrl] = useState<string | null>(null);
  const stsMediaRecorderRef = useRef<MediaRecorder | null>(null);
  const stsChunksRef = useRef<Blob[]>([]);
  const stsTimerRef = useRef<any>(null);
  const stsFileInputRef = useRef<HTMLInputElement | null>(null);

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

  const handleInsertTag = (tag: string) => {
    setText((prev) => {
      const trimmed = prev.trimEnd();
      return trimmed ? `${trimmed} ${tag} ` : `${tag} `;
    });
  };

  // Pro Studio Audio Mastering and Cadence Humanizer state
  const [studioMode, setStudioMode] = useState<boolean>(() => {
    return typeof window !== 'undefined' ? localStorage.getItem('voxforge_studio_pro_mode') === 'true' : false;
  });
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
  const [presetUploadStatus, setPresetUploadStatus] = useState<string | null>(null);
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
      const opt = SUPPORTED_LANGUAGES.find((l) => l.code === selectedLanguageCode);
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
    if (typeof window !== 'undefined') {
      localStorage.setItem('voxforge_studio_pro_mode', String(next));
    }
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
        if (typeof window !== 'undefined') localStorage.setItem('voxforge_studio_pro_mode', 'true');
      }
    }
    setPresetUploadStatus(`Preset "${preset.name}" loaded and active!`);
    setTimeout(() => setPresetUploadStatus(null), 4000);
  };

  const handleSaveCurrentPreset = () => {
    const name = newPresetName.trim() || `Custom Voice ${new Date().toLocaleDateString()}`;
    const selectedVoiceObj = filteredVoices.find((v) => v.id === selectedVoiceId) || localVoices[0];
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
    setPresetUploadStatus(`Preset "${name}" saved to library!`);
    setTimeout(() => setPresetUploadStatus(null), 4000);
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
      setPresetUploadStatus('Parsing preset file...');
      const parsedPreset = await PresetService.parsePresetFile(file);
      const updated = PresetService.saveCustomPreset(parsedPreset);
      setCustomPresets(updated);
      handleApplyCustomPreset(parsedPreset);
      setPresetUploadStatus(`Preset "${parsedPreset.name}" successfully uploaded and activated!`);
    } catch (err: any) {
      console.error('Preset upload error:', err);
      setPresetUploadStatus(`Upload failed: ${err.message || 'Invalid format'}`);
    }
    setTimeout(() => setPresetUploadStatus(null), 5000);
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
  const [routerProvider, setRouterProvider] = useState<'openrouter' | 'openai' | 'groq' | 'together' | 'custom'>(() => {
    return (typeof window !== 'undefined' ? (localStorage.getItem('voxforge_router_provider') as any) : null) || 'openrouter';
  });
  const [apiKeyInput, setApiKeyInput] = useState<string>(() => {
    return typeof window !== 'undefined' ? localStorage.getItem('voxforge_api_key') || '' : '';
  });
  const [routerModelInput, setRouterModelInput] = useState<string>(() => {
    return typeof window !== 'undefined' ? localStorage.getItem('voxforge_router_model') || 'openai/tts-1' : 'openai/tts-1';
  });
  const [routerCustomUrl, setRouterCustomUrl] = useState<string>(() => {
    return typeof window !== 'undefined' ? localStorage.getItem('voxforge_router_url') || '' : '';
  });
  const [keySaved, setKeySaved] = useState<boolean>(false);

  // Voice cloning studio state
  const [showCloneModal, setShowCloneModal] = useState<boolean>(false);
  const [cloneMode, setCloneMode] = useState<'record' | 'upload' | 'url'>('record');
  const [cloneCaptureStyle, setCloneCaptureStyle] = useState<'guided' | 'freeform'>('guided');
  const [calibrationScriptIdx, setCalibrationScriptIdx] = useState<number>(0);
  const [calibrationTranscriptSynced, setCalibrationTranscriptSynced] = useState<boolean>(false);
  const [showCloneLangSearch, setShowCloneLangSearch] = useState<boolean>(false);
  const [showCloneTranscriptEditor, setShowCloneTranscriptEditor] = useState<boolean>(false);
  const [showCloneAdvanced, setShowCloneAdvanced] = useState<boolean>(false);
  const [cloneSourceUrl, setCloneSourceUrl] = useState<string>('');
  const [isFetchingUrl, setIsFetchingUrl] = useState<boolean>(false);
  const [cloneName, setCloneName] = useState<string>('');
  const [cloneTranscript, setCloneTranscript] = useState<string>('');
  const [cloneGender, setCloneGender] = useState<'male' | 'female' | 'neutral'>('neutral');
  const [cloneLanguage, setCloneLanguage] = useState<string>('AUTO');
  const [cloneAudioBase64, setCloneAudioBase64] = useState<string>('');
  const [cloneFileName, setCloneFileName] = useState<string>('');
  const [isCloning, setIsCloning] = useState<boolean>(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [isServerTranscribing, setIsServerTranscribing] = useState<boolean>(false);
  const [isDetectingCloneLanguage, setIsDetectingCloneLanguage] = useState<boolean>(false);
  const [detectedCloneLanguage, setDetectedCloneLanguage] = useState<{ code: string; probability?: number } | null>(null);
  const [cloneDetectNotice, setCloneDetectNotice] = useState<string | null>(null);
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
  // Studio parameters: Refinement Steps (Sampling Steps) and Export Precision
  const [refinementSteps, setRefinementSteps] = useState<number>(32); // 8–64 steps; 32 matches OmniVoice upstream default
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

  const [languageSearchTerm, setLanguageSearchTerm] = useState<string>('');
  // Multi-sample additional reference audio for enhanced embedding accuracy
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
  const [previewCurrentTime, setPreviewCurrentTime] = useState<number>(0);
  const [previewDuration, setPreviewDuration] = useState<number>(0);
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
        const shouldFill = !cloneTranscriptRef.current.trim() || calibrationTranscriptSyncedRef.current;
        if (shouldFill) {
          calibrationTranscriptSyncedRef.current = false;
          cloneTranscriptRef.current = nextText;
          setCalibrationTranscriptSynced(false);
          setCloneTranscript(nextText);
        }
      } else if (!auto && detectedCode) {
        setCloneError(
          'Language detected from the clip, but no reference transcript could be validated. Type the transcript manually.'
        );
      } else if (!auto) {
        setCloneError('No speech detected in the uploaded reference clip.');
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
      if (!cloneTranscript.trim() || calibrationTranscriptSynced) {
        setCloneTranscript(activeCalibrationScript.text);
        setCalibrationTranscriptSynced(true);
      }
    } else if (calibrationTranscriptSynced) {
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
    setPreviewCurrentTime(0);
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

  const availableVoiceLanguages = React.useMemo(() => {
    const langs = new Set<string>();
    for (const v of localVoices) {
      if (v.engine_id !== 'mock-tts' && v.language) {
        langs.add(v.language);
      }
    }
    return Array.from(langs).sort((a, b) => a.localeCompare(b));
  }, [localVoices]);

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
      if (voiceRosterFilter === 'cloned') return isCustomVoice(v);
      if (voiceRosterFilter === 'neural') return !isCustomVoice(v);
      if (voiceRosterFilter === 'offline') {
        return v.engine_id === 'piper-tts' || v.engine_id === 'kokoro' || v.engine_id === 'qwen3-tts';
      }
      return true;
    })
    .filter((v) => voiceLangFilter === 'all' || (v.language || '').toLowerCase() === voiceLangFilter.toLowerCase())
    .filter(
      (v) =>
        v.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        v.language.toLowerCase().includes(searchQuery.toLowerCase()) ||
        v.engine_id.toLowerCase().includes(searchQuery.toLowerCase())
    )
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

  const selectedVoice =
    filteredVoices.find((v) => v.id === selectedVoiceId) ||
    filteredVoices.find((v) => v.engine_id === 'edge-tts') ||
    filteredVoices[0] ||
    localVoices[0] ||
    voices[0];

  const isRouterConfigured = Boolean(apiKeyInput.trim() && routerModelInput.trim());
  const canGenerate = selectedVoice?.engine_id !== 'openai-router' || isRouterConfigured;

  const handleCancelGenerate = () => {
    if (synthAbortRef.current) {
      synthAbortRef.current.abort();
      synthAbortRef.current = null;
    }
  };

  const handleGenerate = async () => {
    if (!text.trim() || !canGenerate) return;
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

      blob = await api.synthesizeDirect({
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
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      // Apply Pro Studio Mastering DSP chain (Tube Warmth, 4-Band EQ, De-Esser, Reverb)
      if (studioMode && studioConfig.enabled) {
        try {
          const mastered = await AudioProcessor.applyStudioMastering(blob, studioConfig);
          blob = mastered.blob;
        } catch (masteringErr) {
          console.warn('Studio mastering DSP error, using direct audio:', masteringErr);
        }
      }
      if (controller.signal.aborted) return;

      const renderTimeMs = Math.round(performance.now() - renderStartTime);
      const renderTimeSec = renderTimeMs / 1000;
      if (renderTimeSec >= 15 && refinementSteps > 16) {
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
        effectsApplied: studioMode && studioConfig.enabled,
        speed,
        pitch,
        instruct: instruct.trim() || undefined,
        seed: currentSeed,
        precision: audioPrecision,
        num_step: refinementSteps,
        renderTimeMs,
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
    if (typeof window !== 'undefined') {
      localStorage.setItem('voxforge_router_provider', provider);
      localStorage.setItem('voxforge_router_model', defaultModel);
    }
  };

  const handleSaveRouterConfig = () => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('voxforge_router_provider', routerProvider);
      localStorage.setItem('voxforge_api_key', apiKeyInput.trim());
      localStorage.setItem('voxforge_router_model', routerModelInput.trim());
      if (routerCustomUrl.trim()) {
        localStorage.setItem('voxforge_router_url', routerCustomUrl.trim());
      }
      setKeySaved(true);
      setTimeout(() => setKeySaved(false), 2500);
    }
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

  const handleStartStsRecording = async () => {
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
        setStsInputFileName(`Microphone Sample (${stsRecordingDuration}s)`);

        const reader = new FileReader();
        reader.onloadend = () => {
          const res = reader.result;
          if (typeof res !== 'string') {
            setStsError('Failed to read recorded audio. Try recording again.');
            return;
          }
          const b64 = res.includes(',') ? res.split(',')[1] : res;
          if (!b64) {
            setStsError('No audio captured from microphone. Try recording again.');
            return;
          }
          setStsInputBase64(b64);
        };
        reader.onerror = () => setStsError('Failed to read recorded audio. Try recording again.');
        reader.readAsDataURL(blob);

        stream.getTracks().forEach((t) => t.stop());
      };

      mr.start(250);
      setStsIsRecording(true);
      setStsRecordingDuration(0);
      if (stsTimerRef.current) clearInterval(stsTimerRef.current);
      stsTimerRef.current = setInterval(() => {
        setStsRecordingDuration((prev) => prev + 1);
      }, 1000);
    } catch (err) {
      console.error('Error starting STS microphone recording:', err);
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
    setStsInputFileName(file.name);

    const reader = new FileReader();
    reader.onloadend = () => {
      const res = reader.result;
      if (typeof res !== 'string') {
        setStsError('Failed to read the selected audio file. Try another file.');
        return;
      }
      const b64 = res.includes(',') ? res.split(',')[1] : res;
      if (!b64) {
        setStsError('The selected audio file is empty. Choose a file with speech.');
        return;
      }
      setStsInputBase64(b64);
    };
    reader.onerror = () => setStsError('Failed to read the selected audio file. Try another file.');
    reader.readAsDataURL(file);
  };

  const handleCancelSts = () => {
    if (stsAbortRef.current) {
      stsAbortRef.current.abort();
      stsAbortRef.current = null;
    }
  };

  const handleConvertVoice = async () => {
    if (!stsInputBase64) return;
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

      const blob = await api.speechToSpeech({
        audio_base64: stsInputBase64,
        target_voice: selectedVoiceId,
        speed: stsSpeed,
        preserve_tempo: stsPreserveTempo,
        language: effectiveStsLang,
        instruct: instruct.trim() || undefined,
        seed: pinnedSeed ?? activeSeed,
        precision: audioPrecision,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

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
        if (!cloneTranscript.trim() || calibrationTranscriptSynced) {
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
          // Preprocess: 80Hz rumble cut, silence gating, -1.0 dBFS normalization, 24kHz 16-bit WAV
          const result = await AudioProcessor.preprocessForCloning(rawBlob);
          if (recordedAudioUrl) {
            URL.revokeObjectURL(recordedAudioUrl);
          }
          const url = URL.createObjectURL(result.wavBlob);
          setRecordedAudioUrl(url);
          setPreviewDuration(result.metrics.durationSeconds);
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
          setPreviewDuration(recordingSecondsRef.current);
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

  const resetRecording = () => {
    cleanupMicMonitoring();
    if (recordedAudioUrl) {
      URL.revokeObjectURL(recordedAudioUrl);
    }
    armCloneReferenceDetection();
    setRecordedAudioUrl(null);
    setPreviewCurrentTime(0);
    setPreviewDuration(0);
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

      setCloneFileName(file.name);
      setCloneError(null);
      setPreviewError(null);
      try {
        const result = await AudioProcessor.preprocessForCloning(file);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        setPreviewDuration(result.metrics.durationSeconds);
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
      try {
        const result = await AudioProcessor.preprocessForCloning(rawBlob);
        if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
        setRecordedAudioUrl(URL.createObjectURL(result.wavBlob));
        setPreviewDuration(result.metrics.durationSeconds);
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
        metadata: {
          num_step: refinementSteps.toString(),
          precision: audioPrecision.toString(),
          calibration_mode: isGuidedCalibration ? 'guided-script' : cloneCaptureStyle,
          ...(isGuidedCalibration ? { calibration_script_id: activeCalibrationScript.id } : {}),
        },
      });

      const newVoice: Voice = {
        id: res.id,
        name: `${cloneName} (Cloned)`,
        engine_id: 'qwen3-tts',
        language: res.language || resolvedLang,
        gender: cloneGender,
        sample_rate_hz: 24000,
        tags: ['cloned', 'zero-shot', 'cross-lingual'],
        description: `Zero-shot voice profile generated from ${additionalSamples.length > 0 ? `${1 + additionalSamples.length} reference samples` : 'reference sample'} (${res.language || resolvedLang})`,
        similarity_score: res.similarity_score,
        version: res.version,
        sample_count: res.sample_count,
      };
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
      setCalibrationScriptIdx(0);
      setCalibrationTranscriptSynced(false);
      setLanguageSearchTerm('');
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
        tags: ['designed', 'ai-archetype', 'zero-shot'],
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
        tags: ['blended', 'hybrid', 'zero-shot', 'cross-lingual'],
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

  const handleExportPersona = async (voiceId: string) => {
    try {
      const bundle = await api.exportPersona(voiceId);
      const jsonStr = JSON.stringify(bundle, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${voiceId}.voxpersona`;
      a.click();
      URL.revokeObjectURL(url);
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
      const demo = await AudioProcessor.createDemoReferenceSample(type);
      if (recordedAudioUrl) URL.revokeObjectURL(recordedAudioUrl);
      setRecordedAudioUrl(URL.createObjectURL(demo.wavBlob));
      setPreviewDuration(demo.metrics.durationSeconds);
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
      'qwen3-tts': 'Zero-shot clone',
      'mock-tts': 'Test tone',
    };
    const label = labels[engineId] || engineId;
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
    setShowCloneModal(true);
  };

  const cudaGpu = hardware?.hardware_profile?.gpus?.find((g) => g.has_cuda);
  const cpuOnlyOnCudaGpu = Boolean(
    cudaGpu &&
      runtimeStatus?.python_packages?.torch &&
      runtimeStatus?.python_packages?.cuda_torch === false
  );

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden bg-app relative">
      {/* Mobile backdrop for Voice Roster */}
      {showVoiceRoster && (
        <div
          className="fixed inset-0 z-30 bg-ink-1000/75 backdrop-blur-sm md:hidden"
          onClick={() => setShowVoiceRoster(false)}
          aria-hidden
        />
      )}

      {/* Voices List Sidebar */}
      <aside
        className={`${
          showVoiceRoster
            ? 'fixed inset-y-0 left-0 z-40 w-[min(280px,85vw)] flex shadow-elev2'
            : 'hidden'
        } md:static md:z-auto md:flex md:w-[224px] lg:w-[244px] md:shadow-none shrink-0 border-r border-line bg-surface flex-col h-full select-none`}
      >
        <div className="p-3 border-b border-line space-y-2.5">
          <button
            type="button"
            onClick={openCloneModalClean}
            className="vf-btn vf-btn-primary w-full justify-center h-9 text-xs shadow-elev1"
            title="Clone a new voice from microphone, file, or URL"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Clone New Voice</span>
          </button>

          <div className="grid grid-cols-3 gap-1.5 text-2xs">
            <button
              type="button"
              onClick={() => setShowDesignModal(true)}
              className="flex items-center justify-center gap-1 h-7 rounded-md bg-app hover:bg-elevated border border-line text-content-secondary hover:text-content font-medium transition-colors"
              title="Design synthetic voice from prompt"
            >
              <Wand2 className="w-3 h-3 text-brand shrink-0" />
              <span>Design</span>
            </button>
            <button
              type="button"
              onClick={() => setShowBlendModal(true)}
              className="flex items-center justify-center gap-1 h-7 rounded-md bg-app hover:bg-elevated border border-line text-content-secondary hover:text-content font-medium transition-colors"
              title="Blend two voice profiles"
            >
              <ArrowRightLeft className="w-3 h-3 text-info shrink-0" />
              <span>Blend</span>
            </button>
            <button
              type="button"
              onClick={() => personaFileInputRef.current?.click()}
              className="flex items-center justify-center gap-1 h-7 rounded-md bg-app hover:bg-elevated border border-line text-content-secondary hover:text-content font-medium transition-colors"
              title="Import .voxpersona bundle"
            >
              <FolderDown className="w-3 h-3 shrink-0" />
              <span>Import</span>
            </button>
          </div>

          <input
            ref={personaFileInputRef}
            type="file"
            accept=".voxpersona,.json"
            onChange={handleImportPersonaFile}
            className="hidden"
          />

          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
            <input
              type="text"
              aria-label="Search voices and languages"
              placeholder="Search voices, languages…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full h-8 bg-ink-900 border border-line rounded-lg pl-8 pr-3 text-xs text-content placeholder-content-muted focus:border-brand focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-4 gap-0.5 bg-ink-900 p-0.5 rounded-lg border border-line text-2xs">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'cloned', label: 'Cloned' },
                { id: 'neural', label: 'Neural' },
                { id: 'offline', label: 'Local' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setVoiceRosterFilter(tab.id)}
                className={`py-1 rounded-md font-medium transition-colors ${
                  voiceRosterFilter === tab.id
                    ? 'bg-elevated text-content shadow-elev1'
                    : 'text-content-muted hover:text-content-secondary'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-1.5 text-2xs">
            <select
              aria-label="Filter voices by language"
              value={voiceLangFilter}
              onChange={(e) => setVoiceLangFilter(e.target.value)}
              className="h-7 bg-ink-900 border border-line rounded-md px-1.5 font-mono text-content-secondary hover:border-line-strong focus:border-brand focus:outline-none cursor-pointer truncate"
              title="Filter voices by language"
            >
              <option value="all" className="bg-surface text-content">All langs</option>
              {availableVoiceLanguages.map((langCode) => (
                <option key={langCode} value={langCode} className="bg-surface text-content">
                  {langCode}
                </option>
              ))}
            </select>

            <select
              aria-label="Sort voices"
              value={voiceSortBy}
              onChange={(e) => setVoiceSortBy(e.target.value as any)}
              className="h-7 bg-ink-900 border border-line rounded-md px-1.5 font-mono text-content-secondary hover:border-line-strong focus:border-brand focus:outline-none cursor-pointer truncate"
              title="Sort voices"
            >
              <option value="recommended" className="bg-surface text-content">Recommended</option>
              <option value="fidelity" className="bg-surface text-content">Max Quality</option>
              <option value="az" className="bg-surface text-content">Name (A–Z)</option>
              <option value="za" className="bg-surface text-content">Name (Z–A)</option>
              <option value="language" className="bg-surface text-content">Language</option>
            </select>
          </div>
        </div>

          <div tabIndex={0} aria-label="Voice library list" className="flex-1 overflow-y-auto divide-y divide-line/60 pb-6 vf-scroll">
          {filteredVoices.length === 0 ? (
            <div className="p-4 text-center space-y-2.5">
              <p className="text-xs text-content-muted">
                {voiceRosterFilter === 'cloned' ? 'No cloned voices yet.' : 'No matching voices found.'}
              </p>
              {voiceRosterFilter === 'cloned' && (
                <button
                  type="button"
                  onClick={openCloneModalClean}
                  className="vf-btn vf-btn-primary h-7 text-2xs mx-auto"
                >
                  <Mic className="w-3 h-3" />
                  <span>Clone Voice</span>
                </button>
              )}
            </div>
          ) : (
            filteredVoices.map((voice) => {
            const selected = selectedVoiceId === voice.id;
            return (
            <div
              key={voice.id}
              onClick={() => handleSelectVoice(voice)}
              className={`px-3 py-2 cursor-pointer transition-colors relative group ${
                selected
                  ? 'bg-elevated border-l-2 border-brand'
                  : 'hover:bg-elevated/45'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <h4
                  title={voice.name}
                  className={`text-xs truncate flex-1 ${selected ? 'text-content font-semibold' : 'text-content-secondary group-hover:text-content'}`}
                >
                  {voice.name}
                </h4>
                <div className="flex items-center gap-1 shrink-0">
                  <span className="text-2xs font-mono text-content-muted vf-tnum">
                    {languageLabel(voice.language)}
                  </span>
                  {isCustomVoice(voice) && (
                    <button
                      type="button"
                      onClick={(e) => handleDeleteCustomVoice(voice.id, voice.name, e)}
                      className="p-1 rounded text-content-muted hover:text-danger hover:bg-danger/15 transition-colors opacity-0 group-hover:opacity-100"
                      title="Delete custom voice profile"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex items-center justify-between mt-0.5 text-2xs text-content-muted">
                <span className="truncate flex items-center gap-1" title={`${voice.engine_id} · ${voice.id}`}>
                  <span className="truncate">
                    {ENGINE_REFERENCE_MAP[voice.engine_id]?.name || voice.engine_id}
                  </span>
                  {(voice.id.toLowerCase().includes('x_low') || voice.id.toLowerCase().endsWith('-low')) && (
                    <span className="px-1 rounded bg-app border border-line text-[10px] text-content-muted">compact</span>
                  )}
                </span>
                {isCustomVoice(voice) && voice.similarity_score !== undefined && (
                  <span className={`font-mono vf-tnum ${voice.similarity_score >= 0.85 ? 'text-success' : 'text-brand'}`}>
                    {(voice.similarity_score * 100).toFixed(0)}% match
                  </span>
                )}
              </div>
            </div>
            );
          })
          )}
        </div>
      </aside>

      {/* Synthesis Playground */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
        {/* Clean Single-Row Studio Header */}
        <div className="shrink-0 px-3 sm:px-5 py-2.5 border-b border-line bg-surface/50 flex flex-wrap items-center justify-between gap-2 relative z-20">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setShowVoiceRoster(true)}
              className="vf-btn h-8 px-2.5 md:hidden shrink-0"
              aria-label="Browse voices"
            >
              <Mic className="w-3.5 h-3.5 text-brand" />
              <span>Voices</span>
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold text-content tracking-tight truncate">
                  {selectedVoice?.name || 'Selected Voice'}
                </h1>
                {selectedVoice && getEngineBadge(selectedVoice.engine_id)}
              </div>
              <div className="flex items-center gap-2 text-2xs text-content-muted font-mono vf-tnum mt-0.5">
                <span>{languageLabel(selectedVoice?.language)} · {selectedVoice?.sample_rate_hz} Hz</span>
                {selectedVoice && ENGINE_REFERENCE_MAP[selectedVoice.engine_id] && (() => {
                  const fit = assessEngineSystemFit(selectedVoice.engine_id, hardware);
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
              className="vf-btn h-8 px-2.5 text-brand border-brand/35 bg-brand/10 hover:bg-brand/15 hover:text-brand-strong"
              title="Open Voice Cloning Studio"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>Clone</span>
            </button>

            {/* TTS / Voice Changer Switch */}
            <div className="flex items-center bg-ink-900 p-0.5 rounded-lg border border-line">
              <button
                type="button"
                onClick={() => setStudioPlaygroundMode('tts')}
                className={`flex items-center gap-1.5 px-2 sm:px-2.5 h-7 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                  studioPlaygroundMode === 'tts'
                    ? 'bg-elevated text-content shadow-elev1'
                    : 'text-content-muted hover:text-content'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5 text-brand" />
                <span>Text to speech</span>
              </button>
              <button
                type="button"
                onClick={() => setStudioPlaygroundMode('sts')}
                title="Convert an existing recording into this voice (speech-to-speech)"
                className={`flex items-center gap-1.5 px-2 sm:px-2.5 h-7 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                  studioPlaygroundMode === 'sts'
                    ? 'bg-elevated text-content shadow-elev1'
                    : 'text-content-muted hover:text-content'
                }`}
              >
                <ArrowRightLeft className="w-3.5 h-3.5 text-info" />
                <span>Voice changer</span>
              </button>
            </div>

            {/* Studio Tools Menu (Lexicon, Manuscript, Presets, Persona, Tips, Refine) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowToolsMenu((v) => !v)}
                aria-expanded={showToolsMenu}
                className="vf-btn h-8"
              >
                <span>Tools</span>
                <ChevronDown className="w-3.5 h-3.5 text-content-muted" />
              </button>
              {showToolsMenu && (
                <div
                  className="absolute right-0 mt-1.5 w-56 rounded-xl bg-surface border border-line-strong shadow-elev2 p-1.5 space-y-0.5 z-50"
                  onMouseLeave={() => setShowToolsMenu(false)}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowPronunciationModal(true);
                      setShowToolsMenu(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
                  >
                    <BookA className="w-3.5 h-3.5 text-brand" />
                    <span>Pronunciation Lexicon</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowManuscriptModal(true);
                      setShowToolsMenu(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
                  >
                    <BookOpen className="w-3.5 h-3.5 text-success" />
                    <span>Audiobook Manuscript</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      presetFileInputRef.current?.click();
                      setShowToolsMenu(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
                  >
                    <Upload className="w-3.5 h-3.5 text-content-muted" />
                    <span>Upload Preset</span>
                  </button>
                  {selectedVoice && isCustomVoice(selectedVoice) && (
                    <button
                      type="button"
                      onClick={() => {
                        handleExportPersona(selectedVoice.id);
                        setShowToolsMenu(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
                    >
                      <Download className="w-3.5 h-3.5 text-content-muted" />
                      <span>Export .voxpersona</span>
                    </button>
                  )}
                  {selectedVoice && isCustomVoice(selectedVoice) && (
                    <button
                      type="button"
                      onClick={() => {
                        refineFileInputRef.current?.click();
                        setShowToolsMenu(false);
                      }}
                      disabled={isRefining}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-brand hover:bg-elevated text-left"
                    >
                      <FileUp className="w-3.5 h-3.5" />
                      <span>{isRefining ? 'Refining Voice…' : 'Refine Clone Sample'}</span>
                    </button>
                  )}
                  <div className="my-1 border-t border-line" />
                  <button
                    type="button"
                    onClick={() => {
                      setShowTipsModal(true);
                      setShowToolsMenu(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-content-secondary hover:text-content hover:bg-elevated text-left"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-info" />
                    <span>Voice Quality Tips</span>
                  </button>
                  {!neuralRunning &&
                    !neuralStarting &&
                    runtimeStatus?.python_packages.omnivoice && (
                      <button
                        type="button"
                        disabled={runtimeActionBusy !== null}
                        onClick={() => {
                          handleStartSidecarQuick('omnivoice', 9000);
                          setShowToolsMenu(false);
                        }}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs text-success hover:bg-elevated text-left"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>{runtimeActionBusy === 'start-omnivoice' ? 'Starting Sidecar…' : 'Start Neural Sidecar (:9000)'}</span>
                      </button>
                    )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setShowInspector((v) => !v)}
              className={`vf-btn h-8 ${showInspector ? 'bg-elevated text-content border-line-strong' : ''}`}
              title="Toggle Voice Tuning & Takes Inspector"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-brand" />
              <span className="hidden sm:inline">Inspector</span>
              {takes.length > 0 && (
                <span className="text-2xs font-mono text-brand vf-tnum">({takes.length})</span>
              )}
            </button>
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

        {/* Collapsible Engine Details & Docs Drawer (shown on demand) */}
        {showEngineGuide && selectedVoice && ENGINE_REFERENCE_MAP[selectedVoice.engine_id] && (() => {
          const engRef = ENGINE_REFERENCE_MAP[selectedVoice.engine_id];
          const fit = assessEngineSystemFit(selectedVoice.engine_id, hardware);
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
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-surface hover:bg-elevated text-info border border-line text-2xs font-mono"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>{engRef.docsLabel}</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setShowEngineGuide(false)}
                    className="vf-icon-btn w-6 h-6"
                    aria-label="Close engine guide"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <p className="text-2xs text-content-secondary">{engRef.description} — Match: <strong className="text-content">{fit.reason}</strong></p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 bg-surface border border-line rounded-lg p-2.5 text-2xs">
                <div className="space-y-0.5">
                  <div className="font-mono text-success">Pros</div>
                  {engRef.pros.map((p) => (
                    <div key={p} className="text-content-secondary">+ {p}</div>
                  ))}
                </div>
                <div className="space-y-0.5">
                  <div className="font-mono text-brand">Cons</div>
                  {engRef.cons.map((c) => (
                    <div key={c} className="text-content-secondary">− {c}</div>
                  ))}
                </div>
                <div className="space-y-0.5">
                  <div className="font-mono text-info">Best For</div>
                  {engRef.bestFor.map((b) => (
                    <div key={b} className="text-content-secondary">• {b}</div>
                  ))}
                </div>
              </div>
            </div>
          );
        })()}

        {/* Main 2-Pane Split: Center Script Stage + Right Tuning/Takes Inspector */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div className="flex-1 p-4 lg:p-5 overflow-y-auto vf-scroll">
            <div className="w-full max-w-4xl mx-auto space-y-3.5">
              {refineStatus && (
                <div className="p-2 rounded-lg bg-success/10 border border-success/30 text-success text-2xs font-mono">
                  {refineStatus}
                </div>
              )}

          {studioPlaygroundMode === 'sts' ? (
            <div className="p-6 rounded-2xl bg-ink-900 border border-brand/30 space-y-6 shadow-2xl animate-in fade-in duration-200">
              <div className="flex items-center justify-between border-b border-line pb-3">
                <div className="flex items-center space-x-2.5">
                  <span className="p-2 rounded-lg bg-brand/10 text-brand border border-brand/20">
                    <ArrowRightLeft className="w-5 h-5" />
                  </span>
                  <div>
                    <h3 className="text-sm font-bold text-content tracking-wider font-mono">
                      Voice Changer Studio (Speech-to-Speech)
                    </h3>
                      <p className="text-xs text-content-secondary mt-0.5">
                      Record or upload speech to convert timbre and vocal characteristics into <strong>{selectedVoice?.name || 'Selected Voice'}</strong>.
                    </p>
                  </div>
                </div>
                <div className="flex items-center space-x-2">
                  <span className="px-2.5 py-1 rounded-full bg-brand/10 border border-brand/20 text-brand text-2xs font-mono font-medium">
                    Zero-Latency Pipeline
                  </span>
                </div>
              </div>

              {/* Step 1: Input Audio */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Microphone Recording Card */}
                <div className="p-4 rounded-xl bg-surface border border-line flex flex-col justify-between space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono flex items-center gap-1.5">
                      <Mic className="w-4 h-4 text-brand" />
                      <span>Live Microphone Input</span>
                    </span>
                    {stsIsRecording && (
                      <span className="flex items-center space-x-1.5 text-danger text-xs font-mono font-bold animate-pulse">
                        <span className="w-2 h-2 rounded-full bg-danger" />
                        <span>00:{stsRecordingDuration.toString().padStart(2, '0')}</span>
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-center py-2">
                    {stsIsRecording ? (
                      <button
                        type="button"
                        onClick={handleStopStsRecording}
                        className="px-5 py-2.5 rounded-xl bg-danger hover:bg-danger text-content font-semibold text-xs flex items-center space-x-2 shadow-lg transition-transform active:scale-95"
                      >
                        <Square className="w-4 h-4 fill-white" />
                        <span>Stop Recording</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleStartStsRecording}
                        className="px-5 py-2.5 rounded-xl bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs flex items-center space-x-2 shadow-md transition-transform active:scale-95"
                      >
                        <Mic className="w-4 h-4" />
                        <span>Record Microphone</span>
                      </button>
                    )}
                  </div>

                    <p className="text-2xs text-content-muted text-center font-mono">
                    Speak naturally. Speech pauses and dynamics are preserved.
                  </p>
                </div>

                {/* File Upload Card */}
                <div className="p-4 rounded-xl bg-surface border border-line flex flex-col justify-between space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-content font-mono flex items-center gap-1.5">
                      <Upload className="w-4 h-4 text-info" />
                      <span>Audio File Input</span>
                    </span>
                      <span className="text-2xs text-content-muted font-mono">WAV, MP3, OGG, WEBM</span>
                  </div>

                  <div className="flex items-center justify-center py-2">
                    <button
                      type="button"
                      onClick={() => stsFileInputRef.current?.click()}
                      className="px-5 py-2.5 rounded-xl bg-elevated hover:bg-line text-content font-semibold text-xs flex items-center space-x-2 border border-line hover:border-info/50 transition-colors shadow"
                    >
                      <FileUp className="w-4 h-4 text-info" />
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
                    {stsInputFileName || 'No input audio loaded yet'}
                  </p>
                </div>
              </div>

              {/* Input Audio Preview Player */}
              {stsAudioUrl && (
                <div className="p-3 bg-surface rounded-xl border border-line flex items-center justify-between gap-3">
                  <div className="flex items-center space-x-2.5 truncate max-w-sm">
                    <span className="w-2 h-2 rounded-full bg-brand" />
                    <span className="text-xs text-content font-mono truncate">{stsInputFileName}</span>
                  </div>
                    <audio controls src={stsAudioUrl} className="h-8 w-64 rounded bg-app" />
                </div>
              )}

              {/* Controls: Speed & Tempo */}
              <div className="p-4 bg-surface rounded-xl border border-line grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-mono">
                <div>
                  <div className="flex justify-between text-content-secondary mb-1">
                    <span>Target Voice Playback Speed:</span>
                    <strong className="text-content">{stsSpeed.toFixed(2)}x</strong>
                  </div>
                  <input
                    type="range"
                    min="0.6"
                    max="1.8"
                    step="0.05"
                    value={stsSpeed}
                    onChange={(e) => setStsSpeed(parseFloat(e.target.value))}
                    className="w-full accent-brand"
                  />
                </div>

                <div className="flex items-center justify-between sm:justify-end sm:space-x-4">
                  <label className="flex items-center space-x-2 text-content-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={stsPreserveTempo}
                      onChange={(e) => setStsPreserveTempo(e.target.checked)}
                      className="accent-brand w-4 h-4"
                    />
                    <span>Preserve Natural Speech Tempo</span>
                  </label>
                </div>
              </div>

              {/* Action Button */}
              <div className="flex items-center space-x-3 pt-2">
                <button
                  type="button"
                  onClick={handleConvertVoice}
                  disabled={!stsInputBase64 || stsIsConverting}
                  className="flex items-center space-x-2 px-6 py-3 rounded-xl bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs transition-all shadow-md disabled:opacity-50 active:scale-95"
                >
                  {stsIsConverting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Converting Voice via Neural STS...</span>
                    </>
                  ) : (
                    <>
                      <ArrowRightLeft className="w-4 h-4" />
                      <span>Convert Voice to {selectedVoice?.name || 'Target Voice'}</span>
                    </>
                  )}
                </button>
                {stsIsConverting && (
                  <button
                    type="button"
                    onClick={handleCancelSts}
                    className="flex items-center space-x-1.5 px-4 py-3 rounded-xl bg-danger/15 hover:bg-danger/25 text-danger border border-danger/40 font-semibold text-xs transition-colors"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>Cancel</span>
                  </button>
                )}
              </div>
              {stsError && (
                <div className="p-3 rounded-xl bg-danger/40 border border-danger/40 text-danger text-xs flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <AlertTriangle className="w-4 h-4 text-danger shrink-0" />
                    <span>{stsError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStsError(null)}
                    className="text-danger/70 hover:text-danger p-1"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>

          {presetUploadStatus && (
            <div className="p-3 rounded-lg bg-info/15 border border-info/30 text-info text-xs font-mono flex items-center justify-between animate-in fade-in duration-150">
              <div className="flex items-center space-x-2">
                <CheckCircle2 className="w-4 h-4 text-info shrink-0" />
                <span>{presetUploadStatus}</span>
              </div>
              <button
                type="button"
                onClick={() => setPresetUploadStatus(null)}
                className="text-info/60 hover:text-info"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {runtimeActionInfo && (
            <div className="p-3 rounded-lg bg-success/10 border border-success/30 text-success text-xs flex items-center justify-between">
              <span>{runtimeActionInfo}</span>
              <button
                type="button"
                onClick={() => setRuntimeActionInfo(null)}
                className="text-success hover:text-content p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Contextual Engine Diagnostics & Actions */}
          {selectedVoice?.engine_id === 'piper-tts' && (() => {
            const voiceId = selectedVoice.id;
            const catalogModelId = voiceId === 'en_US-lessac-medium' ? 'piper-en-lessac-medium' : voiceId;
            const modelInstalled = Boolean(
              runtimeStatus?.installed_model_files.some(
                (f) => f === `${voiceId}.onnx` || f === `${catalogModelId}.onnx` || f === `piper-${voiceId}.onnx`
              )
            );
            const cliReady = Boolean(runtimeStatus?.piper_cli_available);
            return (
              <div className="p-3.5 rounded-lg bg-brand/10 border border-brand/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex items-start space-x-3">
                  <Layers className="w-4 h-4 text-brand flex-shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-brand">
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
                      className="px-2.5 py-1 rounded bg-success hover:bg-success text-ink-1000 font-semibold text-2xs transition-colors"
                    >
                      {runtimeActionBusy === 'install-piper' ? 'Installing Piper...' : 'Install Native Piper (No Python)'}
                    </button>
                  )}
                  {!modelInstalled && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallModelQuick(catalogModelId)}
                      className="px-2.5 py-1 rounded bg-brand/20 hover:bg-brand/30 text-brand border border-brand/40 font-semibold text-2xs transition-colors"
                    >
                      {runtimeActionBusy === `model-${catalogModelId}` ? 'Downloading...' : `Download ${voiceId}`}
                    </button>
                  )}
                  {onNavigateTab && (
                    <button
                      type="button"
                      onClick={() => onNavigateTab('catalog')}
                      className="px-2.5 py-1 rounded bg-elevated hover:bg-line text-content border border-line text-2xs"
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
                  ? 'bg-success/10 border-success/25'
                  : 'bg-info/10 border-info/30'
              }`}
            >
              <div className="flex items-start space-x-3">
                <Layers className="w-4 h-4 text-info flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-info">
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
                      className="px-2.5 py-1 rounded bg-success hover:bg-success text-ink-1000 font-semibold text-2xs transition-colors"
                    >
                      {runtimeActionBusy === 'start-kokoro' ? 'Starting...' : 'Start Kokoro Sidecar'}
                    </button>
                  ) : runtimeStatus?.python_available && (
                    <button
                      type="button"
                      disabled={runtimeActionBusy !== null}
                      onClick={() => handleInstallRuntimeQuick('kokoro')}
                      className="px-2.5 py-1 rounded bg-brand hover:bg-brand text-ink-1000 font-semibold text-2xs transition-colors"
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
                    className="px-2.5 py-1 rounded bg-elevated hover:bg-line text-content border border-line text-2xs"
                  >
                    Switch to Aria (Edge-TTS)
                  </button>
                </div>
              )}
            </div>
          )}

          {selectedVoice?.engine_id === 'openai-router' && (
            <div className="p-4 rounded-xl bg-surface border border-info/30 space-y-3.5 text-xs shadow-xl">
              <div className="flex items-center justify-between border-b border-line pb-2">
                <div className="flex items-center space-x-2 text-info font-semibold">
                  <Key className="w-4 h-4" />
                  <span>External Router Platform & Credentials</span>
                </div>
                  <span className="text-2xs font-mono text-content-muted">Stored in browser</span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Router Provider
                  </label>
                  <select
                    value={routerProvider}
                    onChange={(e) => handleProviderChange(e.target.value as any)}
                    className="w-full bg-app border border-line rounded px-2.5 py-1.5 text-content font-mono text-xs focus:border-info focus:outline-none cursor-pointer"
                  >
                    <option value="openrouter">OpenRouter (openrouter.ai)</option>
                    <option value="openai">OpenAI Direct (api.openai.com)</option>
                    <option value="groq">Groq Cloud (api.groq.com)</option>
                    <option value="together">Together AI (together.xyz)</option>
                    <option value="custom">Custom Server / Local URL</option>
                  </select>
                </div>

                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Exact Model ID *
                  </label>
                  <input
                    type="text"
                    value={routerModelInput}
                    onChange={(e) => setRouterModelInput(e.target.value)}
                    placeholder="e.g. openai/tts-1, tts-1"
                    className="w-full bg-app border border-line rounded px-2.5 py-1.5 text-content font-mono text-xs focus:border-info focus:outline-none"
                  />
                </div>
              </div>

              {routerProvider === 'custom' && (
                <div>
                  <label className="block text-2xs font-mono text-content-secondary mb-1">
                    Custom Base URL *
                  </label>
                  <input
                    type="text"
                    value={routerCustomUrl}
                    onChange={(e) => setRouterCustomUrl(e.target.value)}
                    placeholder="e.g. http://localhost:8000/v1 or https://my-proxy/v1"
                    className="w-full bg-app border border-line rounded px-2.5 py-1.5 text-content font-mono text-xs focus:border-info focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block text-2xs font-mono text-content-secondary mb-1">
                  API Key / Bearer Token *
                </label>
                <div className="flex items-center space-x-2">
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
                    className="flex-1 bg-app border border-line rounded px-3 py-1.5 text-xs text-content font-mono focus:border-info focus:outline-none"
                  />
                  <button
                    onClick={handleSaveRouterConfig}
                    className="px-3.5 py-1.5 rounded bg-info hover:bg-info text-ink-1000 font-semibold text-xs transition-colors flex items-center space-x-1"
                  >
                    {keySaved ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Saved!</span>
                      </>
                    ) : (
                      <span>Save Config</span>
                    )}
                  </button>
                </div>
              </div>

              {!isRouterConfigured && (
                <div className="p-2.5 rounded bg-brand/10 border border-brand/20 text-brand text-2xs font-mono flex items-center space-x-2">
                  <AlertTriangle className="w-4 h-4 text-brand shrink-0" />
                  <span>Enter API key and exact Model ID to enable external neural synthesis.</span>
                </div>
              )}
            </div>
          )}

          {selectedVoice?.engine_id === 'mock-tts' && (
            <div className="p-3 rounded-lg bg-slate-800/60 border border-slate-700 flex flex-wrap items-center justify-between gap-2 text-xs text-content-secondary">
              <div className="flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-brand flex-shrink-0" />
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
                className="px-2.5 py-1 rounded bg-brand/20 hover:bg-brand/30 text-brand border border-brand/40 text-2xs font-semibold"
              >
                Switch to Human Voice (Aria)
              </button>
            </div>
          )}

          <div className="space-y-3">
            {/* Compact 1-Line Multilingual & Sample Bar */}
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

            {/* Slim Dialect / Script Mismatch Strip (only shown when mismatched) */}
            {(detectedLang.isRomanizedDialect || (!isCustomVoice(selectedVoice) && detectedLang.suggestedVoiceId && !selectedVoice?.id.startsWith(detectedLang.code.split('-')[0]))) && (
              <div className="px-3 py-2 rounded-lg bg-surface border border-brand/30 text-xs flex flex-wrap items-center justify-between gap-2">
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
                        className="vf-btn vf-tint-brand h-7 text-2xs"
                        title="Transliterate Romanized dialect directly into native script"
                      >
                        <ArrowRightLeft className="w-3 h-3" />
                        <span>Transliterate</span>
                      </button>
                      <label className="inline-flex items-center gap-1 text-2xs font-mono text-content-secondary cursor-pointer px-2 h-7 rounded-md bg-ink-900 border border-line">
                        <input
                          type="checkbox"
                          checked={autoTransliterateOnSynth}
                          onChange={(e) => setAutoTransliterateOnSynth(e.target.checked)}
                          className="accent-brand w-3 h-3"
                        />
                        <span>Auto</span>
                      </label>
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
                <div className="px-3 py-2 rounded-lg bg-info/10 border border-info/30 text-info text-2xs flex flex-wrap items-center justify-between gap-2">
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
                    className="vf-btn h-7 text-2xs border-info/40 text-info"
                  >
                    Use Indian English
                  </button>
                </div>
              )}

            {/* Transliteration Toast Alert */}
            {transliterateToast && (
              <div className="p-2 rounded-lg bg-success/15 border border-success/35 text-success text-xs font-mono flex items-center gap-2">
                <Check className="w-3.5 h-3.5 shrink-0" />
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
                    ? 'bg-danger/15 border-danger/35 text-danger'
                    : 'bg-success/15 border-success/35 text-success'
                }`}
              >
                {labToast.isError ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Check className="w-3.5 h-3.5 shrink-0" />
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
                  <div className="px-3.5 py-2.5 rounded-lg bg-brand/10 border border-brand/30 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-content-secondary min-w-0">
                      <AlertTriangle className="w-4 h-4 text-brand shrink-0" />
                      <span>
                        <strong className="text-content">CPU-only PyTorch detected</strong> while {cudaGpu?.name} is present — enable CUDA wheels for ~10× faster cloning.
                        {neuralRunning && neuralReady && (
                          <>
                            {' '}
                            Neural sidecar is active on {neuralBackendLabel || neuralSidecar?.backend}.
                          </>
                        )}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => dispatch(setWizardOpen(true))}
                      className="vf-btn vf-btn-primary h-7 text-2xs shrink-0"
                    >
                      <span>Enable GPU CUDA</span>
                    </button>
                  </div>
                );
              }

              if (selectedVoice?.engine_id === 'qwen3-tts' && runtimeStatus) {
                const canStartIndic = Boolean(isIndicPrompt && runtimeStatus?.python_packages?.indicf5);
                const canStartOmni = Boolean(runtimeStatus?.python_packages?.omnivoice);
                const backendLabel = neuralBackendLabel || neuralSidecar?.backend || '';
                const deviceName = neuralSidecar?.device_name ? ` (${neuralSidecar.device_name})` : '';
                if (neuralStarting) {
                  return (
                    <div className="px-3.5 py-2.5 rounded-lg bg-brand/10 border border-brand/30 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Loader2 className="w-4 h-4 text-brand shrink-0 animate-spin" />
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
                    <div className="px-3.5 py-2.5 rounded-lg bg-brand/10 border border-brand/30 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <AlertTriangle className="w-4 h-4 text-brand shrink-0" />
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
                    <div className="px-3.5 py-2 rounded-lg bg-success/10 border border-success/30 text-2xs flex flex-wrap items-center justify-between gap-2">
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
                    <div className="px-3.5 py-2.5 rounded-lg bg-brand/10 border border-brand/30 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-content-secondary min-w-0">
                        <Sparkles className="w-4 h-4 text-brand shrink-0" />
                        <span>
                          <strong className="text-content">Sidecar offline:</strong>{' '}
                          {canStartOmni
                            ? 'OmniVoice is installed but the sidecar is not running. Start it to use neural cloning instead of the lightweight acoustic fallback.'
                            : canStartIndic
                            ? 'start IndicF5 (:9000) for studio Indic cloning accuracy.'
                            : 'install OmniVoice / IndicF5 in Runtime Setup for full neural cloning fidelity.'}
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
                      <Gauge className="w-4 h-4 text-brand shrink-0" />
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
                      className="vf-btn h-7 text-2xs border-brand/40 text-brand shrink-0"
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
                      className="vf-btn h-7 text-2xs border-brand/40 text-brand shrink-0"
                    >
                      Optimize Indic Phrasing
                    </button>
                  </div>
                );
              }
              return null;
            })()}

            {/* Calm, Elevated Script Editor Card */}
            <div className="bg-surface border border-line rounded-xl overflow-hidden flex flex-col focus-within:border-line-strong transition-colors shadow-elev1">
              <textarea
                aria-label="Text to synthesize"
                dir="auto"
                rows={8}
                value={text}
                onChange={(e) => setText(e.target.value)}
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

              {showEmotionTags && (
                <div className="px-4 py-2 border-t border-line bg-ink-900/60 flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs font-mono text-content-muted mr-1">Insert tag:</span>
                  {[
                    '[whisper]',
                    '[laugh]',
                    '[chuckle]',
                    '[gasp]',
                    '[sigh]',
                    '[cough]',
                    '[groan]',
                    '[sniff]',
                    '[clear throat]',
                    '[/whisper]',
                  ].map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => handleInsertTag(tag)}
                      className="px-2 py-0.5 rounded bg-elevated hover:bg-brand/20 text-content-secondary hover:text-brand border border-line hover:border-brand/40 text-2xs font-mono transition-colors"
                      title={`Insert ${tag} into speech prompt`}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              )}

              <div className="px-4 py-2.5 border-t border-line bg-ink-900/50 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2.5 text-2xs text-content-muted">
                  <span className="font-mono vf-tnum">{text.length} chars · {text.trim().split(/\s+/).filter(Boolean).length} words</span>
                  {activePresetId && (
                    <span className="text-brand truncate max-w-[140px]">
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
                        onClick={handleGenerate}
                        disabled={isGenerating || !text.trim()}
                        className="vf-btn vf-btn-primary h-8 px-4 shadow-elev1"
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
                    <span className="text-2xs text-brand">Configure API Key above to generate</span>
                  ))}
              </div>
            </div>
          </div>

          {/* Pro Studio Mastering Rack & Multilingual Cadence Humanizer */}
          {studioMode && (
            <div className="rounded-xl bg-ink-900 border border-brand/30 overflow-hidden shadow-2xl transition-all animate-in fade-in duration-200">
              {/* Rack Header Tabs */}
              <div className="bg-surface border-b border-line px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center space-x-2">
                  <div className="p-1 rounded bg-brand/20 border border-brand/40 text-brand">
                    <Radio className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-content flex items-center space-x-2">
                      <span>VoxForge Pro Studio mastering rack</span>
                        <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-brand/20 text-brand border border-brand/30">
                        DSP 24kHz
                      </span>
                    </h3>
                      <p className="text-2xs text-content-secondary font-mono">
                      Analog harmonics, 4-band parametric EQ, acoustic convolution & multilingual humanizer
                    </p>
                  </div>
                </div>

                <div className="flex items-center space-x-2">
                  <div className="flex bg-app p-1 rounded-lg border border-line">
                    <button
                      type="button"
                      onClick={() => setActiveStudioTab('mastering')}
                      className={`flex items-center space-x-1.5 px-3 py-1 rounded text-xs font-mono transition-colors ${
                        activeStudioTab === 'mastering'
                          ? 'bg-brand text-ink-1000 font-semibold shadow'
                          : 'text-content-secondary hover:text-content'
                      }`}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      <span>Analog Warmth & EQ</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveStudioTab('slang')}
                      className={`flex items-center space-x-1.5 px-3 py-1 rounded text-xs font-mono transition-colors ${
                        activeStudioTab === 'slang'
                          ? 'bg-brand text-content font-semibold shadow'
                          : 'text-content-secondary hover:text-content'
                      }`}
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <span>Multilingual Slang ({MULTILINGUAL_SLANG_PRESETS.length})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveStudioTab('presets')}
                      className={`flex items-center space-x-1.5 px-3 py-1 rounded text-xs font-mono transition-colors ${
                        activeStudioTab === 'presets'
                          ? 'bg-info text-ink-1000 font-semibold shadow'
                          : 'text-content-secondary hover:text-content'
                      }`}
                    >
                      <FolderDown className="w-3.5 h-3.5" />
                      <span>Custom Presets ({customPresets.length})</span>
                    </button>
                  </div>

                    <label className="flex items-center space-x-1.5 text-xs font-mono cursor-pointer px-2 py-1 rounded bg-app border border-line text-content-secondary">
                    <input
                      type="checkbox"
                      checked={studioConfig.enabled}
                      onChange={(e) =>
                        setStudioConfig((prev) => ({ ...prev, enabled: e.target.checked }))
                      }
                      className="accent-brand w-3.5 h-3.5"
                    />
                    <span>Master DSP: <strong className={studioConfig.enabled ? 'text-brand' : 'text-content-muted'}>{studioConfig.enabled ? 'Active' : 'Bypass'}</strong></span>
                  </label>
                </div>
              </div>

              {/* Tab 1: Analog Warmth & Mastering DSP */}
              {activeStudioTab === 'mastering' && (
                <div className="p-4 space-y-4">
                  {/* Quick Preset Bar */}
                  <div className="flex items-center justify-between bg-surface p-2.5 rounded-lg border border-line text-xs">
                    <span className="text-2xs font-mono text-content-secondary flex items-center space-x-1">
                      <Wand2 className="w-3 h-3 text-brand" />
                      <span>Master Presets:</span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          applyMasteringPreset('intimate');
                          setInstruct('intimate close-mic narration with warm chest clarity');
                        }}
                        className="px-2.5 py-1 rounded bg-brand/15 hover:bg-brand/25 text-brand border border-brand/35 text-2xs font-mono transition-colors"
                        title="Apply +3.5 dB low warmth, -1.5 dB harshness dip, and -4.5 dB close-mic air contour"
                      >
                        Close-Mic Intimate
                      </button>
                      <button
                        type="button"
                        onClick={() => applyMasteringPreset('podcast')}
                        className="px-2.5 py-1 rounded bg-elevated hover:bg-brand/20 text-content-secondary hover:text-brand border border-line text-2xs font-mono transition-colors"
                      >
                        Warm Podcast
                      </button>
                      <button
                        type="button"
                        onClick={() => applyMasteringPreset('radio')}
                        className="px-2.5 py-1 rounded bg-elevated hover:bg-brand/20 text-content-secondary hover:text-brand border border-line text-2xs font-mono transition-colors"
                      >
                        Broadcast DJ
                      </button>
                      <button
                        type="button"
                        onClick={() => applyMasteringPreset('audiophile')}
                        className="px-2.5 py-1 rounded bg-elevated hover:bg-brand/20 text-content-secondary hover:text-brand border border-line text-2xs font-mono transition-colors"
                      >
                        Audiophile Crisp
                      </button>
                      <button
                        type="button"
                        onClick={() => applyMasteringPreset('flat')}
                        className="px-2.5 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content border border-line text-2xs font-mono transition-colors"
                      >
                        Reset Flat
                      </button>
                    </div>
                  </div>

                  {/* Parameter Sliders Grid */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    {/* Tube Warmth Saturation */}
                    <div className="bg-surface p-3 rounded-lg border border-line space-y-2">
                      <div className="flex justify-between text-xs font-mono">
                        <span className="text-content-secondary">Tube Warmth</span>
                        <span className="text-brand font-bold">{studioConfig.tubeDrive}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="100"
                        step="1"
                        value={studioConfig.tubeDrive}
                        onChange={(e) =>
                          setStudioConfig((prev) => ({
                            ...prev,
                            tubeDrive: parseInt(e.target.value, 10),
                          }))
                        }
                        className="w-full accent-brand cursor-pointer"
                      />
                      <p className="text-2xs text-content-muted font-mono leading-tight">
                        Analog 2nd/3rd harmonics & soft-clipping tape drive
                      </p>
                    </div>

                    {/* De-Esser */}
                    <div className="bg-surface p-3 rounded-lg border border-line space-y-2">
                      <div className="flex justify-between text-xs font-mono">
                        <span className="text-content-secondary">De-Esser (6.5kHz)</span>
                        <span className="text-info font-bold">{studioConfig.deEsserStrength}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="100"
                        step="1"
                        value={studioConfig.deEsserStrength}
                        onChange={(e) =>
                          setStudioConfig((prev) => ({
                            ...prev,
                            deEsserStrength: parseInt(e.target.value, 10),
                          }))
                        }
                        className="w-full accent-info cursor-pointer"
                      />
                      <p className="text-2xs text-content-muted font-mono leading-tight">
                        Attenuates harsh sibilants and mic clicks
                      </p>
                    </div>

                    {/* Room Reverb Simulator */}
                    <div className="bg-surface p-3 rounded-lg border border-line space-y-2">
                      <div className="flex justify-between text-xs font-mono">
                        <span className="text-content-secondary">Acoustic Room</span>
                        <span className="text-brand font-bold">{studioConfig.reverbMix}%</span>
                      </div>
                      <select
                        value={studioConfig.roomReverb}
                        onChange={(e) =>
                          setStudioConfig((prev) => ({
                            ...prev,
                            roomReverb: e.target.value as any,
                          }))
                        }
                        className="w-full bg-app border border-line rounded px-2 py-1 text-xs text-content font-mono cursor-pointer"
                      >
                        <option value="dry">Dry Booth (Anechoic)</option>
                        <option value="booth">Vocal Booth (Short)</option>
                        <option value="podcast">Podcast Studio</option>
                        <option value="broadcast">Live Broadcast Room</option>
                        <option value="hall">Scoring Hall (Lush)</option>
                      </select>
                      <input
                        type="range"
                        min="0"
                        max="40"
                        step="1"
                        value={studioConfig.reverbMix}
                        onChange={(e) =>
                          setStudioConfig((prev) => ({
                            ...prev,
                            reverbMix: parseInt(e.target.value, 10),
                          }))
                        }
                        className="w-full accent-brand cursor-pointer"
                      />
                    </div>

                    {/* Compressor & Limiter */}
                    <div className="bg-surface p-3 rounded-lg border border-line space-y-2">
                      <div className="flex justify-between text-xs font-mono">
                        <span className="text-content-secondary">Broadcast Limiter</span>
                        <span className="text-success font-bold">{studioConfig.compressorRatio}:1</span>
                      </div>
                      <input
                        type="range"
                        min="1"
                        max="8"
                        step="0.5"
                        value={studioConfig.compressorRatio}
                        onChange={(e) =>
                          setStudioConfig((prev) => ({
                            ...prev,
                            compressorRatio: parseFloat(e.target.value),
                          }))
                        }
                        className="w-full accent-success cursor-pointer"
                      />
                      <div className="flex justify-between text-2xs text-content-muted font-mono">
                        <span>Makeup: +{studioConfig.makeupGainDb}dB</span>
                        <span>Rumble: 80Hz Cut</span>
                      </div>
                    </div>
                  </div>

                  {/* 4-Band Parametric Mastering EQ */}
                  <div className="bg-surface p-3 rounded-lg border border-line space-y-3">
                    <div className="flex items-center justify-between text-xs font-mono">
                      <span className="text-content-secondary font-semibold flex items-center space-x-1.5">
                        <Activity className="w-3.5 h-3.5 text-brand" />
                        <span>4-Band Parametric Mastering Equalizer</span>
                      </span>
                        <span className="text-2xs text-brand/80 bg-brand/10 px-2 py-0.5 rounded border border-brand/20">
                        80Hz High-Pass Active
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-4">
                      <div>
                        <div className="flex justify-between text-2xs font-mono mb-1">
                          <span className="text-content-secondary">Low Warmth (120Hz)</span>
                          <span className="text-content">
                            {studioConfig.lowWarmthGainDb > 0 ? `+${studioConfig.lowWarmthGainDb}` : studioConfig.lowWarmthGainDb} dB
                          </span>
                        </div>
                        <input
                          type="range"
                          min="-6"
                          max="10"
                          step="0.5"
                          value={studioConfig.lowWarmthGainDb}
                          onChange={(e) =>
                            setStudioConfig((prev) => ({
                              ...prev,
                              lowWarmthGainDb: parseFloat(e.target.value),
                            }))
                          }
                          className="w-full accent-brand cursor-pointer"
                        />
                        <span className="text-2xs text-content-muted font-mono">Chest resonance</span>
                      </div>

                      <div>
                        <div className="flex justify-between text-2xs font-mono mb-1">
                          <span className="text-content-secondary">Mid Presence (1.2kHz)</span>
                          <span className="text-content">
                            {studioConfig.midPresenceGainDb > 0 ? `+${studioConfig.midPresenceGainDb}` : studioConfig.midPresenceGainDb} dB
                          </span>
                        </div>
                        <input
                          type="range"
                          min="-6"
                          max="10"
                          step="0.5"
                          value={studioConfig.midPresenceGainDb}
                          onChange={(e) =>
                            setStudioConfig((prev) => ({
                              ...prev,
                              midPresenceGainDb: parseFloat(e.target.value),
                            }))
                          }
                          className="w-full accent-brand cursor-pointer"
                        />
                        <span className="text-2xs text-content-muted font-mono">Vocal intelligibility</span>
                      </div>

                      <div>
                        <div className="flex justify-between text-2xs font-mono mb-1">
                          <span className="text-content-secondary">High Air (10kHz)</span>
                          <span className="text-content">
                            {studioConfig.highAirGainDb > 0 ? `+${studioConfig.highAirGainDb}` : studioConfig.highAirGainDb} dB
                          </span>
                        </div>
                        <input
                          type="range"
                          min="-6"
                          max="10"
                          step="0.5"
                          value={studioConfig.highAirGainDb}
                          onChange={(e) =>
                            setStudioConfig((prev) => ({
                              ...prev,
                              highAirGainDb: parseFloat(e.target.value),
                            }))
                          }
                          className="w-full accent-brand cursor-pointer"
                        />
                        <span className="text-2xs text-content-muted font-mono">Sheen & breath fidelity</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 2: Multilingual Slang & Human Cadence */}
              {activeStudioTab === 'slang' && (
                <div className="p-4 space-y-4">
                  {/* Human Cadence Micro-Pause Option */}
                  <div className="flex items-start justify-between bg-surface p-3 rounded-lg border border-line">
                    <div className="space-y-1">
                      <div className="flex items-center space-x-2">
                        <input
                          type="checkbox"
                          id="humanizeCadenceCheck"
                          checked={humanizeCadence}
                          onChange={(e) => setHumanizeCadence(e.target.checked)}
                          className="accent-brand w-4 h-4 cursor-pointer mt-0.5"
                        />
                        <label
                          htmlFor="humanizeCadenceCheck"
                          className="text-xs font-bold text-content cursor-pointer"
                        >
                          Conversational Cadence & Micro-Pause Humanizer
                        </label>
                      </div>
                        <p className="text-2xs text-content-secondary leading-relaxed pl-6">
                        Eliminates rigid robotic monotony by synthesizing natural breath points, micro-pauses at conjunctions (and, but, because), and natural sentence cadence.
                      </p>
                    </div>
                      <span className="text-2xs font-mono px-2 py-0.5 rounded bg-brand/20 text-brand border border-brand/30 shrink-0">
                      Anti-Robotic
                    </span>
                  </div>

                  {/* Slang Dialect Cards Grid */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-mono text-content-secondary font-semibold">
                        Global Slang & Dialect Presets (Click to Apply)
                      </span>
                        <span className="text-2xs text-content-muted font-mono">
                        10 Languages Supported
                      </span>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto pr-1">
                      {MULTILINGUAL_SLANG_PRESETS.map((preset) => {
                        const isSelected = selectedSlangId === preset.id;
                        return (
                          <div
                            key={preset.id}
                            onClick={() => handleApplySlangPreset(preset)}
                            className={`p-3 rounded-lg border text-left cursor-pointer transition-all ${
                              isSelected
                                ? 'bg-brand/15 border-brand/50 shadow-md'
                                : 'bg-surface border-line hover:border-brand/30 hover:bg-surface-2'
                            }`}
                          >
                            <div className="flex items-center justify-between mb-1">
                              <div className="flex items-center space-x-1.5">
                                <span className="text-base">{preset.flag}</span>
                                <span className="text-xs font-bold text-content">{preset.dialect}</span>
                              </div>
                                <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-content-secondary border border-line">
                                {preset.langCode}
                              </span>
                            </div>

                              <p className="text-2xs text-content-secondary line-clamp-2 italic mb-1.5">
                              "{preset.sampleText}"
                            </p>

                              <div className="flex items-center justify-between text-2xs font-mono text-content-muted">
                              <span>💡 {preset.cadenceHints}</span>
                              <span className="text-brand font-semibold">
                                {preset.speed}x / {preset.pitch > 0 ? `+${preset.pitch}` : preset.pitch}st
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 3: Custom Presets & Upload */}
              {activeStudioTab === 'presets' && (
                <div className="p-4 space-y-4">
                  {/* Upload Dropzone */}
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDraggingPreset(true);
                    }}
                    onDragLeave={() => setIsDraggingPreset(false)}
                    onDrop={handlePresetDrop}
                    onClick={() => presetFileInputRef.current?.click()}
                    className={`p-6 rounded-xl border-2 border-dashed text-center cursor-pointer transition-all ${
                      isDraggingPreset
                        ? 'border-info bg-info/20 scale-[1.01]'
                        : 'border-line bg-surface hover:border-info/50 hover:bg-info/5'
                    }`}
                  >
                    <div className="flex flex-col items-center justify-center space-y-2">
                      <div className="p-2.5 rounded-full bg-info/10 border border-info/30 text-info">
                        <FileUp className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-content flex items-center justify-center space-x-1.5">
                          <span>Drop custom voice preset file here or click to browse</span>
                            <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-info/20 text-info border border-info/30">
                            .json / .voxpreset
                          </span>
                        </div>
                          <p className="text-2xs text-content-secondary mt-1 max-w-md mx-auto">
                          Upload complete studio presets containing voice ID, speed, pitch, analog warmth, 4-band mastering EQ, and acoustic reverb settings.
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Save Current Configuration Row */}
                  <div className="bg-surface p-3 rounded-lg border border-line flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center space-x-2">
                      <Save className="w-4 h-4 text-brand shrink-0" />
                      <span className="text-xs font-semibold text-content">Save Current Setup:</span>
                    </div>
                    <div className="flex-1 flex items-center space-x-2 min-w-0 sm:min-w-[240px]">
                      <input
                        type="text"
                        value={newPresetName}
                        onChange={(e) => setNewPresetName(e.target.value)}
                        placeholder="Preset Name (e.g. My Warm Podcast Studio)"
                        className="flex-1 bg-app border border-line rounded px-3 py-1.5 text-xs text-content font-mono focus:border-brand focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={handleSaveCurrentPreset}
                        className="px-3 py-1.5 rounded bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs font-mono transition-colors flex items-center space-x-1.5 shrink-0"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Save Preset</span>
                      </button>
                    </div>
                  </div>

                  {/* Presets List */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-mono text-content-secondary font-semibold flex items-center space-x-1.5">
                        <FolderDown className="w-3.5 h-3.5 text-info" />
                        <span>Saved & Uploaded Presets ({customPresets.length})</span>
                      </span>
                        <span className="text-2xs text-content-muted font-mono">
                        Stored in browser & ready for export
                      </span>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-72 overflow-y-auto pr-1">
                      {customPresets.map((preset) => {
                        const isActive = activePresetId === preset.id;
                        return (
                          <div
                            key={preset.id}
                            className={`p-3.5 rounded-lg border text-left transition-all ${
                              isActive
                                ? 'bg-info/15 border-info/60 shadow-lg shadow-info/10'
                                : 'bg-surface border-line hover:border-line-strong hover:bg-surface-2'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2 mb-1.5">
                              <div>
                                <h4 className="text-xs font-bold text-content flex items-center space-x-1.5">
                                  <span>{preset.name}</span>
                                  {isActive && (
                                    <span className="px-1.5 py-0.5 rounded text-2xs font-mono bg-info text-ink-1000 font-bold">
                                      ACTIVE
                                    </span>
                                  )}
                                </h4>
                                  <p className="text-2xs text-content-secondary font-mono mt-0.5">
                                  Voice: {preset.voiceName || preset.voiceId} ({preset.language || 'en-US'})
                                </p>
                              </div>
                                <span className="text-2xs font-mono text-content-muted shrink-0">
                                {preset.author || 'User'}
                              </span>
                            </div>

                            {preset.description && (
                              <p className="text-2xs text-content-secondary line-clamp-1 mb-2">
                                {preset.description}
                              </p>
                            )}

                            {/* Preset parameter badges */}
                            <div className="flex flex-wrap gap-1 mb-3">
                              <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-brand border border-brand/20">
                                Warmth: {preset.studioConfig?.tubeDrive ?? 35}%
                              </span>
                                <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-brand border border-brand/20">
                                Room: {preset.studioConfig?.roomReverb || 'booth'}
                              </span>
                                <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-success border border-success/20">
                                Speed: {preset.speed}x
                              </span>
                                <span className="text-2xs font-mono px-1.5 py-0.5 rounded bg-app text-info border border-info/20">
                                Pitch: {preset.pitch > 0 ? `+${preset.pitch}` : preset.pitch}st
                              </span>
                            </div>

                            {/* Action Buttons */}
                            <div className="flex items-center justify-between border-t border-line pt-2 text-xs font-mono">
                              <button
                                type="button"
                                onClick={() => handleApplyCustomPreset(preset)}
                                className={`px-2.5 py-1 rounded text-2xs font-semibold transition-colors flex items-center space-x-1 ${
                                  isActive
                                    ? 'bg-info text-ink-1000'
                                    : 'bg-info/20 text-info hover:bg-info hover:text-ink-1000'
                                }`}
                              >
                                <Play className="w-3 h-3 fill-current" />
                                <span>{isActive ? 'Loaded' : 'Load Preset'}</span>
                              </button>

                              <div className="flex items-center space-x-1.5">
                                <button
                                  type="button"
                                  onClick={(e) => handleExportPreset(preset, e)}
                                  className="p-1.5 rounded hover:bg-line text-content-secondary hover:text-content transition-colors"
                                  title="Export & download preset as .json"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => handleDeletePreset(preset.id, e)}
                                  className="p-1.5 rounded hover:bg-danger/20 text-content-muted hover:text-danger transition-colors"
                                  title="Delete preset"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-4">
            {slowRenderNotice && (
              <div className="p-3 rounded-xl bg-brand/10 border border-brand/30 flex flex-wrap items-center justify-between gap-2.5 text-xs font-mono text-brand animate-in fade-in duration-150">
                <div className="flex items-center space-x-2">
                  <Gauge className="w-4 h-4 text-brand shrink-0" />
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
                    className="px-2.5 py-1 rounded bg-brand text-ink-1000 font-semibold text-xs hover:bg-brand transition-colors"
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
              <div className="p-3 rounded-xl bg-danger/40 border border-danger/40 text-danger text-xs flex items-center justify-between animate-in fade-in duration-150">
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
              <div className="p-3 rounded-xl bg-slate-800/70 border border-slate-600/40 text-slate-300 text-xs flex items-center justify-between">
                <span>{synthNotice}</span>
                <button
                  type="button"
                  onClick={() => setSynthNotice(null)}
                  className="text-slate-400 hover:text-content p-1"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {studioPlaygroundMode === 'tts' && !canGenerate && (
                <div className="p-4 rounded-xl bg-brand/10 border border-brand/30 flex items-start space-x-3 text-xs text-brand font-mono">
                  <AlertTriangle className="w-5 h-5 text-brand shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-content">Generate Audio Hidden: Router Setup Required</div>
                      <div className="text-2xs text-content-secondary mt-1 leading-relaxed">
                      This voice routes through an external API. Add your working API key and exact Model ID in the configuration panel above to unlock audio generation.
                    </div>
                  </div>
                </div>
            )}

          {!audioUrl && takes.length === 0 && (
            <div className="mt-3 flex items-start gap-3 rounded-lg border border-line bg-ink-900/60 px-3.5 py-3">
              <Wand2 className="w-4 h-4 text-brand mt-0.5 shrink-0" />
              <div className="text-2xs text-content-secondary leading-relaxed space-y-1">
                <p className="text-xs text-content font-medium">Nothing rendered yet</p>
                <p>
                  Pick a voice in the roster, write the script, then press{' '}
                  <kbd className="px-1 py-0.5 rounded border border-line bg-app font-mono text-[10px]">Ctrl</kbd>
                  {' + '}
                  <kbd className="px-1 py-0.5 rounded border border-line bg-app font-mono text-[10px]">Enter</kbd>{' '}
                  or hit <span className="text-brand">Generate Audio</span>.
                </p>
                <p className="text-content-muted">
                  Cloned voices stay under the <span className="text-content-secondary">Cloned</span> tab; installed
                  local engines appear under <span className="text-content-secondary">Local</span>.
                </p>
              </div>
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
                  className="p-3 rounded-xl bg-danger/10 border border-danger/30 text-danger text-xs flex items-start justify-between gap-3"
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
                <div className="p-3.5 rounded-xl bg-app border border-line space-y-2.5 animate-in fade-in duration-150">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center space-x-2">
                      <ShieldCheck className={`w-4 h-4 ${signalReport.is_clean ? 'text-success' : 'text-brand'}`} />
                      <span className="text-xs font-bold text-content font-mono tracking-wider">
                        Signal Health Diagnostic Report
                      </span>
                    </div>
                    <div className="flex items-center space-x-2">
                      <span className={`text-2xs font-mono px-2 py-0.5 rounded font-semibold ${
                        signalReport.is_clean
                          ? 'bg-success/20 text-success border border-success/30'
                          : 'bg-brand/20 text-brand border border-brand/30'
                      }`}>
                        {signalReport.is_clean ? '✓ CLEAN SIGNAL' : `⚠ ${signalReport.warnings_count} ANOMALIES`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSignalReport(null)}
                        className="text-content-muted hover:text-content p-1"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-2xs font-mono">
                      <div className="bg-surface p-2 rounded border border-elevated">
                        <span className="text-content-muted block">Peak Level</span>
                      <span className="text-content font-bold">{signalReport.metrics.peak_dbfs.toFixed(1)} dBFS</span>
                    </div>
                      <div className="bg-surface p-2 rounded border border-elevated">
                        <span className="text-content-muted block">RMS Energy</span>
                      <span className="text-content font-bold">{signalReport.metrics.rms_dbfs.toFixed(1)} dBFS</span>
                    </div>
                      <div className="bg-surface p-2 rounded border border-elevated">
                        <span className="text-content-muted block">Est. SNR</span>
                      <span className="text-content font-bold">{signalReport.metrics.snr_estimate_db.toFixed(1)} dB</span>
                    </div>
                      <div className="bg-surface p-2 rounded border border-elevated">
                        <span className="text-content-muted block">Duration / Rate</span>
                      <span className="text-content font-bold">{signalReport.metrics.duration_seconds.toFixed(2)}s @ {signalReport.metrics.sample_rate / 1000}kHz</span>
                    </div>
                  </div>

                  {signalReport.anomalies.length > 0 ? (
                    <div className="space-y-1.5 max-h-36 overflow-y-auto">
                      {signalReport.anomalies.map((anomaly: any, idx: number) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between p-2 rounded bg-surface border border-line text-2xs"
                        >
                          <div className="flex items-center space-x-2">
                            <span className={`px-1.5 py-0.5 rounded text-2xs font-mono font-bold ${
                              anomaly.severity === 'Critical'
                                ? 'bg-danger/20 text-danger'
                                : 'bg-brand/20 text-brand'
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
                            className="px-2 py-0.5 rounded text-2xs font-mono bg-elevated hover:bg-brand hover:text-ink-1000 text-brand font-semibold border border-brand/30 transition-colors"
                          >
                            Seek {anomaly.timestamp_seconds.toFixed(2)}s
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-2xs text-success/90 font-mono">
                      ✓ No clipping runs, no prolonged digital silence holes, no sudden dynamic jumps detected.
                    </p>
                  )}
                </div>
              )}

              {verificationError && (
                <div className="p-3 rounded-xl bg-danger/40 border border-danger/40 text-danger text-xs flex items-center justify-between animate-in fade-in duration-200">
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
                <div className="p-4 rounded-xl bg-surface border border-success/40 space-y-3 animate-in fade-in duration-200">
                  <div className="flex items-center justify-between border-b border-line pb-2.5">
                    <div className="flex items-center space-x-2.5">
                      <div className={`p-1.5 rounded-lg ${verificationResult.is_match ? 'bg-success/20 text-success' : 'bg-brand/20 text-brand'}`}>
                        <CheckCircle2 className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-content tracking-wider font-mono flex items-center gap-2">
                          <span>Biometric Voice Match Audit</span>
                          <span className={`px-2 py-0.5 rounded text-2xs font-bold tracking-wider ${
                            verificationResult.confidence_rating === 'high'
                              ? 'bg-success/20 text-success border border-success/40'
                              : verificationResult.confidence_rating === 'medium'
                              ? 'bg-brand/20 text-brand border border-brand/40'
                              : 'bg-danger/20 text-danger border border-danger/40'
                          }`}>
                            {verificationResult.confidence_rating} Confidence
                          </span>
                        </div>
                          <div className="text-2xs text-content-secondary">
                          Aggregate Forensic Match: <span className="text-success font-bold font-mono">{verificationResult.overall_biometric_score.toFixed(1)}%</span>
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
                      <div className="text-2xs text-content-muted font-mono">Neural Timbre</div>
                      <div className="text-sm font-bold text-content font-mono mt-0.5">
                        {(verificationResult.embedding_similarity * 100).toFixed(1)}%
                      </div>
                        <div className="text-2xs text-content-secondary">512-D cosine, inspection only</div>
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
                      <div className="text-2xs font-mono font-semibold text-brand tracking-wider">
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

              {/* VoxForge Live Karaoke Teleprompter */}
              {spokenPrompt && (
                <div className="p-4 rounded-xl bg-surface border border-brand/30 space-y-3 animate-in fade-in duration-200">
                  <div className="flex items-center justify-between border-b border-line pb-2.5">
                    <div className="flex items-center space-x-2">
                      <span className="relative flex h-2.5 w-2.5">
                        {isPlaying && (
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-brand opacity-75"></span>
                        )}
                        <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-brand"></span>
                      </span>
                        <span className="text-xs font-bold text-content font-mono tracking-wider flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-brand" />
                        <span>VoxForge Live Karaoke Teleprompter</span>
                      </span>
                    </div>
                      <div className="flex items-center space-x-3 text-2xs font-mono text-content-secondary">
                      <span className="text-brand font-bold">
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
                          className="text-2xs font-mono border border-brand/35 bg-brand/10 text-brand px-1.5 py-0.5 rounded hover:bg-brand/20"
                          title="The spoken text differs from what you typed"
                          aria-expanded={showPromptDiff}
                        >
                          Adjusted for speech · {showPromptDiff ? 'hide original' : 'see original'}
                        </button>
                      )}
                    </div>
                  </div>

                  {showPromptDiff && spokenPromptAdjustments.length > 0 && (
                    <div className="rounded-lg border border-brand/25 bg-app p-3 space-y-2 text-2xs font-mono">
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

                    <div className="flex flex-wrap gap-1.5 p-3 rounded-lg bg-app border border-elevated max-h-48 overflow-y-auto leading-relaxed select-none">
                    {(() => {
                      const words = spokenPrompt.trim().split(/\s+/);
                      const activeIdx = teleprompterDuration > 0
                        ? Math.min(words.length - 1, Math.floor(teleprompterProgress * words.length))
                        : -1;

                      return words.map((word, idx) => {
                        const isPast = isPlaying && idx < activeIdx;
                        const isCurrent = isPlaying && idx === activeIdx;

                        return (
                          <span
                            key={`${word}-${idx}`}
                            onClick={() => {
                              if (audioRef.current && teleprompterDuration > 0) {
                                const targetTime = (idx / words.length) * teleprompterDuration;
                                audioRef.current.currentTime = targetTime;
                                if (audioRef.current.paused) {
                                  audioRef.current.play().catch((e) => console.warn('Audio playback failed', e));
                                }
                              }
                            }}
                            className={`cursor-pointer px-1.5 py-0.5 rounded text-sm transition-all duration-150 ${
                              isCurrent
                              ? 'bg-brand text-ink-1000 font-bold scale-110 shadow-lg z-10'
                                : isPast
                                ? 'text-brand font-semibold drop-shadow-[0_0_8px_rgba(245,158,11,0.35)] hover:underline'
                                : 'text-content-secondary hover:text-content hover:bg-elevated'
                            }`}
                            title={`Jump to word ${idx + 1} (${((idx / words.length) * teleprompterDuration).toFixed(1)}s)`}
                          >
                            {word}
                          </span>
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
      {showInspector && (
        <div
          className="fixed inset-0 z-30 bg-ink-1000/75 backdrop-blur-sm xl:hidden"
          onClick={() => setShowInspector(false)}
          aria-hidden
        />
      )}

      {/* Right Studio Inspector: Controls & Takes */}
      {showInspector && (
        <aside className="fixed inset-y-0 right-0 z-40 w-full sm:w-[min(320px,90vw)] shadow-elev2 xl:static xl:z-auto xl:w-[288px] xl:shadow-none shrink-0 border-l border-line bg-surface flex flex-col min-h-0 select-none">
          <div className="h-10 px-2.5 border-b border-line flex items-center justify-between gap-2 shrink-0 bg-ink-900/40">
            <div className="flex-1 grid grid-cols-2 gap-1 bg-ink-900 p-0.5 rounded-lg border border-line text-2xs">
              <button
                type="button"
                onClick={() => setInspectorTab('controls')}
                className={`py-1 rounded-md font-medium transition-colors ${
                  inspectorTab === 'controls'
                    ? 'bg-elevated text-content shadow-elev1'
                    : 'text-content-muted hover:text-content'
                }`}
              >
                Tuning
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab('takes')}
                className={`py-1 rounded-md font-medium transition-colors vf-tnum ${
                  inspectorTab === 'takes'
                    ? 'bg-elevated text-content shadow-elev1'
                    : 'text-content-muted hover:text-content'
                }`}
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

          {inspectorTab === 'controls' ? (
            <div className="flex-1 overflow-y-auto p-4 space-y-5 vf-scroll">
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
                  className="vf-input text-xs h-8"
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
                      onClick={() => setInstruct(preset.val)}
                      className="px-2 py-0.5 rounded-md text-2xs bg-ink-900 hover:bg-elevated text-content-secondary hover:text-content border border-line transition-colors"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <p className="text-2xs text-content-muted leading-snug">
                  OmniVoice voice controls: male/female, child/teenager/young adult/middle-aged/elderly, low/moderate/high pitch, whisper, or an accent.
                </p>
              </div>

              {/* Rate & Pitch */}
              <div className="space-y-3.5 pt-4 border-t border-line">
                <span className="vf-label block">Cadence &amp; Pitch</span>
                <div>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="text-content-secondary">Speaking rate</span>
                    <span className="font-mono text-content vf-tnum">{speed.toFixed(2)}x</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.05"
                    aria-label="Speaking rate"
                    value={speed}
                    onChange={(e) => setSpeed(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>

                <div>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="text-content-secondary">Pitch shift</span>
                    <span className="font-mono text-content vf-tnum">
                      {pitch > 0 ? `+${pitch}` : pitch} st
                    </span>
                  </div>
                  <input
                    type="range"
                    min="-12"
                    max="12"
                    step="0.5"
                    aria-label="Pitch shift"
                    value={pitch}
                    onChange={(e) => setPitch(parseFloat(e.target.value))}
                    className="w-full accent-brand cursor-pointer"
                  />
                </div>
              </div>

              {/* Quality & Seed */}
              <div className="space-y-3 pt-4 border-t border-line">
                <span className="vf-label block">Output &amp; Seed</span>
                <div className="grid grid-cols-3 gap-1 bg-ink-900 p-0.5 rounded-lg border border-line">
                  {[
                    { bits: 16, label: '16-bit' },
                    { bits: 24, label: '24-bit' },
                    { bits: 32, label: '32-Float' },
                  ].map((p) => (
                    <button
                      key={p.bits}
                      type="button"
                      onClick={() => setAudioPrecision(p.bits as 16 | 24 | 32)}
                      className={`py-1 rounded-md text-2xs transition-colors ${
                        audioPrecision === p.bits
                          ? 'bg-brand text-ink-1000 font-semibold'
                          : 'text-content-secondary hover:text-content'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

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
                        pinnedSeed ? 'text-brand' : 'text-content-muted'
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
              </div>

              {/* Neural Synthesis Options (forwarded to sidecar) */}
              <div className="space-y-2.5 pt-4 border-t border-line">
                <span className="vf-label block">Neural Engine Options</span>
                <div className="space-y-1.5 text-2xs">
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="text-content-secondary">Split long text into sentences</span>
                    <input
                      type="checkbox"
                      checked={splitSentences}
                      onChange={(e) => setSplitSentences(e.target.checked)}
                      className="accent-brand w-3.5 h-3.5"
                    />
                  </label>
                  <div className={splitSentences ? '' : 'opacity-40 pointer-events-none'}>
                    <div className="flex justify-between text-content-muted font-mono mb-1">
                      <span>Sentence pause</span>
                      <span className="text-content">{sentencePauseMs} ms</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1000}
                      step={20}
                      aria-label="Sentence pause milliseconds"
                      value={sentencePauseMs}
                      onChange={(e) => setSentencePauseMs(Number(e.target.value))}
                      className="w-full accent-brand cursor-pointer"
                    />
                  </div>
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="text-content-secondary">Preprocess reference prompt</span>
                    <input
                      type="checkbox"
                      checked={preprocessPrompt}
                      onChange={(e) => setPreprocessPrompt(e.target.checked)}
                      className="accent-brand w-3.5 h-3.5"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="text-content-secondary">Isolate vocals on reference (Demucs)</span>
                    <input
                      type="checkbox"
                      checked={isolateVocals}
                      onChange={(e) => setIsolateVocals(e.target.checked)}
                      className="accent-brand w-3.5 h-3.5"
                    />
                  </label>
                  {isolateVocals && runtimeStatus && !runtimeStatus.python_packages?.demucs && (
                    <div className="text-2xs text-brand font-mono leading-snug">
                      Demucs is not installed — the reference clip will be used unchanged.
                    </div>
                  )}
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="text-content-secondary">Neural mastering</span>
                    <input
                      type="checkbox"
                      checked={neuralMastering}
                      onChange={(e) => setNeuralMastering(e.target.checked)}
                      className="accent-brand w-3.5 h-3.5"
                    />
                  </label>
                  <div className={neuralMastering ? '' : 'opacity-40 pointer-events-none'}>
                    <label className="block text-content-muted mb-1" htmlFor="neuralMasteringProfile">
                      Mastering profile
                    </label>
                    <select
                      id="neuralMasteringProfile"
                      value={masteringProfile}
                      onChange={(e) => setMasteringProfile(e.target.value as 'broadcast' | 'intimate')}
                      className="w-full h-7 bg-ink-900 border border-line rounded-md px-2 text-2xs text-content focus:border-brand focus:outline-none"
                    >
                      <option value="broadcast">Broadcast (clear, full-bodied)</option>
                      <option value="intimate">Intimate (close-mic, warm)</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Studio Mastering Toggle */}
              <div className="space-y-2.5 pt-4 border-t border-line">
                <div className="flex items-center justify-between">
                  <span className="vf-label">Mastering DSP</span>
                  <button
                    type="button"
                    onClick={toggleStudioMode}
                    className={`px-2.5 py-1 rounded-md text-2xs font-medium border transition-colors ${
                      studioMode
                        ? 'vf-tint-brand'
                        : 'bg-ink-900 border-line text-content-secondary hover:text-content'
                    }`}
                  >
                    {studioMode ? 'Pro Rack On' : 'Enable Pro Rack'}
                  </button>
                </div>
                <p className="text-2xs text-content-muted leading-relaxed">
                  4-band parametric EQ, analog warmth, de-esser, and room convolution inside the center stage.
                </p>
              </div>
            </div>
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
                            ? 'bg-brand/10 border-brand/40'
                            : 'bg-ink-900/60 border-line hover:border-line-strong'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-2xs font-mono font-semibold text-brand">
                            Take #{take.takeNumber}
                          </span>
                          <span className="text-2xs font-mono text-content-muted">{take.timestamp}</span>
                        </div>
                        <div className="text-xs font-medium text-content truncate">{take.voiceName}</div>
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
                              download={`voxforge_take_${take.takeNumber}_${take.voiceId}.wav`}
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
      <div className="shrink-0 border-t border-line bg-surface/95 backdrop-blur-sm px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 z-10">
        <div className="flex items-center gap-2 text-2xs font-mono text-content-muted vf-tnum">
          {isGenerating ? (
            <span className="inline-flex items-center gap-2 text-brand">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                Rendering {selectedVoice?.name} · {synthElapsedSecs}s
                {selectedVoice?.engine_id === 'qwen3-tts' && cpuOnlyOnCudaGpu ? ' (CPU fallback)' : ''}
              </span>
            </span>
          ) : (
            <span>
              {selectedVoice?.name} · {selectedVoice?.sample_rate_hz || 24000} Hz · {audioPrecision}-bit
              {selectedVoice?.engine_id === 'qwen3-tts'
                ? neuralRunning && neuralReady
                  ? ` · ${neuralBackendLabel || 'Neural'} Sidecar${neuralSidecar?.device_name ? ` (${neuralSidecar.device_name})` : ''}`
                  : neuralStarting
                  ? ' · Sidecar loading…'
                  : ' · Native Rust fallback'
                : ''}
            </span>
          )}
        </div>

        {audioUrl ? (
          <div className="basis-full sm:basis-auto flex-1 flex flex-wrap items-center justify-between sm:justify-end gap-2 min-w-0 sm:min-w-[260px]">
            <audio
              ref={audioRef}
              controls
              src={audioUrl}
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
              className="h-8 basis-full sm:basis-auto sm:flex-1 w-full sm:w-auto max-w-md rounded bg-ink-900 min-w-0 sm:min-w-[220px]"
            />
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
                className="vf-btn vf-tint-brand h-8 text-2xs"
                title="Audit biometric accuracy against reference voice recording"
              >
                {isVerifyingVoice ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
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
              className={`vf-btn h-8 text-2xs ${
                signalReport && activeSignalTakeId === (activeTakeId || 'active')
                  ? signalReport.is_clean
                    ? 'vf-chip-success'
                    : 'vf-tint-brand'
                  : ''
              }`}
              title="Run acoustic signal diagnostics (clipping, silence, volume jumps, DC offset)"
            >
              {isScanningSignal && activeSignalTakeId === (activeTakeId || 'active') ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-brand" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5" />
              )}
              <span>Check Audio</span>
            </button>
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
        >
          <div className="bg-surface border border-line rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl animate-in fade-in zoom-in-95 duration-150 overflow-hidden">
            {/* Header: shrink-0 */}
            <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 rounded-xl bg-brand/10 border border-brand/20 text-brand">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content">Voice Cloning Studio</h3>
                    <p className="text-2xs text-content-secondary font-mono">Zero-shot speaker acoustic embedding extraction</p>
                </div>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => setShowTipsModal(true)}
                  className="flex items-center space-x-1 px-2.5 py-1 rounded-lg border border-info/40 bg-info/10 hover:bg-info/20 text-info text-xs font-mono transition-colors group"
                  title="Reference Audio & 100% Realism Tips"
                >
                <div className="w-3.5 h-3.5 rounded-full bg-info/20 border border-info/60 flex items-center justify-center text-2xs font-bold text-info group-hover:bg-info group-hover:text-ink-1000 transition-colors">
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
                <div className="bg-app/70 border border-line rounded-xl p-3 space-y-2.5">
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
                        className="w-full h-9 bg-surface border border-line rounded-lg px-3 text-content text-xs focus:border-brand focus:outline-none"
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
                                ? 'bg-brand/15 text-brand font-semibold'
                                : 'text-content-muted hover:text-content'
                            }`}
                          >
                            {g}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sm:col-span-4">
                      <div className="flex items-center justify-between mb-1">
                        <label htmlFor="vox-clone-lang-select" className="block text-2xs font-semibold text-content-secondary">
                          Language ({ALL_646_LANGUAGES.length})
                        </label>
                        <button
                          type="button"
                          onClick={() => setShowCloneLangSearch((v) => !v)}
                          className={`inline-flex items-center gap-1 text-2xs font-mono transition-colors ${
                            showCloneLangSearch || languageSearchTerm ? 'text-brand' : 'text-content-muted hover:text-content'
                          }`}
                          aria-expanded={showCloneLangSearch}
                        >
                          <Search className="w-3 h-3" />
                          <span>Filter</span>
                        </button>
                      </div>
                      <select
                        id="vox-clone-lang-select"
                        value={cloneLanguage}
                        onChange={(e) => {
                          const nextLanguage = e.target.value;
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
                        className="w-full h-9 bg-surface border border-line rounded-lg px-2.5 text-content text-xs focus:border-brand focus:outline-none font-mono"
                      >
                        {ALL_646_LANGUAGES.filter((lang) =>
                          !languageSearchTerm ||
                          lang.name.toLowerCase().includes(languageSearchTerm.toLowerCase()) ||
                          lang.code.toLowerCase().includes(languageSearchTerm.toLowerCase())
                        ).map((lang) => (
                          <option key={lang.code} value={lang.code}>
                            {lang.flag} {lang.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {(showCloneLangSearch || languageSearchTerm) && (
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
                      <input
                        type="text"
                        aria-label="Filter languages"
                        value={languageSearchTerm}
                        onChange={(e) => setLanguageSearchTerm(e.target.value)}
                        placeholder="Filter 646 languages (Malayalam, Hindi, Arabic, Japanese…)"
                        className="w-full h-8 bg-surface border border-line rounded-lg pl-8 pr-3 text-content text-xs focus:border-brand focus:outline-none"
                      />
                    </div>
                  )}

                  {isDetectingCloneLanguage && (
                    <div className="flex items-center gap-1.5 text-2xs font-mono text-brand" role="status">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span>Detecting language from reference clip…</span>
                    </div>
                  )}

                  {cloneDetectNotice && !isDetectingCloneLanguage && !detectedCloneLanguage && (
                    <div className="flex items-start gap-1.5 text-2xs font-mono text-content-secondary" role="status">
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-brand" />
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
                      <div className="flex items-center gap-1.5 text-2xs font-mono text-success" role="status">
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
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

                  {!neuralRunning && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line/60 text-2xs text-content-secondary">
                      <span>
                        {neuralStarting
                          ? 'Sidecar loading OmniVoice weights… neural cloning activates automatically when ready.'
                          : `Sidecar offline · standalone covers 130+ languages${runtimeStatus?.python_packages.omnivoice ? '; start sidecar for 600+ lang OmniVoice.' : '.'}`}
                      </span>
                      {!neuralStarting && runtimeStatus?.python_packages.omnivoice && (
                        <button
                          type="button"
                          disabled={runtimeActionBusy !== null}
                          onClick={() => handleStartSidecarQuick('omnivoice', 9000)}
                          className="px-2.5 py-0.5 rounded bg-success/15 hover:bg-success/25 text-success border border-success/40 font-mono text-2xs shrink-0"
                        >
                          {runtimeActionBusy === 'start-omnivoice' ? 'Starting...' : 'Start Sidecar'}
                        </button>
                      )}
                    </div>
                  )}
                  {neuralRunning && neuralReady && (
                    <div className="pt-1.5 border-t border-line/60 text-2xs font-mono text-success">
                      Neural sidecar ready: {neuralBackendLabel || neuralSidecar?.backend}
                      {neuralSidecar?.device_name ? ` (${neuralSidecar.device_name})` : ''} · {neuralSidecar?.cloning_capable ? 'zero-shot cloning active' : 'cloning unsupported by current backend'}
                    </div>
                  )}
                  {neuralRunning && !neuralReady && neuralSidecar?.error && (
                    <div className="pt-1.5 border-t border-line/60 text-2xs text-danger">
                      Sidecar running, backend failed to load: {neuralSidecar.error}
                    </div>
                  )}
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
                            ? 'bg-elevated text-brand font-semibold shadow-elev1'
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
                            ? 'bg-elevated text-brand font-semibold shadow-elev1'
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
                            ? 'bg-elevated text-brand font-semibold shadow-elev1'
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
                        className="px-2 py-1 rounded-md bg-app hover:bg-elevated text-content-secondary hover:text-brand border border-line transition-colors"
                      >
                        Host (5.5s)
                      </button>
                      <button
                        type="button"
                        onClick={() => handleLoadDemoSample('dispatcher')}
                        className="px-2 py-1 rounded-md bg-app hover:bg-elevated text-content-secondary hover:text-info border border-line transition-colors"
                      >
                        Dispatch (4.8s)
                      </button>
                    </div>
                  </div>

                  {cloneMode === 'record' ? (
                    <div className="border border-line bg-app rounded-xl p-3.5 space-y-3">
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
                                ? 'bg-brand/20 text-brand border border-brand/40'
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
                            <span className="text-2xs font-mono text-success bg-success/10 border border-success/25 px-2 py-0.5 rounded">
                              {activeCalibrationScript.langLabel} · {activeCalibrationScript.targetSecondsRange[0]}–{activeCalibrationScript.targetSecondsRange[1]}s
                            </span>
                            {calibrationScriptsForLang.length > 1 && (
                              <button
                                type="button"
                                disabled={isRecording}
                                onClick={() => setCalibrationScriptIdx((idx) => idx + 1)}
                                className="inline-flex items-center gap-1 text-2xs font-mono px-2 py-0.5 rounded bg-surface hover:bg-elevated border border-line text-content-secondary hover:text-brand disabled:opacity-40 transition-colors"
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
                                ? 'bg-ink-900 border-brand/60 shadow-inner'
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
                          <label htmlFor="vox-mic-device" className="text-2xs font-mono text-content-secondary shrink-0">
                            Mic:
                          </label>
                          <select
                            id="vox-mic-device"
                            value={selectedMicDeviceId}
                            onChange={(e) => setSelectedMicDeviceId(e.target.value)}
                            disabled={isRecording}
                            className="flex-1 min-w-0 bg-surface border border-line rounded-lg px-2.5 py-1 text-2xs text-content font-mono focus:outline-none focus:border-brand disabled:opacity-50"
                          >
                            <option value="">System Default Microphone</option>
                            {micDevices.map((d, idx) => (
                              <option key={d.deviceId || `mic-${idx}`} value={d.deviceId}>
                                {d.label || `Microphone ${idx + 1}`}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {isRecording ? (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-line/70">
                          <div className="flex-1 space-y-1.5 min-w-0">
                            <div className="flex items-center gap-2 font-mono text-xs font-bold">
                              <span className="flex items-center gap-1.5 text-danger animate-pulse">
                                <span className="w-2 h-2 rounded-full bg-danger" />
                                <span>00:{recordingSeconds.toString().padStart(2, '0')} / 00:20</span>
                              </span>
                              <span
                                className={`text-2xs px-2 py-0.5 rounded border ${
                                  recordingSeconds >= 8
                                    ? 'bg-success/15 text-success border-success/40'
                                    : 'bg-brand/10 text-brand border-brand/30'
                                }`}
                              >
                                {recordingSeconds >= 8
                                  ? 'Optimal range (8–18s)'
                                  : cloneCaptureStyle === 'guided'
                                  ? 'Read passage aloud…'
                                  : 'Keep speaking (8–15s)…'}
                              </span>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div className="h-1.5 bg-surface border border-line rounded-full overflow-hidden relative">
                                <div
                                  className="absolute inset-y-0 bg-success/20 border-x border-success/40"
                                  style={{ left: '40%', width: '50%' }}
                                />
                                <div
                                  className={`h-full transition-all duration-300 rounded-full relative z-10 ${
                                    recordingSeconds >= 8 ? 'bg-success' : 'bg-brand'
                                  }`}
                                  style={{ width: `${Math.min(100, (recordingSeconds / 20) * 100)}%` }}
                                />
                              </div>
                              <div className="h-1.5 bg-surface border border-line rounded-full overflow-hidden">
                                <div
                                  className={`h-full transition-all duration-75 rounded-full ${
                                    micLevel > 75 ? 'bg-danger' : micLevel > 15 ? 'bg-success' : 'bg-brand'
                                  }`}
                                  style={{ width: `${Math.max(4, micLevel)}%` }}
                                />
                              </div>
                            </div>
                            {micSilentWarning && (
                              <p className="text-2xs text-brand font-mono">
                                No mic audio detected yet — verify input isn&apos;t muted.
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={stopRecording}
                            className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-danger hover:bg-danger text-content text-xs font-semibold shrink-0 transition-transform active:scale-95"
                          >
                            <Square className="w-3.5 h-3.5 fill-white" />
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
                            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-brand hover:bg-brand text-ink-1000 text-xs font-semibold shrink-0 shadow-md transition-transform active:scale-95"
                          >
                            <Mic className="w-4 h-4" />
                            <span>Start Recording</span>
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
                            className="flex items-center space-x-1 text-xs text-content-secondary hover:text-brand transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Record Again</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : cloneMode === 'url' ? (
                    <div className="border border-line bg-app rounded-xl p-3.5 space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="url"
                          value={cloneSourceUrl}
                          onChange={(e) => setCloneSourceUrl(e.target.value)}
                          placeholder="https://example.com/voice-sample.wav or public video/audio URL"
                          className="flex-1 bg-surface border border-line rounded-lg px-3 py-2 text-xs text-content focus:outline-none focus:border-brand"
                        />
                        <button
                          type="button"
                          onClick={handleFetchCloneUrl}
                          disabled={isFetchingUrl || !cloneSourceUrl.trim()}
                          className="px-3.5 py-2 rounded-lg bg-brand hover:bg-brand text-ink-1000 font-semibold text-xs flex items-center space-x-1.5 disabled:opacity-50"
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
                    <label className="flex flex-col items-center justify-center border border-dashed border-line hover:border-brand/50 bg-app rounded-xl p-5 cursor-pointer transition-colors group">
                      <Upload className="w-6 h-6 text-content-muted group-hover:text-brand mb-2 transition-colors" />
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
                    <div className="space-y-2 bg-surface p-3 rounded-xl border border-line">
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

                      <div className="flex items-center space-x-3">
                        <button
                          type="button"
                          onClick={() => {
                            const audioEl = previewAudioRef.current;
                            if (!audioEl) return;
                            setPreviewError(null);
                            if (isPreviewPlaying) {
                              audioEl.pause();
                              setIsPreviewPlaying(false);
                            } else {
                              if (
                                audioEl.ended ||
                                (Number.isFinite(audioEl.duration) &&
                                  audioEl.duration > 0 &&
                                  audioEl.currentTime >= audioEl.duration - 0.05)
                              ) {
                                audioEl.currentTime = 0;
                              }
                              audioEl
                                .play()
                                .then(() => setIsPreviewPlaying(true))
                                .catch((err) => {
                                  setIsPreviewPlaying(false);
                                  setPreviewError(err?.message || 'Unable to play reference preview.');
                                });
                            }
                          }}
                          className="w-8 h-8 rounded-lg bg-brand hover:bg-brand text-ink-1000 flex items-center justify-center transition-all shadow-md shrink-0"
                          title={isPreviewPlaying ? 'Pause preview' : 'Play audio preview'}
                        >
                          {isPreviewPlaying ? (
                            <Pause className="w-4 h-4 fill-black" />
                          ) : (
                            <Play className="w-4 h-4 fill-black ml-0.5" />
                          )}
                        </button>

                        <div className="flex-1 space-y-1">
                          <div
                            onClick={(e) => {
                              const el = previewAudioRef.current;
                              const dur =
                                previewDuration > 0 && Number.isFinite(previewDuration)
                                  ? previewDuration
                                  : audioQuality?.durationSeconds || recordingSeconds || 0;
                              if (!el || dur <= 0) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const clickPos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                              el.currentTime = clickPos * dur;
                              setPreviewCurrentTime(clickPos * dur);
                            }}
                            className="h-2 w-full bg-app hover:bg-elevated rounded-full overflow-hidden cursor-pointer relative transition-colors"
                          >
                            <div
                              className="h-full bg-brand rounded-full transition-all"
                              style={{
                                width: `${(() => {
                                  const dur =
                                    previewDuration > 0 && Number.isFinite(previewDuration)
                                      ? previewDuration
                                      : audioQuality?.durationSeconds || recordingSeconds || 0;
                                  return dur > 0 ? Math.min(100, (previewCurrentTime / dur) * 100) : 0;
                                })()}%`,
                              }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-2xs font-mono text-content-secondary">
                            <span className="text-brand font-medium">
                              {Math.floor(previewCurrentTime / 60)}:
                              {Math.floor(previewCurrentTime % 60)
                                .toString()
                                .padStart(2, '0')}
                            </span>
                            <span>
                              {(() => {
                                const dur =
                                  previewDuration > 0 && Number.isFinite(previewDuration)
                                    ? previewDuration
                                    : audioQuality?.durationSeconds || recordingSeconds || 0;
                                return `${Math.floor(dur / 60)}:${Math.floor(dur % 60)
                                  .toString()
                                  .padStart(2, '0')}`;
                              })()}
                            </span>
                          </div>
                        </div>

                        <audio
                          ref={previewAudioRef}
                          src={recordedAudioUrl}
                          preload="metadata"
                          onPlay={() => setIsPreviewPlaying(true)}
                          onPause={() => setIsPreviewPlaying(false)}
                          onEnded={() => {
                            setIsPreviewPlaying(false);
                            setPreviewCurrentTime(0);
                          }}
                          onTimeUpdate={(e) => {
                            setPreviewCurrentTime(e.currentTarget.currentTime);
                          }}
                          onLoadedMetadata={(e) => {
                            const d = e.currentTarget.duration;
                            if (Number.isFinite(d) && d > 0) {
                              setPreviewDuration(d);
                            } else if (audioQuality?.durationSeconds) {
                              setPreviewDuration(audioQuality.durationSeconds);
                            }
                          }}
                          onDurationChange={(e) => {
                            const d = e.currentTarget.duration;
                            if (Number.isFinite(d) && d > 0) {
                              setPreviewDuration(d);
                            }
                          }}
                          onError={() => {
                            setIsPreviewPlaying(false);
                            setPreviewError('Browser could not decode this audio preview format.');
                          }}
                          className="hidden"
                        />
                      </div>

                      {previewError && (
                        <div className="text-2xs text-danger font-mono">
                          {previewError}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Single Unified Audio Quality Summary Strip (merges client + neural check cleanly) */}
                  {(isAssessingQuality || cloneAssessment || audioQuality) && (
                    <div className="bg-app border border-line rounded-xl px-3 py-2.5 text-2xs font-mono space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-content-secondary">
                          {isAssessingQuality ? (
                            <span className="inline-flex items-center gap-1.5 text-brand animate-pulse">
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
                                    ? 'text-info bg-info/10 border-info/25'
                                    : cloneAssessment.clarity_rating === 'fair'
                                    ? 'text-brand bg-brand/10 border-brand/25'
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
                          <span className="text-brand font-mono animate-pulse">(Transcribing…)</span>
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
                          className="flex items-center space-x-1 px-2 py-0.5 rounded bg-surface hover:bg-raised border border-line hover:border-brand/50 text-2xs font-mono text-brand disabled:opacity-40 transition-colors"
                          title="Transcribe reference audio via backend Whisper sidecar and detect its language"
                        >
                          {isServerTranscribing || isDetectingCloneLanguage ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Wand2 className="w-3 h-3" />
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
                      className="w-full bg-app border border-line rounded-lg p-2.5 text-content text-xs focus:border-brand focus:outline-none resize-none leading-relaxed"
                    />
                  </div>
                )}

                {/* Collapsible Advanced Controls (Steps, Precision, Extra Clips) */}
                <div className="bg-app border border-line rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowCloneAdvanced((v) => !v)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-elevated/50 transition-colors"
                    aria-expanded={showCloneAdvanced}
                  >
                    <div className="flex items-center gap-2 text-xs font-medium text-content-secondary">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-brand" />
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
                                  ? 'bg-brand/20 text-brand font-semibold'
                                  : 'text-content-muted hover:text-content'
                              }`}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="flex justify-between text-2xs text-content-muted mb-1 font-mono">
                          <span>Custom Steps</span>
                          <span className="text-content font-semibold">{refinementSteps} steps</span>
                        </div>
                        <input
                          type="range"
                          min={8}
                          max={64}
                          step={4}
                          value={refinementSteps}
                          onChange={(e) => setRefinementSteps(Number(e.target.value))}
                          className="w-full accent-brand h-1.5 bg-line rounded-lg appearance-none cursor-pointer"
                        />
                      </div>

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
                                  ? 'bg-brand/15 border-brand text-brand font-semibold'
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
                            <span className="text-2xs font-mono text-brand">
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
                            className="w-full flex items-center justify-center space-x-1.5 py-1.5 px-3 rounded-lg bg-surface border border-dashed border-line-strong hover:border-brand/40 text-content-muted hover:text-brand text-2xs font-mono transition-colors"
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
                          { id: crypto.randomUUID(), name: file.name, base64: result.wavBase64 },
                        ]);
                      } catch {
                        const reader = new FileReader();
                        reader.onloadend = () => {
                          const r = reader.result;
                          if (typeof r !== 'string') {
                            flashToast(`Could not read ${file.name}. Try another clip.`, true);
                            return;
                          }
                          const b64 = r.includes(',') ? r.split(',')[1] : r;
                          if (!b64) {
                            flashToast(`${file.name} is empty. Choose a clip with speech.`, true);
                            return;
                          }
                          setAdditionalSamples((prev) => [
                            ...prev,
                            { id: crypto.randomUUID(), name: file.name, base64: b64 },
                          ]);
                        };
                        reader.onerror = () => flashToast(`Could not read ${file.name}. Try another clip.`, true);
                        reader.readAsDataURL(file);
                      }
                      if (e.target) e.target.value = '';
                    }}
                  />
                </div>
              </div>

              {/* Sticky Modal Footer */}
              <div className="p-4 border-t border-line bg-ink-900 shrink-0">
                {cloneError && (
                  <div
                    role="alert"
                    className="mb-2.5 px-3 py-2 rounded-lg bg-danger/10 border border-danger/30 text-danger text-xs flex items-center space-x-2"
                  >
                    <AlertTriangle className="w-4 h-4 shrink-0 text-danger" />
                    <span>{cloneError}</span>
                  </div>
                )}
                {additionalSamples.length > 0 && (
                  <p className="text-2xs font-mono text-brand mb-2 text-right">
                    Using {1 + additionalSamples.length} reference samples — embedding centroid will be averaged for higher accuracy.
                  </p>
                )}
                <div className="flex items-center justify-end space-x-3">
                <button
                  type="button"
                  onClick={() => closeCloneModal(true)}
                  className="px-4 py-2 rounded-lg bg-elevated hover:bg-line text-content-secondary hover:text-content text-xs font-semibold transition-colors"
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
                  className="flex items-center space-x-2 px-5 py-2 rounded-lg bg-brand hover:bg-brand text-ink-1000 text-xs font-semibold transition-all shadow-md disabled:opacity-50 active:scale-95"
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

      {/* Voice Design Studio Modal */}
      {showDesignModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/75 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Voice Design Studio"
        >
          <div className="bg-surface border border-line rounded-xl w-full max-w-xl overflow-hidden shadow-2xl animate-in fade-in zoom-in duration-150 max-h-[90vh] flex flex-col">
            <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
              <div className="flex items-center space-x-2">
                <div className="p-1.5 rounded-lg bg-brand/10 border border-brand/20 text-brand">
                  <Wand2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content">Voice Design Studio</h3>
                    <p className="text-2xs text-content-secondary font-mono">Synthesize 512-D neural acoustic embedding from text & 5-axis Director AI</p>
                </div>
              </div>
              <button
                onClick={() => setShowDesignModal(false)}
                className="p-1 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form id="voice-design-form" onSubmit={handleDesignSubmit} className="p-5 space-y-4 overflow-y-auto flex-1">
              <div>
                <label className="block text-xs font-semibold text-content-secondary mb-1.5">
                  Natural Language Voice Description <span className="text-brand">*</span>
                </label>
                <textarea
                  dir="auto"
                  rows={3}
                  value={designPrompt}
                  onChange={(e) => setDesignPrompt(e.target.value)}
                  placeholder="e.g. Warm, soothing British podcast narrator with slight chest resonance and calm, intimate cadence"
                  className="w-full bg-app border border-line rounded-lg p-2.5 text-xs text-content placeholder-content-muted focus:border-brand focus:outline-none resize-none"
                  required
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {[
                    'Deep warm baritone podcast host',
                    'Crisp authoritative news anchor',
                    'Intimate whispered storytelling ASMR',
                    'Raspy cynical detective noir',
                    'Cheerful energetic youth host',
                    'Wise weathered elder philosopher',
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setDesignPrompt(preset)}
                      className="px-2 py-0.5 rounded text-2xs font-mono bg-surface-2 hover:bg-brand/20 text-content-secondary hover:text-brand border border-line transition-colors"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-content-secondary mb-1.5">Voice Name (Optional)</label>
                  <input
                    type="text"
                    value={designName}
                    onChange={(e) => setDesignName(e.target.value)}
                    placeholder="e.g. Aurelius Storyteller"
                    className="w-full bg-app border border-line rounded-lg px-3 py-1.5 text-xs text-content placeholder-content-muted focus:border-brand focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-content-secondary mb-1.5">Vocal Gender</label>
                  <select
                    value={designGender}
                    onChange={(e) => setDesignGender(e.target.value as any)}
                    className="w-full bg-app border border-line rounded-lg px-3 py-1.5 text-xs text-content focus:border-brand focus:outline-none"
                  >
                    <option value="male">Male Archetypes</option>
                    <option value="female">Female Archetypes</option>
                    <option value="neutral">Neutral / Balanced</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-content-secondary mb-1.5">Language</label>
                  <select
                    value={designLanguage}
                    onChange={(e) => setDesignLanguage(e.target.value)}
                    className="w-full bg-app border border-line rounded-lg px-3 py-1.5 text-xs text-content focus:border-brand focus:outline-none"
                  >
                    <option value="en-US">English (US)</option>
                    <option value="en-GB">English (UK)</option>
                    <option value="ml-IN">Malayalam (ML)</option>
                    <option value="hi-IN">Hindi (HI)</option>
                    <option value="ta-IN">Tamil (TA)</option>
                    <option value="te-IN">Telugu (TE)</option>
                    <option value="de-DE">German (DE)</option>
                    <option value="fr-FR">French (FR)</option>
                    <option value="es-ES">Spanish (ES)</option>
                    <option value="ja-JP">Japanese (JA)</option>
                  </select>
                </div>
              </div>

              {/* Director AI 5-Axis Taxonomic Sliders */}
              <div className="p-3.5 bg-app rounded-xl border border-line space-y-3 font-mono text-xs">
                <div className="flex items-center justify-between border-b border-elevated pb-1.5">
                  <span className="text-2xs font-bold text-brand tracking-wider flex items-center gap-1.5">
                    <Sliders className="w-3.5 h-3.5" />
                    <span>Director AI 5-Axis Taxonomy</span>
                  </span>
                    <span className="text-2xs text-content-muted">Latent Bias Modifiers</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <div className="flex justify-between text-2xs text-content-secondary mb-0.5">
                      <span>Energy:</span>
                      <strong className={designDirector.energy >= 0 ? 'text-brand' : 'text-info'}>
                        {designDirector.energy > 0 ? `+${designDirector.energy.toFixed(2)}` : designDirector.energy.toFixed(2)}
                      </strong>
                    </div>
                    <input
                      type="range"
                      min="-1.0"
                      max="1.0"
                      step="0.05"
                      value={designDirector.energy}
                      onChange={(e) => setDesignDirector((prev) => ({ ...prev, energy: parseFloat(e.target.value) }))}
                      className="w-full accent-brand"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-2xs text-content-secondary mb-0.5">
                      <span>Pace / Tempo:</span>
                      <strong className={designDirector.pace >= 0 ? 'text-brand' : 'text-info'}>
                        {designDirector.pace > 0 ? `+${designDirector.pace.toFixed(2)}` : designDirector.pace.toFixed(2)}
                      </strong>
                    </div>
                    <input
                      type="range"
                      min="-1.0"
                      max="1.0"
                      step="0.05"
                      value={designDirector.pace}
                      onChange={(e) => setDesignDirector((prev) => ({ ...prev, pace: parseFloat(e.target.value) }))}
                      className="w-full accent-brand"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-2xs text-content-secondary mb-0.5">
                      <span>Intimacy:</span>
                      <strong className={designDirector.intimacy >= 0 ? 'text-brand' : 'text-info'}>
                        {designDirector.intimacy > 0 ? `+${designDirector.intimacy.toFixed(2)}` : designDirector.intimacy.toFixed(2)}
                      </strong>
                    </div>
                    <input
                      type="range"
                      min="-1.0"
                      max="1.0"
                      step="0.05"
                      value={designDirector.intimacy}
                      onChange={(e) => setDesignDirector((prev) => ({ ...prev, intimacy: parseFloat(e.target.value) }))}
                      className="w-full accent-brand"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-2xs text-content-secondary mb-0.5">
                      <span>Formality:</span>
                      <strong className={designDirector.formality >= 0 ? 'text-brand' : 'text-info'}>
                        {designDirector.formality > 0 ? `+${designDirector.formality.toFixed(2)}` : designDirector.formality.toFixed(2)}
                      </strong>
                    </div>
                    <input
                      type="range"
                      min="-1.0"
                      max="1.0"
                      step="0.05"
                      value={designDirector.formality}
                      onChange={(e) => setDesignDirector((prev) => ({ ...prev, formality: parseFloat(e.target.value) }))}
                      className="w-full accent-brand"
                    />
                  </div>
                </div>
              </div>

              {designStatus && (
                <div className="p-2.5 rounded bg-brand/10 border border-brand/30 text-brand text-xs font-mono">
                  {designStatus}
                </div>
              )}
            </form>

            {/* Sticky Action Footer */}
            <div className="p-4 border-t border-line bg-ink-900 shrink-0 flex items-center justify-end space-x-3">
              <button
                type="button"
                onClick={() => setShowDesignModal(false)}
                className="px-4 py-2 rounded-lg bg-elevated hover:bg-line text-content-secondary hover:text-content text-xs font-semibold transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="voice-design-form"
                disabled={isDesigning || !designPrompt.trim()}
                className="flex items-center space-x-2 px-5 py-2 rounded-lg bg-brand hover:bg-brand text-ink-1000 text-xs font-semibold transition-colors shadow-md disabled:opacity-50"
              >
                {isDesigning ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Synthesizing Archetypes...</span>
                  </>
                ) : (
                  <>
                    <Wand2 className="w-3.5 h-3.5" />
                    <span>Synthesize Voice</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Voice Blend Studio Modal */}
      {showBlendModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/75 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Voice Blend Studio"
        >
          <div className="bg-surface border border-line rounded-xl w-full max-w-xl overflow-hidden shadow-2xl animate-in fade-in zoom-in duration-150 max-h-[90vh] flex flex-col">
            <div className="p-4 border-b border-line flex items-center justify-between shrink-0 bg-ink-900">
              <div className="flex items-center space-x-2">
                <div className="p-1.5 rounded-lg bg-success/10 border border-success/20 text-success">
                  <ArrowRightLeft className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-content">Voice Blend Studio</h3>
                    <p className="text-2xs text-content-secondary font-mono">
                    Interpolate 512-D neural speaker embeddings between two voice profiles
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowBlendModal(false)}
                className="p-1 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form id="voice-blend-form" onSubmit={handleBlendSubmit} className="p-5 space-y-4 overflow-y-auto flex-1">
              {/* Check if at least 2 custom voices exist */}
              {localVoices.filter(isCustomVoice).length < 2 && (
                <div className="p-4 rounded-lg bg-brand/10 border border-brand/20 text-brand text-xs space-y-2">
                  <div className="flex items-center space-x-2 font-semibold">
                    <AlertTriangle className="w-4 h-4 text-brand shrink-0" />
                    <span>Two or more custom profiles required</span>
                  </div>
                    <p className="text-content-secondary leading-relaxed">
                    Voice blending interpolates continuous acoustic speaker embeddings between custom voices. Please
                    clone or design at least two custom voice profiles first, or import a .voxpersona bundle.
                  </p>
                </div>
              )}

              {/* Hybrid Voice Name */}
              <div>
                <label className="block text-xs font-semibold text-content-secondary mb-1.5">
                  Blended Persona Name <span className="text-success">*</span>
                </label>
                <input
                  type="text"
                  value={blendName}
                  onChange={(e) => setBlendName(e.target.value)}
                  placeholder="e.g. Silas & Sarah Hybrid"
                  className="w-full bg-app border border-line rounded-lg p-2.5 text-xs text-content placeholder-content-muted focus:border-success focus:outline-none"
                  required
                />
              </div>

              {/* Parent Voice Selectors */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-content-secondary mb-1.5">
                    Parent Voice A <span className="text-success">*</span>
                  </label>
                  <select
                    value={blendVoiceA}
                    onChange={(e) => setBlendVoiceA(e.target.value)}
                    className="w-full bg-app border border-line rounded-lg p-2.5 text-xs text-content focus:border-success focus:outline-none font-mono"
                    required
                  >
                    <option value="" disabled>Select Voice A</option>
                    {localVoices.filter(isCustomVoice).map((v) => (
                      <option key={`blend-a-${v.id}`} value={v.id}>
                        {v.name} ({languageLabel(v.language)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-content-secondary mb-1.5">
                    Parent Voice B <span className="text-success">*</span>
                  </label>
                  <select
                    value={blendVoiceB}
                    onChange={(e) => setBlendVoiceB(e.target.value)}
                    className="w-full bg-app border border-line rounded-lg p-2.5 text-xs text-content focus:border-success focus:outline-none font-mono"
                    required
                  >
                    <option value="" disabled>Select Voice B</option>
                    {localVoices.filter(isCustomVoice).map((v) => (
                      <option key={`blend-b-${v.id}`} value={v.id}>
                        {v.name} ({languageLabel(v.language)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Interpolation Weight Slider */}
              <div className="p-3.5 rounded-lg bg-ink-900 border border-line space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-content-secondary">Interpolation Balance</span>
                  <span className="font-mono text-success font-bold">
                    {((1 - blendWeightB) * 100).toFixed(0)}% A / {(blendWeightB * 100).toFixed(0)}% B
                  </span>
                </div>

                {/* Visual Ratio Bar */}
                <div className="h-2 w-full bg-elevated rounded-full overflow-hidden flex">
                  <div
                  className="h-full bg-info transition-all duration-150"
                    style={{ width: `${(1 - blendWeightB) * 100}%` }}
                    title={`Voice A: ${((1 - blendWeightB) * 100).toFixed(0)}%`}
                  />
                  <div
                  className="h-full bg-success transition-all duration-150"
                    style={{ width: `${blendWeightB * 100}%` }}
                    title={`Voice B: ${(blendWeightB * 100).toFixed(0)}%`}
                  />
                </div>

                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={blendWeightB}
                  onChange={(e) => setBlendWeightB(parseFloat(e.target.value))}
                  className="w-full accent-success cursor-pointer"
                />

                {/* Quick Preset Buttons */}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setBlendWeightB(0.25)}
                    className={`px-2 py-1 rounded text-2xs font-mono transition-colors ${
                      blendWeightB === 0.25
                        ? 'bg-success/20 text-success border border-success/40'
                        : 'bg-surface-2 text-content-secondary hover:text-content border border-line'
                    }`}
                  >
                    75% A / 25% B
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlendWeightB(0.5)}
                    className={`px-2 py-1 rounded text-2xs font-mono transition-colors ${
                      blendWeightB === 0.5
                        ? 'bg-success/20 text-success border border-success/40'
                        : 'bg-surface-2 text-content-secondary hover:text-content border border-line'
                    }`}
                  >
                    50% / 50% (Balanced)
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlendWeightB(0.75)}
                    className={`px-2 py-1 rounded text-2xs font-mono transition-colors ${
                      blendWeightB === 0.75
                        ? 'bg-success/20 text-success border border-success/40'
                        : 'bg-surface-2 text-content-secondary hover:text-content border border-line'
                    }`}
                  >
                    25% A / 75% B
                  </button>
                </div>
              </div>

              {/* Description */}
              <div>
                <label className="block text-xs font-semibold text-content-secondary mb-1.5">
                  Description / Notes <span className="text-content-muted font-normal">(optional)</span>
                </label>
                <input
                  type="text"
                  value={blendDescription}
                  onChange={(e) => setBlendDescription(e.target.value)}
                  placeholder="e.g. Blended archetype for corporate tech narration"
                  className="w-full bg-app border border-line rounded-lg p-2.5 text-xs text-content placeholder-content-muted focus:border-success focus:outline-none"
                />
              </div>

              {/* Status & Results */}
              {blendStatus && (
                <div
                  className={`p-3 rounded-lg text-xs font-mono flex items-center space-x-2 ${
                    blendStatus.includes('failed')
                      ? 'bg-danger/10 border border-danger/20 text-danger'
                      : 'bg-success/10 border border-success/20 text-success'
                  }`}
                >
                  {blendStatus.includes('failed') ? (
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  )}
                  <span>{blendStatus}</span>
                </div>
              )}

              {blendResultMetrics && (
                <div className="grid grid-cols-2 gap-2 p-2.5 rounded-lg bg-ink-900 border border-line text-2xs font-mono">
                  <div className="text-content-secondary">
                    Sim to Voice A: <span className="text-success font-bold">{(blendResultMetrics.simA * 100).toFixed(1)}%</span>
                  </div>
                    <div className="text-content-secondary">
                    Sim to Voice B: <span className="text-success font-bold">{(blendResultMetrics.simB * 100).toFixed(1)}%</span>
                  </div>
                </div>
              )}
            </form>

            {/* Sticky Action Footer */}
            <div className="p-4 border-t border-line bg-ink-900 shrink-0 flex items-center justify-end space-x-3">
              <button
                type="button"
                onClick={() => setShowBlendModal(false)}
                className="px-4 py-2 rounded-lg bg-elevated hover:bg-line text-content-secondary hover:text-content text-xs font-semibold transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="voice-blend-form"
                disabled={
                  isBlending ||
                  !blendName.trim() ||
                  !blendVoiceA ||
                  !blendVoiceB ||
                  blendVoiceA === blendVoiceB ||
                  localVoices.filter(isCustomVoice).length < 2
                }
                className="flex items-center space-x-2 px-5 py-2 rounded-lg bg-brand hover:brightness-110 text-ink-1000 text-xs font-semibold transition-[filter] disabled:opacity-50"
              >
                {isBlending ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Interpolating Embeddings...</span>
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
      )}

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

      {/* Voice Optimization & Realism Tips Modal */}
      <VoiceTipsModal
        isOpen={showTipsModal}
        onClose={() => setShowTipsModal(false)}
        onApplyPrompt={(newPrompt) => {
          setText(newPrompt);
          setSpokenPrompt(newPrompt);
        }}
      />
    </div>
  );
};
