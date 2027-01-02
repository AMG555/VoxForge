import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  compactEngineCode,
  formatDeviceLabel,
  formatTimecode,
  insertTagAtSelection,
  isCustomVoice,
  isParalinguisticTagToken,
  isServerBackedClone,
  tokenizeTeleprompterPrompt,
} from '../src/utils/voiceHelpers.ts';
import {
  assessEngineSystemFit,
  getFitBadgeClasses,
} from '../src/services/engineMetadata.ts';
import {
  installFooterStatus,
  installHeadline,
  installPhaseLabel,
  isActiveInstallPhase,
  isInstallWorking,
} from '../src/utils/catalogProgress.ts';
import { parsePipelineClipboardJson } from '../src/utils/pipelineImport.ts';
import {
  TIMELINE_TAG_SUGGESTIONS,
  applyCueSuggestionAtCaret,
  cueTagSlug,
  filterCueTagSuggestions,
  findOpenCueTagQuery,
  getParalinguisticTagMeta,
  isRecognizedParalinguisticTagToken,
  splitCueTaggedText,
} from '../src/utils/paralinguisticTags.ts';

test('isCustomVoice detects tags and known ID prefixes', () => {
  assert.equal(isCustomVoice(null), false);
  assert.equal(
    isCustomVoice({ id: 'en-US-AriaNeural', name: 'Aria', engine_id: 'edge-tts', language: 'en-US' }),
    false
  );
  assert.equal(
    isCustomVoice({ id: 'qwen3-cloned-123', name: 'Clone', engine_id: 'qwen3-tts', language: 'en-US' }),
    true
  );
  assert.equal(
    isCustomVoice({ id: 'abc', name: 'Tagged', engine_id: 'qwen3-tts', language: 'ml-IN', tags: ['blended'] }),
    true
  );
});

test('isServerBackedClone only matches cloned profiles', () => {
  assert.equal(
    isServerBackedClone({ id: 'designed-1', name: 'Design', engine_id: 'qwen3-tts', language: 'en-US', tags: ['designed'] }),
    false
  );
  assert.equal(
    isServerBackedClone({ id: 'qwen3-cloned-9', name: 'Clone', engine_id: 'qwen3-tts', language: 'en-US' }),
    true
  );
});

test('formatTimecode handles invalid, zero, and positive durations', () => {
  assert.equal(formatTimecode(-1), '00:00.00');
  assert.equal(formatTimecode(Number.NaN), '00:00.00');
  assert.equal(formatTimecode(0), '00:00.00');
  assert.equal(formatTimecode(65.25), '01:05.25');
});

test('compactEngineCode and formatDeviceLabel normalize labels', () => {
  assert.equal(compactEngineCode('qwen3-tts'), 'STUDIO');
  assert.equal(compactEngineCode('piper-tts'), 'PIPER');
  assert.equal(compactEngineCode('edge-tts'), 'EDGE');
  assert.equal(compactEngineCode(''), 'LOCAL');
  assert.equal(formatDeviceLabel('AMD64 Family 25 Model 33'), 'CPU');
  assert.equal(formatDeviceLabel('CUDA:0'), 'CUDA:0');
  assert.equal(formatDeviceLabel(null), 'CPU');
});

test('assessEngineSystemFit scores CPU-only vs CUDA hardware accurately', () => {
  const cpuOnly = {
    total_memory_mb: 16384,
    cpu_logical_threads: 8,
    simd: { avx2: true, neon: false },
    gpus: [],
  };
  const piperFit = assessEngineSystemFit('piper-tts', cpuOnly);
  assert.equal(piperFit.tier, 'optimal');
  assert.match(piperFit.label, /CPU/i);

  const edgeFit = assessEngineSystemFit('edge-tts', cpuOnly);
  assert.equal(edgeFit.tier, 'good');
  assert.match(edgeFit.label, /Cloud/i);

  const lowRamFit = assessEngineSystemFit('kokoro', {
    total_memory_mb: 512,
    cpu_logical_threads: 2,
    simd: { avx2: false, neon: false },
    gpus: [],
  });
  assert.equal(lowRamFit.tier, 'insufficient');
  assert.match(getFitBadgeClasses(lowRamFit.tier), /danger/);
  assert.match(getFitBadgeClasses(piperFit.tier), /success/);
});

