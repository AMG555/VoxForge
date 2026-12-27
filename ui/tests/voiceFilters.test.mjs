import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALL_VOICE_LANGUAGES,
  ALL_VOICE_MODELS,
  deriveInstalledVoiceModels,
  deriveVoiceLanguageOptions,
  formatLanguageDisplayName,
  isKokoroModelInstalled,
  isPiperVoiceInstalled,
  isStudioModelInstalled,
  matchesVoiceLanguage,
  matchesVoiceModelFilter,
  piperInstalledFileCandidates,
  resolvePiperCatalogModelId,
} from '../src/utils/voiceFilters.ts';

const voice = (overrides = {}) => ({
  id: 'voice-1',
  name: 'Test Voice',
  engine_id: 'edge-tts',
  language: 'en-US',
  gender: 'neutral',
  sample_rate_hz: 24000,
  tags: [],
  ...overrides,
});

const runtime = (overrides = {}) => ({
  python_available: false,
  sidecar_script_available: false,
  neural_sidecar: { running: false, ready: false },
  kokoro_sidecar: { running: false, ready: false },
  piper_cli_available: false,
  ffmpeg_available: false,
  python_packages: {
    torch: false,
    whisper: false,
    omnivoice: false,
    kokoro: false,
    piper: false,
    edge_tts: false,
  },
  installed_model_files: [],
  ...overrides,
});

const VOICES = [
  voice({ id: 'en-US-AriaNeural', name: 'Aria', engine_id: 'edge-tts', language: 'en-US' }),
  voice({ id: 'ml-IN-SobhanaNeural', name: 'Sobhana', engine_id: 'edge-tts', language: 'ml-IN' }),
  voice({ id: 'alloy', name: 'Alloy', engine_id: 'openai-router', language: 'en-US' }),
  voice({ id: 'en_US-lessac-medium', name: 'Lessac (US Medium Neural)', engine_id: 'piper-tts', language: 'en-US' }),
  voice({ id: 'en_US-amy-medium', name: 'Amy (US Medium Neural)', engine_id: 'piper-tts', language: 'en-US' }),
  voice({ id: 'af_heart', name: 'Heart (Warm & Natural)', engine_id: 'kokoro', language: 'en-US' }),
  voice({ id: 'am_adam', name: 'Adam (Deep & Authoritative)', engine_id: 'kokoro', language: 'en-US' }),
  voice({ id: 'qwen3-male-narrator', name: 'VoxForge Studio Narrator', engine_id: 'qwen3-tts', language: 'en-US' }),
  voice({ id: 'qwen3-cloned-1', name: 'My Clone', engine_id: 'qwen3-tts', language: 'ml-IN', tags: ['cloned'] }),
  voice({ id: 'sine', name: 'Mock Sine', engine_id: 'mock-tts', language: 'en-US' }),
];

test('Piper model ids and installed filenames cover the catalog alias and voice ids', () => {
  assert.equal(resolvePiperCatalogModelId('en_US-lessac-medium'), 'piper-en-lessac-medium');
  assert.equal(resolvePiperCatalogModelId('en_US-amy-medium'), 'en_US-amy-medium');

  const candidates = piperInstalledFileCandidates('en_US-lessac-medium');
  assert.deepEqual(candidates, [
    'en_US-lessac-medium.onnx',
    'piper-en-lessac-medium.onnx',
    'piper-en_US-lessac-medium.onnx',
  ]);
  assert.deepEqual(piperInstalledFileCandidates(''), []);

  assert.equal(
    isPiperVoiceInstalled('en_US-lessac-medium', runtime({ installed_model_files: ['piper-en-lessac-medium.onnx'] })),
    true
  );
  assert.equal(
    isPiperVoiceInstalled('en_US-lessac-medium', runtime({ installed_model_files: ['en_US-amy-medium.onnx'] })),
    false
  );
  assert.equal(isPiperVoiceInstalled('en_US-lessac-medium', runtime()), false);
  assert.equal(isPiperVoiceInstalled('en_US-lessac-medium', null), false);
});

