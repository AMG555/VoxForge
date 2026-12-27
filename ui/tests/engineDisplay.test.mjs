import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getEngineBackendDisplayName,
  getEngineDisplayName,
} from '../src/services/engineMetadata.ts';
import { getVoiceFallbackDisplayName } from '../src/utils/voiceHelpers.ts';

test('getEngineDisplayName hides legacy internal engine IDs', () => {
  assert.equal(getEngineDisplayName('qwen3-tts'), 'VoxForge Studio Engine');
  assert.equal(getEngineDisplayName('qwen3-tts-legacy'), 'VoxForge Studio Engine');
  assert.equal(getEngineDisplayName('qwen3_tts'), 'VoxForge Studio Engine');
  assert.equal(getEngineDisplayName('edge-tts'), 'Edge Cloud Relay');
  assert.equal(getEngineDisplayName('piper-tts'), 'Piper Local');
  assert.equal(getEngineDisplayName('kokoro'), 'Kokoro-82M');
  assert.equal(getEngineDisplayName('openai-router'), 'API Router');
  assert.equal(getEngineDisplayName('mock-tts'), 'Test Tone');
  assert.equal(getEngineDisplayName(''), 'Unknown engine');
});

test('getEngineBackendDisplayName formats sidecar backend identifiers', () => {
  assert.equal(getEngineBackendDisplayName('local-dsp'), 'Tone Match (local DSP)');
  assert.equal(getEngineBackendDisplayName('omnivoice'), 'OmniVoice');
  assert.equal(getEngineBackendDisplayName('indicf5'), 'IndicF5');
  assert.equal(getEngineBackendDisplayName('f5tts'), 'F5-TTS');
  assert.equal(getEngineBackendDisplayName('voxcpm'), 'VoxCPM2');
  assert.equal(getEngineBackendDisplayName('qwen3_tts'), 'Qwen3-TTS');
  assert.equal(getEngineBackendDisplayName(''), 'Neural sidecar');
});

test('getVoiceFallbackDisplayName never exposes legacy qwen3 profile IDs', () => {
  assert.equal(getVoiceFallbackDisplayName('qwen3-cloned-123'), 'Cloned voice');
  assert.equal(getVoiceFallbackDisplayName('qwen3-blended-abc'), 'Blended voice');
  assert.equal(getVoiceFallbackDisplayName('qwen3-custom'), 'Studio voice');
  assert.equal(getVoiceFallbackDisplayName('en-US-AriaNeural'), 'en-US-AriaNeural');
  assert.equal(getVoiceFallbackDisplayName(''), 'Unknown voice');
});