test('assessEngineSystemFit reflects live sidecar CPU/CUDA state over host GPU', () => {
  const cudaHost = {
    total_memory_mb: 32768,
    cpu_logical_threads: 16,
    simd: { avx2: true, neon: false },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 3060',
        vram_mb: 6144,
        has_cuda: true,
        has_mps: false,
      },
    ],
  };
  const baseRuntime = {
    python_available: true,
    sidecar_script_available: true,
    neural_sidecar: { running: false },
  };

  const cpuSidecarRuntime = {
    ...baseRuntime,
    python_executable: 'python',
    python_packages: { torch: true, cuda_torch: true },
    neural_sidecar: {
      running: true,
      ready: true,
      backend: 'omnivoice',
      device: 'cpu',
      device_name: 'AMD64 Family 23',
      torch_version: '2.15.0+cpu',
      cuda_available: false,
      cloning_capable: true,
    },
  };
  const cpuFit = assessEngineSystemFit('qwen3-tts', cudaHost, cpuSidecarRuntime);
  assert.equal(cpuFit.tier, 'cpu_slow');
  assert.match(cpuFit.label, /CPU-only Runtime/i);
  assert.match(cpuFit.reason, /Re-run Runtime Setup/);
  assert.match(cpuFit.reason, /sidecar is running on CPU/);
  assert.match(cpuFit.reason, /PyTorch 2\.15\.0\+cpu/);

  // Ready sidecar on CPU also wins over a stale CUDA package probe.
  const noSidecarCpuTorch = {
    ...baseRuntime,
    python_packages: { torch: true, cuda_torch: false },
    neural_sidecar: { running: false },
  };
  const pythonCpuFit = assessEngineSystemFit('qwen3-tts', cudaHost, noSidecarCpuTorch);
  assert.equal(pythonCpuFit.tier, 'cpu_slow');
  assert.match(pythonCpuFit.label, /CPU-only PyTorch/i);

  const cudaSidecarRuntime = {
    ...baseRuntime,
    python_executable: 'runtime/.venv/Scripts/python.exe',
    python_packages: { torch: true, cuda_torch: true },
    neural_sidecar: {
      running: true,
      ready: true,
      backend: 'omnivoice',
      device: 'cuda:0',
      device_name: 'NVIDIA GeForce GTX 1650',
      torch_version: '2.6.0+cu124',
      cuda_available: true,
      cloning_capable: true,
    },
  };
  const cudaFit = assessEngineSystemFit('qwen3-tts', cudaHost, cudaSidecarRuntime);
  assert.equal(cudaFit.tier, 'optimal');
  assert.equal(cudaFit.label, 'GPU Accelerated');
  assert.match(cudaFit.reason, /Neural sidecar \(omnivoice\) is running on NVIDIA GeForce GTX 1650/);
  assert.match(cudaFit.reason, /PyTorch 2\.6\.0\+cu124/);

  const noRuntimeFit = assessEngineSystemFit('qwen3-tts', cudaHost);
  assert.match(noRuntimeFit.label, /Runtime Pending/);

  const noTorchRuntime = {
    ...baseRuntime,
    python_packages: { torch: false, cuda_torch: false },
    neural_sidecar: { running: false },
  };
  const noTorchFit = assessEngineSystemFit('qwen3-tts', cudaHost, noTorchRuntime);
  assert.equal(noTorchFit.tier, 'cpu_slow');
  assert.match(noTorchFit.label, /CUDA Runtime Not Installed/);
});