test('installed model options include only locally installed voice models', () => {
  const piperOnly = runtime({ installed_model_files: ['en_US-lessac-medium.onnx'] });
  const options = deriveInstalledVoiceModels(VOICES, piperOnly);
  assert.deepEqual(
    options.map((option) => ({
      value: option.value,
      engineId: option.engineId,
      label: option.label,
      count: option.count,
    })),
    [
      {
        value: 'piper:piper-en-lessac-medium',
        engineId: 'piper-tts',
        label: 'Piper · Lessac',
        count: 1,
      },
    ]
  );
  // Cloud Edge and external router voices must never appear as installed models.
  assert.ok(!options.some((option) => option.engineId === 'edge-tts'));
  assert.ok(!options.some((option) => option.engineId === 'openai-router'));
  // Uninstalled Piper weights stay out of the options.
  assert.ok(!options.some((option) => option.value.includes('en_US-amy-medium')));
});

test('Kokoro and Studio options follow package and sidecar readiness', () => {
  const packagesOnly = runtime({
    python_packages: { torch: true, whisper: false, omnivoice: true, kokoro: true, piper: false, edge_tts: false },
  });
  const options = deriveInstalledVoiceModels(VOICES, packagesOnly);
  assert.deepEqual(
    options.map((option) => [option.value, option.count]),
    [
      ['kokoro', 2],
      ['qwen3-tts', 2],
    ]
  );
  assert.equal(isKokoroModelInstalled(packagesOnly), true);
  assert.equal(isStudioModelInstalled(packagesOnly), true);

  const runningOnly = runtime({
    neural_sidecar: { running: true, ready: true },
    kokoro_sidecar: { running: true, ready: true },
  });
  assert.equal(isKokoroModelInstalled(runningOnly), true);
  assert.equal(isStudioModelInstalled(runningOnly), true);

  const absent = runtime();
  assert.equal(isKokoroModelInstalled(absent), false);
  assert.equal(isStudioModelInstalled(absent), false);
  assert.deepEqual(deriveInstalledVoiceModels(VOICES, absent), []);
  assert.equal(isKokoroModelInstalled(null), false);
  assert.equal(isStudioModelInstalled(null), false);
});

test('model filter matcher selects only the chosen installed model voices', () => {
  const piperVoice = VOICES[3];
  const otherPiper = VOICES[4];
  const kokoroVoice = VOICES[5];
  const studioVoice = VOICES[7];
  const edgeVoice = VOICES[0];

  assert.equal(matchesVoiceModelFilter(edgeVoice, ALL_VOICE_MODELS), true);
  assert.equal(matchesVoiceModelFilter(edgeVoice, 'kokoro'), false);
  assert.equal(matchesVoiceModelFilter(kokoroVoice, 'kokoro'), true);
  assert.equal(matchesVoiceModelFilter(studioVoice, 'qwen3-tts'), true);
  assert.equal(matchesVoiceModelFilter(kokoroVoice, 'qwen3-tts'), false);
  assert.equal(matchesVoiceModelFilter(piperVoice, 'piper:piper-en-lessac-medium'), true);
  assert.equal(matchesVoiceModelFilter(otherPiper, 'piper:piper-en-lessac-medium'), false);
  assert.equal(matchesVoiceModelFilter(edgeVoice, 'piper:piper-en-lessac-medium'), false);
});

test('language options count non-mock voices and matcher is case-insensitive', () => {
  const options = deriveVoiceLanguageOptions(VOICES);
  assert.deepEqual(
    options.map((option) => [option.code, option.count]),
    [
      ['en-US', 7],
      ['ml-IN', 2],
    ]
  );
  assert.ok(options.every((option) => option.displayName.length > 0));

  assert.equal(matchesVoiceLanguage(VOICES[1], 'ml-in'), true);
  assert.equal(matchesVoiceLanguage(VOICES[1], 'en-US'), false);
  assert.equal(matchesVoiceLanguage(VOICES[1], ALL_VOICE_LANGUAGES), true);
  assert.equal(matchesVoiceLanguage(VOICES[1], ''), true);
});

test('language display name resolves friendly names and falls back safely', () => {
  assert.equal(formatLanguageDisplayName('AUTO'), 'Auto-detect');
  assert.equal(formatLanguageDisplayName(''), '');
  assert.match(formatLanguageDisplayName('en-US'), /English/i);
  // Unknown / malformed codes must never throw.
  assert.equal(typeof formatLanguageDisplayName('zz-ZZ'), 'string');
  assert.equal(typeof formatLanguageDisplayName('not a locale !!'), 'string');
});
