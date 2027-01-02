import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELIVERY_STYLE_PRESETS,
  cleanInstructValue,
  suggestDeliveryPreset,
  suggestExpressionCues,
} from '../src/utils/expressionPresets.ts';
import {
  clipAudioFingerprint,
  computeTimelineRenderFingerprint,
  deserializeTimelineProject,
  serializeTimelineProject,
} from '../src/services/timelineStorage.ts';

test('DELIVERY_STYLE_PRESETS starts with empty default value', () => {
  assert.equal(DELIVERY_STYLE_PRESETS[0].value, '');
  assert.equal(cleanInstructValue(''), undefined);
  assert.equal(cleanInstructValue('   '), undefined);
  assert.equal(cleanInstructValue(' whisper '), 'whisper');
});

test('suggestExpressionCues wraps secret/whisper dialogue, pauses, and vocal cues idempotently', () => {
  const raw = 'She leaned in and whispered, "Meet me behind the pier..." Then he sighed.';
  const first = suggestExpressionCues(raw);
  assert.equal(
    first.suggestedText,
    'She leaned in and whispered, "[whisper]Meet me behind the pier... [pause:450ms][/whisper]" Then he sighed [sigh].'
  );
  assert.equal(first.suggestedPreset, 'whisper');
  assert.equal(first.changes.length, 3);

  const second = suggestExpressionCues(first.suggestedText);
  assert.equal(second.suggestedText, first.suggestedText);
  assert.equal(second.changes.length, 0);
});

test('suggestExpressionCues leaves plain neutral text untouched', () => {
  const plain = 'The harbor ferry departed on schedule at six in the morning.';
  const res = suggestExpressionCues(plain);
  assert.equal(res.suggestedText, plain);
  assert.equal(res.changes.length, 0);
  assert.equal(res.suggestedPreset, '');
});

test('suggestDeliveryPreset identifies dominant mood keywords', () => {
  assert.equal(suggestDeliveryPreset('She told him a secret quietly.'), 'whisper');
  assert.equal(suggestDeliveryPreset('He shouted in rage at the storm.'), 'tense');
  assert.equal(suggestDeliveryPreset('She wept in grief by the window.'), 'calm');
  assert.equal(suggestDeliveryPreset('They laughed cheerfully together.'), 'cheerful');
  assert.equal(suggestDeliveryPreset('Move quickly, danger ahead!'), 'urgent');
  assert.equal(suggestDeliveryPreset('The table is made of oak.'), '');
});

test('clipAudioFingerprint stays identical when instruct is empty or omitted', () => {
  const base = clipAudioFingerprint({ text: 'Hello world', voiceId: 'en-US-AriaNeural', speed: 1 });
  const empty = clipAudioFingerprint({
    text: 'Hello world',
    voiceId: 'en-US-AriaNeural',
    speed: 1,
    instruct: '',
  });
  const ws = clipAudioFingerprint({
    text: 'Hello world',
    voiceId: 'en-US-AriaNeural',
    speed: 1,
    instruct: '   ',
  });
  const whisper = clipAudioFingerprint({
    text: 'Hello world',
    voiceId: 'en-US-AriaNeural',
    speed: 1,
    instruct: 'whisper',
  });
  assert.equal(empty, base);
  assert.equal(ws, base);
  assert.notEqual(whisper, base);
});

test('timeline serialize/deserialize round-trips instruct and omits empty values', () => {
  const snapshot = {
    version: 1,
    projectName: 'Secret Scene',
    zoomPxPerSec: 45,
    autoSequence: true,
    gapSec: 0.35,
    activeTrackId: 't1',
    tracks: [
      {
        id: 't1',
        name: 'Narrator',
        voiceId: 'en-US-AriaNeural',
        color: '#F5A524',
        volume: 1,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        clips: [
          {
            id: 'c1',
            startSec: 0,
            durationSec: 2,
            text: 'Listen closely.',
            voiceId: 'en-US-AriaNeural',
            speed: 1,
            instruct: 'whisper',
            isSynthesized: false,
          },
          {
            id: 'c2',
            startSec: 2.5,
            durationSec: 2,
            text: 'Normal line.',
            voiceId: 'en-US-AriaNeural',
            speed: 1,
            instruct: '',
            isSynthesized: false,
          },
        ],
      },
    ],
  };
  const json = serializeTimelineProject(snapshot);
  assert.equal(json.includes('"instruct": "whisper"'), true);
  assert.equal(json.includes('"instruct": ""'), false);
  const restored = deserializeTimelineProject(json);
  assert.equal(restored.tracks[0].clips[0].instruct, 'whisper');
  assert.equal(restored.tracks[0].clips[1].instruct, undefined);

  const fpBase = computeTimelineRenderFingerprint([
    { ...snapshot.tracks[0], clips: [{ ...snapshot.tracks[0].clips[1], instruct: undefined }] },
  ]);
  const fpEmpty = computeTimelineRenderFingerprint([
    { ...snapshot.tracks[0], clips: [{ ...snapshot.tracks[0].clips[1], instruct: '' }] },
  ]);
  const fpWhisper = computeTimelineRenderFingerprint([
    { ...snapshot.tracks[0], clips: [{ ...snapshot.tracks[0].clips[1], instruct: 'whisper' }] },
  ]);
  assert.equal(fpEmpty, fpBase);
  assert.notEqual(fpWhisper, fpBase);
});