test('assessEngineSystemFit reports truthful GPU fallback and restart-only CPU wording', () => {
  const cudaHost = {
    total_memory_mb: 32768,
    cpu_logical_threads: 16,
    simd: { avx2: true, neon: false },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 3060',
        vram_mb: 6144,
        has_cuda: true,
        has_mps: false,
      },
    ],
  };
  const runtimeBase = {
    python_available: true,
    sidecar_script_available: true,
    python_packages: { torch: true, cuda_torch: true },
  };

  const fallbackFit = assessEngineSystemFit('qwen3-tts', cudaHost, {
    ...runtimeBase,
    neural_sidecar: {
      running: true,
      ready: true,
      backend: 'omnivoice',
      device: 'cpu',
      device_name: 'CPU fallback (16 threads)',
      torch_version: '2.6.0+cu124',
      cuda_available: true,
      device_fallback: true,
      device_fallback_reason:
        "OmniVoice on cuda failed (No module named 'triton'); using CPU fallback",
      cloning_capable: true,
    },
  });
  assert.equal(fallbackFit.tier, 'cpu_slow');
  assert.match(fallbackFit.label, /CPU Fallback/i);
  assert.match(fallbackFit.reason, /fell back to CPU/);
  assert.match(fallbackFit.reason, /triton/);
  assert.match(fallbackFit.reason, /Restart the engine/);
  assert.doesNotMatch(fallbackFit.reason, /Re-run Runtime Setup/);

  const restartFit = assessEngineSystemFit('qwen3-tts', cudaHost, {
    ...runtimeBase,
    neural_sidecar: {
      running: true,
      ready: true,
      backend: 'omnivoice',
      device: 'cpu',
      device_name: '16 CPU threads',
      torch_version: '2.6.0+cu124',
      cuda_available: true,
      device_fallback: false,
      cloning_capable: true,
    },
  });
  assert.equal(restartFit.tier, 'cpu_slow');
  assert.match(restartFit.label, /Restart Needed/);
  assert.match(restartFit.reason, /Restart the engine to use the GPU/);
  assert.doesNotMatch(restartFit.reason, /Re-run Runtime Setup/);
});

test('update UI does not falsely claim unconditional code signing', () => {
  const updateCenter = fs.readFileSync(
    path.resolve('src/components/common/UpdateCenter.tsx'),
    'utf8'
  );
  const hwInspector = fs.readFileSync(
    path.resolve('src/components/telemetry/HardwareInspector.tsx'),
    'utf8'
  );
  assert.doesNotMatch(updateCenter, /Automatic signed updates/i);
  assert.doesNotMatch(updateCenter, /Signed &amp; Verified/i);
  assert.doesNotMatch(hwInspector, /Automatic signed updates/i);
  assert.match(updateCenter, /SHA-256/i);
});

