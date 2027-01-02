import type {
  HardwareInfo,
  HardwareProfile,
  LicenseRisk,
  RuntimeStatusResponse,
  SystemFitAssessment,
} from '../types';

export interface SidecarBackendCapabilities {
  backend: string;
  supportsSpeed: boolean;
  supportsInstruct: boolean;
  supportsNumStep: boolean;
  numStepMax: number;
  supportsSplitSentences: boolean;
  speedNote?: string;
  instructNote?: string;
  numStepNote?: string;
}

const ENGINE_DISPLAY_NAME_MAP: Record<string, string> = {
  'qwen3-tts': 'VoxForge Studio Engine',
  'edge-tts': 'Edge Cloud Relay',
  'piper-tts': 'Piper Local',
  kokoro: 'Kokoro-82M',
  'openai-router': 'API Router',
  'mock-tts': 'Test Tone',
  'pocket-tts': 'Pocket TTS',
  voxcpm2: 'VoxCPM2',
};

function humanizeEngineIdentifier(raw: string): string {
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Human-readable engine name for UI surfaces. Internal engine IDs (such as
 * the legacy `qwen3-tts` compatibility ID) stay in API payloads, but must not
 * leak into labels, subtitles, or capability cards.
 */
export function getEngineDisplayName(engineId?: string | null): string {
  const raw = (engineId || '').trim();
  if (!raw) return 'Unknown engine';
  const normalized = raw.toLowerCase();
  const known = ENGINE_DISPLAY_NAME_MAP[normalized];
  if (known) return known;
  if (normalized.includes('qwen')) return 'VoxForge Studio Engine';
  if (normalized.includes('piper')) return 'Piper Local';
  if (normalized.includes('kokoro')) return 'Kokoro-82M';
  if (normalized === 'edge' || normalized.startsWith('edge-') || normalized.startsWith('edge_')) {
    return 'Edge Cloud Relay';
  }
  if (normalized.includes('router') || normalized.includes('openai')) return 'API Router';
  if (normalized.includes('mock')) return 'Test Tone';
  if (normalized.includes('voxcpm')) return 'VoxCPM2';
  return humanizeEngineIdentifier(raw) || 'Unknown engine';
}

/** Human-readable label for an optional sidecar backend identifier. */
export function getEngineBackendDisplayName(backend?: string | null): string {
  const raw = (backend || '').trim();
  if (!raw) return 'Neural sidecar';
  const normalized = raw.toLowerCase();
  const labels: Record<string, string> = {
    'local-dsp': 'Tone Match (local DSP)',
    omnivoice: 'OmniVoice',
    indicf5: 'IndicF5',
    cosyvoice: 'CosyVoice',
    cosyvoice3: 'CosyVoice 3',
    f5tts: 'F5-TTS',
    'f5-tts': 'F5-TTS',
    kokoro: 'Kokoro',
    chatterbox: 'Chatterbox',
    kitten: 'KittenTTS',
    canto: 'Canto-TTS',
    pocket: 'Pocket TTS',
    voxcpm: 'VoxCPM2',
    voxcpm2: 'VoxCPM2',
    qwen3_tts: 'Qwen3-TTS',
    'qwen3-tts': 'Qwen3-TTS',
  };
  return labels[normalized] || humanizeEngineIdentifier(raw) || 'Neural sidecar';
}

export function getSidecarBackendCapabilities(backendLabel?: string | null): SidecarBackendCapabilities {
  const raw = (backendLabel || '').trim().toLowerCase();
  if (raw.includes('indicf5')) {
    return {
      backend: 'indicf5',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: true,
      speedNote: 'IndicF5 uses its native speaking pace.',
      instructNote: 'IndicF5 ignores delivery style text prompts.',
      numStepNote: 'IndicF5 uses a fixed diffusion schedule.',
    };
  }
  if (raw.includes('cosyvoice')) {
    return {
      backend: 'cosyvoice',
      supportsSpeed: true,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: false,
      instructNote: 'CosyVoice zero-shot/cross-lingual mode ignores delivery style prompts.',
      numStepNote: 'CosyVoice uses a fixed inference schedule.',
    };
  }
  if (raw.includes('f5tts') || raw.includes('f5-tts')) {
    return {
      backend: 'f5tts',
      supportsSpeed: true,
      supportsInstruct: false,
      supportsNumStep: true,
      numStepMax: 64,
      supportsSplitSentences: false,
      instructNote: 'F5-TTS ignores delivery style text prompts.',
    };
  }
  if (raw.includes('chatterbox')) {
    return {
      backend: 'chatterbox',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: false,
      speedNote: 'Chatterbox uses its native speaking pace.',
      instructNote: 'Chatterbox ignores delivery style text prompts.',
      numStepNote: 'Chatterbox uses a fixed inference schedule.',
    };
  }
  if (raw.includes('kitten')) {
    return {
      backend: 'kitten',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: false,
      speedNote: 'KittenTTS uses its native speaking pace.',
      instructNote: 'KittenTTS ignores delivery style text prompts.',
      numStepNote: 'KittenTTS uses a fixed inference schedule.',
    };
  }
  if (raw.includes('canto')) {
    return {
      backend: 'canto',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: false,
      speedNote: 'Canto-TTS uses its native speaking pace.',
      instructNote: 'Canto-TTS ignores delivery style text prompts.',
      numStepNote: 'Canto-TTS uses a fixed inference schedule.',
    };
  }
  if (raw.includes('pocket')) {
    return {
      backend: 'pocket',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: false,
      speedNote: 'Pocket TTS uses its native speaking pace.',
      instructNote: 'Pocket TTS ignores delivery style text prompts.',
      numStepNote: 'Pocket TTS uses a fixed inference schedule.',
    };
  }
  if (raw.includes('qwen3_tts') || raw.includes('qwen3-tts')) {
    return {
      backend: 'qwen3_tts',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: false,
      numStepMax: 64,
      supportsSplitSentences: true,
      speedNote: 'Qwen3-TTS Base uses its native speaking pace.',
      instructNote: 'Qwen3-TTS Base ignores delivery style text prompts.',
      numStepNote: 'Qwen3-TTS Base uses a fixed inference schedule.',
    };
  }
  if (raw.includes('voxcpm')) {
    return {
      backend: 'voxcpm',
      supportsSpeed: false,
      supportsInstruct: false,
      supportsNumStep: true,
      numStepMax: 16,
      supportsSplitSentences: false,
      speedNote: 'VoxCPM uses its native speaking pace.',
      instructNote: 'VoxCPM ignores delivery style text prompts.',
      numStepNote: 'VoxCPM supports 4–16 inference steps.',
    };
  }
  return {
    backend: raw.includes('omnivoice') ? 'omnivoice' : raw || 'omnivoice',
    supportsSpeed: true,
    supportsInstruct: true,
    supportsNumStep: true,
    numStepMax: 64,
    supportsSplitSentences: true,
  };
}

export interface LicenseChipInfo {
  label: string;
  tone: 'success' | 'danger' | 'amber';
  detail: string;
}

export function getLicenseChipInfo(risk: LicenseRisk, license?: string): LicenseChipInfo {
  const licText = (license || '').trim();
  if (risk === 'permissive') {
    const perVoiceNote = /per-voice/i.test(licText);
    return {
      label: 'Commercial OK',
      tone: 'success',
      detail: perVoiceNote
        ? `Permissive repository (${licText}) — verify individual voice dataset terms for commercial releases.`
        : licText
          ? `Permissive upstream license (${licText}).`
          : 'Permissive upstream license.',
    };
  }
  if (risk === 'restricted') {
    if (/cc-by-nc|non-?commercial/i.test(licText)) {
      return {
        label: 'Non-commercial',
        tone: 'danger',
        detail: `Non-commercial model weights (${licText || 'CC-BY-NC'}). Personal/research use only without separate permission.`,
      };
    }
    return {
      label: 'Check terms',
      tone: 'amber',
      detail: `Restricted / conditional upstream terms (${licText || 'custom license'}). Review before commercial use.`,
    };
  }
  if (/mirror/i.test(licText)) {
    return {
      label: 'Community mirror',
      tone: 'amber',
      detail: 'Third-party community mirror — confirm upstream license terms before installing.',
    };
  }
  return {
    label: 'Check terms',
    tone: 'amber',
    detail: 'Unverified or no license declared upstream — review before commercial use.',
  };
}

export interface EngineReferenceInfo {
  id: string;
  name: string;
  category: string;
  description: string;
  docsUrl: string;
  docsLabel: string;
  license: string;
  footprint: string;
  minRamMb: number;
  minVramMb: number;
  pros: string[];
  cons: string[];
  bestFor: string[];
}

export const ENGINE_REFERENCE_MAP: Record<string, EngineReferenceInfo> = {
  'edge-tts': {
    id: 'edge-tts',
    name: 'Microsoft Edge Cloud Relay',
    category: 'Rust Cloud Relay',
    description:
      'Pure-Rust WebSocket relay streaming 130+ high-naturalness Microsoft Azure neural voices (incl. English, Malayalam, Hindi, Arabic, Cantonese HK, Japanese) with sub-second response and zero local model weight footprint.',
    docsUrl:
      'https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=tts',
    docsLabel: 'Microsoft Neural Voice Docs',
    license: 'Cloud Service Terms',
    footprint: '0 MB local',
    minRamMb: 128,
    minVramMb: 0,
    pros: [
      'Instant startup with no Python required and no GB weight downloads',
      'Covers 130+ languages & regional scripts accurately',
      'Clean studio-ready prosody even on low-spec laptops',
    ],
    cons: [
      'Requires active internet connection (not offline/air-gapped)',
      'Text is sent to Microsoft\'s online relay and subject to Microsoft service terms',
      'Preset voices only unless paired with VoxForge cross-lingual DSP cloning',
    ],
    bestFor: [
      'Zero-setup instant multilingual speech (Malayalam, Hindi, Arabic, Cantonese)',
      'Low-RAM / CPU-only laptops without NVIDIA GPUs',
    ],
  },
  'piper-tts': {
    id: 'piper-tts',
    name: 'Piper Local Neural ONNX Engine',
    category: 'Offline Native C++ / No Python Required',
    description:
      'Fast local VITS neural ONNX synthesis running natively via pre-built C++ Piper runtime without Python. Delivers deterministic, completely offline privacy with compact ~27–60 MB per-voice weights.',
    docsUrl: 'https://github.com/rhasspy/piper',
    docsLabel: 'Piper Official Repo',
    license: 'MIT (Binary) / Per-Voice',
    footprint: '~22 MB CLI + ~60 MB/voice',
    minRamMb: 512,
    minVramMb: 0,
    pros: [
      '100% offline, private, and deterministic; no Python required for core synthesis',
      'Faster than real-time on standard laptop CPUs',
      'Tiny disk & RAM footprint (~60 MB per voice)',
    ],
    cons: [
      'Single-speaker preset per weight file (no reference voice cloning)',
      'Requires downloading at least one .onnx voice weight from Model Catalog',
    ],
    bestFor: [
      'Air-gapped offline narration & local CPU voice agents',
      'Ultra-low-latency desktop or embedded deployment',
    ],
  },
  kokoro: {
    id: 'kokoro',
    name: 'Kokoro-82M Neural Engine',
    category: 'Lightweight Local StyleTTS2 Sidecar',
    description:
      'Compact 82M-parameter Apache-2.0 neural synthesis engine offering natural conversational inflection across English, Japanese, Mandarin, French, and Spanish via local sidecar (:8880).',
    docsUrl: 'https://huggingface.co/hexgrad/Kokoro-82M',
    docsLabel: 'Kokoro-82M Model Card',
    license: 'Apache-2.0',
    footprint: '~310 MB weights + Optional Kokoro Python sidecar',
    minRamMb: 2048,
    minVramMb: 0,
    pros: [
      'Top naturalness-to-size ratio at just 82M parameters (Apache-2.0)',
      'Comfortable on CPU or entry GPUs without 6+ GB VRAM',
    ],
    cons: [
      'Requires optional Python Kokoro runtime package & port 8880 sidecar',
      'Curated speaker presets only (not open-ended reference cloning)',
    ],
    bestFor: [
      'Studio audiobooks & natural narration on standard CPUs / 4 GB GPUs',
      'Commercial Apache-2.0 offline speech generation',
    ],
  },
  'pocket-tts': {
    id: 'pocket-tts',
    name: 'Pocket TTS CPU Engine',
    category: 'Compact CPU-First Neural Sidecar',
    description:
      'Kyutai Labs ~100M continuous audio LM optimized for faster-than-real-time speech on laptop CPUs. Non-gated weights provide preset voices; zero-shot cloning requires gated weights and Hugging Face authentication.',
    docsUrl: 'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning',
    docsLabel: 'Pocket TTS Model Card',
    license: 'CC-BY-4.0 (weights) / MIT (code)',
    footprint: '~219 MB weights + Pocket TTS Python sidecar',
    minRamMb: 1024,
    minVramMb: 0,
    pros: [
      'Fast CPU-only synthesis without a GPU',
      'Small 219 MB English weights, optional int8 quantization',
    ],
    cons: [
      'Non-gated weights exclude voice cloning',
      'Requires Python + torch; limited European language coverage',
    ],
    bestFor: [
      'Low-RAM laptops and CPU-only conversational agents',
      'Fast preset-voice dictation and screen readers',
    ],
  },
  'voxcpm2': {
    id: 'voxcpm2',
    name: 'VoxCPM2 Multilingual Engine',
    category: 'Isolated Optional Heavy Sidecar',
    description:
      'OpenBMB tokenizer-free TTS and zero-shot cloning model. Requires a separate Python 3.10-3.12 environment with PyTorch and CUDA 12+; not part of default pinned installs.',
    docsUrl: 'https://huggingface.co/openbmb/VoxCPM2',
    docsLabel: 'VoxCPM2 Model Card',
    license: 'Apache-2.0',
    footprint: '~4.6 GB + 377 MB AudioVAE | optional isolated env',
    minRamMb: 8192,
    minVramMb: 8192,
    pros: [
      'High-fidelity multilingual zero-shot cloning with Apache-2.0 weights',
      'Natural 44.1 kHz tokenizer-free synthesis',
    ],
    cons: [
      'Heavy downloads and CUDA requirement',
      'Needs isolated Python <3.13 environment; not auto-installed',
    ],
    bestFor: [
      '8 GB+ CUDA workstations with isolated Python environments',
    ],
  },
  'qwen3-tts': {
    id: 'qwen3-tts',
    name: 'VoxForge Studio Engine',
    category: 'Local Voice Cloning + Optional Tone Match',
    description:
      'Local voice cloning via optional neural sidecar (OmniVoice, opt-in IndicF5, Chatterbox-Turbo, CosyVoice 2/3, F5-TTS, gated Pocket TTS, isolated VoxCPM2) or explicit non-neural Tone Match opt-in. Without a ready sidecar, cloning fails closed instead of silently degrading.',
    docsUrl: 'https://huggingface.co/k2-fsa/OmniVoice',
    docsLabel: 'OmniVoice / Neural Sidecar Docs',
    license: 'AGPL-3.0-only (VoxForge) · per-model sidecar licenses (OmniVoice/F5 CC-BY-NC)',
    footprint: '0 MB built-in Rust core · 0.2–4.6 GB optional PyTorch sidecars',
    minRamMb: 1024,
    minVramMb: 4096,
    pros: [
      'Fail-closed: requests never silently fall back to non-neural synthesis',
      'Tone Match is explicit opt-in with an Edge-TTS cloud-text disclosure',
      'Reports actual backend/device metadata on clones and every render',
    ],
    cons: [
      'Neural cloning requires a running cloning-capable Python sidecar',
      'Tone Match (Edge-TTS + DSP) is not neural cloning and sends text to Microsoft online TTS',
      'Some sidecar weights are non-commercial or conditional (OmniVoice, F5-TTS, KittenTTS 2) and require explicit license acknowledgment',
    ],
    bestFor: [
      'Neural cloned voices and cross-lingual dubbing with a ready sidecar',
      'Machines with >=4 GB CUDA/MPS VRAM, or explicit CPU Tone Match opt-in',
    ],
  },
  'openai-router': {
    id: 'openai-router',
    name: 'OpenAI & OpenRouter Cloud Gateway',
    category: 'BYO-Key Cloud Speech Router',
    description:
      'Direct API router dispatching /v1/audio/speech requests to OpenAI TTS (tts-1, tts-1-hd, gpt-4o-mini-tts) or compatible OpenRouter endpoints using your own API key.',
    docsUrl: 'https://platform.openai.com/docs/guides/text-to-speech',
    docsLabel: 'OpenAI TTS Docs',
    license: 'Pay-per-use API Key',
    footprint: '0 MB local',
    minRamMb: 128,
    minVramMb: 0,
    pros: [
      'Zero local GPU or disk overhead on host machine',
      'Drop-in compatibility for OpenAI commercial voices',
    ],
    cons: [
      'Requires paid API key (OPENAI_API_KEY) and sends text externally',
      'No local reference cloning',
    ],
    bestFor: [
      'Production cloud fallback or hybrid BYO-key enterprise teams',
    ],
  },
  'mock-tts': {
    id: 'mock-tts',
    name: 'In-Memory Synthesis Test Harness',
    category: 'Developer Diagnostic Signal Generator',
    description:
      'Deterministic 440 Hz mathematical waveform generator used exclusively for CI regression tests, pipeline dry-runs, and audio transport verification (never speech).',
    docsUrl: 'https://github.com/AMG555/VoxForge/blob/main/docs/architecture.md',
    docsLabel: 'VoxForge Architecture Docs',
    license: 'AGPL-3.0-only',
    footprint: '0 MB',
    minRamMb: 64,
    minVramMb: 0,
    pros: [
      'Sub-millisecond deterministic WAV output for automated QA tests',
    ],
    cons: [
      'Produces synthetic test tone rather than human speech',
    ],
    bestFor: [
      'Automated API & DSP pipeline verification only',
    ],
  },
};

export function assessEngineSystemFit(
  engineId: string,
  hardware: HardwareProfile | HardwareInfo | null | undefined,
  runtimeStatus?: RuntimeStatusResponse | null
): SystemFitAssessment {
  const ref = ENGINE_REFERENCE_MAP[engineId];
  const profile: HardwareProfile | undefined =
    hardware && 'total_memory_mb' in hardware
      ? (hardware as HardwareProfile)
      : (hardware as HardwareInfo | null | undefined)?.hardware_profile;

  if (!ref) {
    return {
      tier: 'good',
      score: 75,
      label: 'Compatible',
      reason: 'Ready on current host configuration.',
    };
  }

  if (!profile) {
    return {
      tier: ref.minVramMb === 0 ? 'optimal' : 'good',
      score: ref.minVramMb === 0 ? 92 : 76,
      label: ref.minVramMb === 0 ? 'CPU / Cloud Ready' : 'Host Probe Pending',
      reason: `Minimum ${(ref.minRamMb / 1024).toFixed(1)} GB RAM.`,
    };
  }

  const totalRam = profile.total_memory_mb;
  const maxAccelVram = (profile.gpus || [])
    .filter((g) => g.has_cuda || g.has_mps)
    .reduce((max, g) => Math.max(max, g.vram_mb), 0);

  if (totalRam > 0 && totalRam < ref.minRamMb) {
    return {
      tier: 'insufficient',
      score: 15,
      label: 'Low RAM',
      reason: `Needs ${(ref.minRamMb / 1024).toFixed(1)} GB RAM; host detects ${(totalRam / 1024).toFixed(1)} GB.`,
    };
  }

  if (ref.minVramMb > 0) {
    const accelGpu = profile.gpus.find((g) => g.has_cuda || g.has_mps);
    const gpuName = accelGpu?.name || 'GPU';
    const sidecar = runtimeStatus?.neural_sidecar;
    const sidecarReady = Boolean(
      sidecar?.running && (sidecar.ready ?? Boolean(sidecar.backend))
    );
    const sidecarDevice = String(sidecar?.device || '').toLowerCase();
    const sidecarOnGpu = Boolean(
      sidecarReady &&
        sidecarDevice &&
        !['cpu', 'unknown'].includes(sidecarDevice)
    );
    // Never call the engine GPU-accelerated from host hardware alone when the
    // runtime probe reports CPU-only PyTorch. When a sidecar is live its own
    // device/CUDA report wins over the package probe, which may belong to a
    // different interpreter than the running sidecar process.
    const runtimeCuda = sidecarReady
      ? sidecarOnGpu
      : Boolean(runtimeStatus?.python_packages?.cuda_torch === true);
    const runtimeTorch = Boolean(
      runtimeStatus?.python_packages?.torch === true ||
        Boolean(sidecar?.torch_version) ||
        typeof sidecar?.cuda_available === 'boolean'
    );

    if (sidecarReady) {
      if (sidecarOnGpu) {
        const deviceLabel =
          sidecar?.device_name &&
          sidecar.device_name.toLowerCase() !== sidecarDevice
            ? sidecar.device_name
            : sidecar?.device || 'GPU';
        const torchLabel = sidecar?.torch_version
          ? ` · PyTorch ${sidecar.torch_version}`
          : '';
        return {
          tier: 'optimal',
          score: 94,
          label: 'GPU Accelerated',
          reason: `Neural sidecar${sidecar?.backend ? ` (${sidecar.backend})` : ''} is running on ${deviceLabel}${torchLabel}.`,
        };
      }
      // A ready sidecar reporting CPU means inference is CPU-bound even if the
      // host has a GPU or another interpreter has CUDA wheels installed.
      if (sidecar?.device_fallback) {
        const fallbackReason = String(sidecar.device_fallback_reason || '').trim();
        return {
          tier: 'cpu_slow',
          score: 68,
          label: 'CPU Fallback · GPU Load Failed',
          reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) is available, but the neural sidecar fell back to CPU${fallbackReason ? `: ${fallbackReason}` : ''}. Restart the engine or check the sidecar log; CPU inference is ~10× slower.`,
        };
      }
      if (maxAccelVram >= 3500) {
        const torchLabel = sidecar?.torch_version
          ? ` (PyTorch ${sidecar.torch_version})`
          : '';
        const activeSidecarHasCudaTorch = Boolean(
          sidecar?.cuda_available === true ||
            (sidecar?.torch_version && !/\+cpu\b/i.test(sidecar.torch_version))
        );
        const cudaInstalledButSidecarOnCpu = Boolean(
          activeSidecarHasCudaTorch ||
            (runtimeStatus?.python_packages?.cuda_torch === true &&
              !sidecar?.torch_version)
        );
        if (cudaInstalledButSidecarOnCpu) {
          return {
            tier: 'cpu_slow',
            score: 74,
            label: 'CPU Runtime · Restart Needed',
            reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) is available and CUDA PyTorch is installed${torchLabel}, but the active neural sidecar is running on CPU. Restart the engine to use the GPU.`,
          };
        }
        return {
          tier: 'cpu_slow',
          score: 74,
          label: 'CPU-only Runtime · GPU Setup Needed',
          reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) is available, but the active neural sidecar is running on CPU${torchLabel}. Re-run Runtime Setup to use the CUDA-enabled managed environment.`,
        };
      }
    }

    if (runtimeStatus && runtimeTorch && !runtimeCuda && maxAccelVram >= 3500) {
      return {
        tier: 'cpu_slow',
        score: 74,
        label: 'CPU-only PyTorch · GPU Setup Needed',
        reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) is available, but the active Python runtime reports CPU-only PyTorch${sidecar?.device ? ` (sidecar on ${sidecar.device})` : ''}. Re-run Runtime Setup to use the CUDA-enabled managed environment.`,
      };
    }

    if (runtimeStatus && !runtimeTorch && maxAccelVram >= 3500) {
      return {
        tier: 'cpu_slow',
        score: 72,
        label: 'CUDA Runtime Not Installed',
        reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) is available, but no PyTorch runtime was detected. Run Runtime Setup (Full Voice Cloning) to install the managed CUDA sidecar environment.`,
      };
    }

    if (maxAccelVram >= ref.minVramMb) {
      if (runtimeStatus && !runtimeCuda) {
        return {
          tier: 'good',
          score: 84,
          label: 'GPU Capable · CUDA Pending',
          reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) detected; confirm CUDA-enabled PyTorch in Runtime Setup.`,
        };
      }
      return {
        tier: runtimeStatus ? 'good' : 'optimal',
        score: runtimeStatus ? 88 : 94,
        label: runtimeStatus ? 'GPU Ready · Sidecar Offline' : 'GPU Capable · Runtime Pending',
        reason: runtimeStatus
          ? `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) with CUDA-enabled PyTorch is installed; start the neural sidecar to enable GPU cloning.`
          : `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) detected; Runtime Setup confirms CUDA acceleration.`,
      };
    }
    if (maxAccelVram >= 3500) {
      return {
        tier: 'good',
        score: 82,
        label: '4 GB VRAM Mode',
        reason: `${gpuName} (${(maxAccelVram / 1024).toFixed(1)} GB VRAM) runs fp16 + auto CPU offload smoothly.`,
      };
    }
    return {
      tier: engineId === 'qwen3-tts' ? 'good' : 'cpu_slow',
      score: engineId === 'qwen3-tts' ? 78 : 55,
      label: engineId === 'qwen3-tts' ? 'Sidecar Optional · GPU Ideal' : 'CPU Slow',
      reason: `Neural cloning needs a ready cloning-capable sidecar; optional PyTorch models recommend ${(ref.minVramMb / 1024).toFixed(1)} GB CUDA/MPS VRAM. Without one, only explicit non-neural Tone Match opt-in is available.`,
    };
  }

  const ramGb = (totalRam / 1024).toFixed(1);
  if (engineId === 'edge-tts' || engineId === 'openai-router') {
    return {
      tier: 'good',
      score: 86,
      label: 'Cloud Relay',
      reason: `Minimal local footprint on ${ramGb} GB RAM; streams audio over HTTPS/WebSocket.`,
    };
  }
  return {
    tier: 'optimal',
    score: 92,
    label: 'Fast CPU Ready',
    reason: `Ideal fit for your ${ramGb} GB RAM & ${profile.cpu_logical_threads}-thread CPU (${profile.simd?.avx2 ? 'AVX2 SIMD' : profile.simd?.neon ? 'ARM NEON' : 'CPU'}).`,
  };
}

export function getFitBadgeClasses(tier?: SystemFitAssessment['tier']): string {
  switch (tier) {
    case 'optimal':
      return 'bg-success/15 text-success border-success/35';
    case 'good':
      return 'bg-elevated text-content-secondary border-line';
    case 'cpu_slow':
      return 'bg-caution/10 text-caution border-caution/30';
    case 'insufficient':
    default:
      return 'bg-danger/15 text-danger border-danger/35';
  }
}
