import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  compactEngineCode,
  formatDeviceLabel,
  formatTimecode,
  isCustomVoice,
  isServerBackedClone,
} from '../src/utils/voiceHelpers.ts';
import {
  assessEngineSystemFit,
  getFitBadgeClasses,
} from '../src/services/engineMetadata.ts';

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