test('AudioVisualizer never closes element-bound AudioContext on unmount', () => {
  const visualizer = fs.readFileSync(
    path.resolve('src/components/common/AudioVisualizer.tsx'),
    'utf8'
  );
  assert.doesNotMatch(visualizer, /\.ctx\.close\(/);
  assert.doesNotMatch(visualizer, /sourceMap\.delete\(/);
  assert.match(visualizer, /createMediaElementSource\(audioElement\)/);
});

test('insertTagAtSelection inserts at cursor, wraps whisper selection, and preserves punctuation', () => {
  // Mid-sentence insertion
  const mid = insertTagAtSelection('Hello world. Goodbye.', '[laugh]', { start: 12, end: 12 });
  assert.equal(mid.text, 'Hello world. [laugh] Goodbye.');
  assert.equal(mid.cursor, 'Hello world. [laugh] '.length);

  // Selection replacement adds leading and trailing space cleanly
  const between = insertTagAtSelection('Hello world', '[sigh]', { start: 5, end: 6 });
  assert.equal(between.text, 'Hello [sigh] world');

  // Before punctuation omits extra trailing space
  const beforePunct = insertTagAtSelection('Wait, listen.', '[breath]', { start: 4, end: 4 });
  assert.equal(beforePunct.text, 'Wait [breath], listen.');

  // Wrapping selected text with [whisper]
  const wrapped = insertTagAtSelection('Normal secret message end', '[whisper]', { start: 7, end: 21 });
  assert.equal(wrapped.text, 'Normal [whisper]secret message[/whisper] end');
  assert.equal(wrapped.cursor, 'Normal [whisper]secret message[/whisper] '.length);

  // No selection falls back cleanly to end of text
  const fallback = insertTagAtSelection('First line', '[pause:350ms]', null);
  assert.equal(fallback.text, 'First line [pause:350ms]');
});

test('paralinguistic cue query helpers complete tags at the caret', () => {
  assert.deepEqual(findOpenCueTagQuery('Hello [w', 9), { tokenStart: 6, query: '[w' });
  assert.equal(findOpenCueTagQuery('Hello [laugh] world', 20), null);
  assert.equal(findOpenCueTagQuery('Hello [la world', 15)?.query, '[la world');

  assert.equal(filterCueTagSuggestions('[', TIMELINE_TAG_SUGGESTIONS).length, 12);
  assert.deepEqual(filterCueTagSuggestions('[w', TIMELINE_TAG_SUGGESTIONS), [
    '[whisper]',
    '[/whisper]',
  ]);
  assert.deepEqual(filterCueTagSuggestions('[/w', TIMELINE_TAG_SUGGESTIONS), ['[/whisper]']);
  assert.deepEqual(filterCueTagSuggestions('[zz', TIMELINE_TAG_SUGGESTIONS), []);
  assert.deepEqual(filterCueTagSuggestions(null, TIMELINE_TAG_SUGGESTIONS), []);

  const completed = applyCueSuggestionAtCaret('Hello [la world.', '[laugh]', 9);
  assert.equal(completed.text, 'Hello [laugh] world.');
  assert.equal(completed.cursor, 'Hello [laugh] '.length);

  const glued = applyCueSuggestionAtCaret('Hello[la', '[laugh]', 8);
  assert.equal(glued.text, 'Hello [laugh] ');
  assert.equal(glued.cursor, glued.text.length);

  const beforePunctuation = applyCueSuggestionAtCaret('Wait [si.', '[sigh]', 8);
  assert.equal(beforePunctuation.text, 'Wait [sigh].');
  assert.equal(beforePunctuation.cursor, 'Wait [sigh]'.length);
});

test('cue tag recognition, highlighting, and slug helpers stay consistent', () => {
  assert.equal(isRecognizedParalinguisticTagToken('[laugh]'), true);
  assert.equal(isRecognizedParalinguisticTagToken('[clear  throat]'), true);
  assert.equal(isRecognizedParalinguisticTagToken('[pause:1.2s]'), true);
  assert.equal(isRecognizedParalinguisticTagToken('[pause:bad]'), false);
  assert.equal(isRecognizedParalinguisticTagToken('[laughing]'), false);
  assert.equal(isRecognizedParalinguisticTagToken('laugh'), false);

  assert.deepEqual(splitCueTaggedText('Hi [laugh] there [unknown]'), [
    { text: 'Hi ', cue: false },
    { text: '[laugh]', cue: true },
    { text: ' there ', cue: false },
    { text: '[unknown]', cue: false },
  ]);
  assert.equal(cueTagSlug('[clear throat]'), 'clear-throat');
  assert.equal(cueTagSlug('[/whisper]'), 'whisper-close');
  assert.equal(cueTagSlug('[pause:350ms]'), 'pause-350ms');
  assert.equal(getParalinguisticTagMeta('[laugh]').label, 'Laugh');
  assert.equal(getParalinguisticTagMeta('[custom]').description, 'Custom cue tag');
});

test('tokenizeTeleprompterPrompt keeps multi-word cue tags atomic', () => {
  const tokens = tokenizeTeleprompterPrompt('Hello [clear throat] world [pause:350ms] [laughter]');
  assert.deepEqual(tokens, ['Hello', '[clear throat]', 'world', '[pause:350ms]', '[laughter]']);
  assert.equal(isParalinguisticTagToken('[clear throat]'), true);
  assert.equal(isParalinguisticTagToken('[laughter]'), true);
  assert.equal(isParalinguisticTagToken('world'), false);

  const attached = tokenizeTeleprompterPrompt(
    'Hello from VoxForge. [whisper]Testing inline whisper delivery.[/whisper]. [sigh].'
  );
  assert.deepEqual(attached, [
    'Hello',
    'from',
    'VoxForge.',
    '[whisper]',
    'Testing',
    'inline',
    'whisper',
    'delivery.',
    '[/whisper]',
    '[sigh]',
  ]);
});

test('catalog progress helpers label active phases honestly and never invent stalls', () => {
  const mb = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

  assert.equal(isActiveInstallPhase('queued'), true);
  assert.equal(isActiveInstallPhase('assembling'), true);
  assert.equal(isActiveInstallPhase('completed'), false);
  assert.equal(isInstallWorking({ phase: 'verifying' }), true);
  assert.equal(isInstallWorking(null), false);

  assert.equal(installPhaseLabel({ phase: 'queued', bytes_downloaded: 0, bytes_per_sec: 0, message: '' }), 'Queued');
  assert.equal(installPhaseLabel({ phase: 'assembling', bytes_downloaded: 0, bytes_per_sec: 0, message: '' }), 'Assembling ranges');
  assert.equal(installPhaseLabel({ phase: 'verifying', bytes_downloaded: 0, bytes_per_sec: 0, message: '' }), 'Verifying checksum');

  assert.equal(
    installHeadline({ phase: 'downloading', bytes_downloaded: 1_500_000, total_bytes: 3_000_000, bytes_per_sec: 0, message: '' }, mb),
    'Downloading 1.5 MB / 3.0 MB'
  );
  assert.equal(
    installFooterStatus({ phase: 'queued', bytes_downloaded: 0, bytes_per_sec: 0, message: '' }, mb),
    'Waiting in queue'
  );
  assert.equal(
    installFooterStatus({ phase: 'downloading', bytes_downloaded: 100, bytes_per_sec: 0, message: '' }, mb),
    'receiving…'
  );
  assert.equal(
    installFooterStatus({ phase: 'downloading', bytes_downloaded: 100, bytes_per_sec: 0, stalled: true, message: '' }, mb),
    'stalled'
  );
  assert.equal(
    installFooterStatus({ phase: 'downloading', bytes_downloaded: 1_000_000, bytes_per_sec: 1_000_000, stalled: false, message: '' }, mb),
    '1.0 MB/s'
  );
});

test('parsePipelineClipboardJson accepts workflow, node array, and single node with explicit errors', () => {
  const timeout = { nodes: [{ node_type: 'tts' }], edges: [{ source: 'a', target: 'b' }] };
  assert.equal(parsePipelineClipboardJson(JSON.stringify(timeout)).kind, 'workflow');
  assert.equal(parsePipelineClipboardJson(JSON.stringify(timeout)).nodes.length, 1);

  const arr = parsePipelineClipboardJson(JSON.stringify([{ node_type: 'tts' }, { node_type: 'fx' }]));
  assert.equal(arr.kind, 'nodes');
  assert.equal(arr.nodes.length, 2);

  const single = parsePipelineClipboardJson(JSON.stringify({ node_type: 'tts', id: 'n1' }));
  assert.equal(single.kind, 'node');
  assert.equal(single.nodes[0].id, 'n1');

  assert.throws(() => parsePipelineClipboardJson('not json'), /Invalid JSON/);
  assert.throws(() => parsePipelineClipboardJson('{}'), /Unsupported JSON/);
  assert.throws(() => parsePipelineClipboardJson('[]'), /empty/);
  assert.throws(() => parsePipelineClipboardJson(JSON.stringify([{ id: 'no-type' }])), /node_type/);
  assert.throws(
    () => parsePipelineClipboardJson(JSON.stringify({ nodes: Array.from({ length: 501 }, () => ({ node_type: 'tts' })) })),
    /maximum allowed 500/
  );
});
