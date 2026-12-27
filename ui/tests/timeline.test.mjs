import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  autoArrangeDialogue,
  computeNextClipStart,
  cycleTimelineColor,
  deserializeTimelineProject,
  findOverlappingClipIds,
  parseDialogueScript,
  pickReadyDefaultVoice,
  pickTimelineColor,
  serializeTimelineProject,
  TIMELINE_CHARACTER_COLORS,
} from '../src/services/timelineStorage.ts';

test('pickTimelineColor provides 10 distinct colors and cycles cleanly', () => {
  const colors = Array.from({ length: 10 }, (_, i) => pickTimelineColor(i));
  assert.equal(new Set(colors).size, 10);
  assert.equal(cycleTimelineColor(colors[0]), colors[1]);
  assert.equal(cycleTimelineColor(colors[9]), TIMELINE_CHARACTER_COLORS[0]);
});

test('computeNextClipStart auto-sequences across all characters without overlap', () => {
  const tracks = [
    {
      id: 't1',
      name: 'Host',
      voiceId: 'v1',
      color: '#F5A524',
      volume: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      clips: [{ id: 'c1', startSec: 0.5, durationSec: 4.5, text: 'Hi', voiceId: 'v1', isSynthesized: false }],
    },
    {
      id: 't2',
      name: 'Guest',
      voiceId: 'v2',
      color: '#38BDF8',
      volume: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      clips: [{ id: 'c2', startSec: 5.2, durationSec: 4.0, text: 'Hey', voiceId: 'v2', isSynthesized: false }],
    },
  ];
  assert.equal(computeNextClipStart(tracks, 't1', 0, true, 0.35), 9.6);
  assert.equal(computeNextClipStart(tracks, 't1', 0, false, 0.35), 5.0);
});

test('autoArrangeDialogue sequences overlapping clips with gap and preserves IDs', () => {
  const tracks = [
    {
      id: 't1',
      name: 'A',
      voiceId: 'v1',
      color: '#F5A524',
      volume: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      clips: [
        { id: 'c1', startSec: 0, durationSec: 2.0, text: 'One', voiceId: 'v1', isSynthesized: true },
        { id: 'c3', startSec: 1.0, durationSec: 3.0, text: 'Two', voiceId: 'v1', isSynthesized: false },
      ],
    },
    {
      id: 't2',
      name: 'B',
      voiceId: 'v2',
      color: '#38BDF8',
      volume: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      clips: [
        { id: 'c2', startSec: 0.5, durationSec: 2.0, text: 'Mid', voiceId: 'v2', isSynthesized: true },
      ],
    },
  ];
  assert.equal(findOverlappingClipIds(tracks[0]).size, 2);

  const arranged = autoArrangeDialogue(tracks, 0.5, 0.2);
  assert.equal(arranged[0].clips.find((c) => c.id === 'c1')?.startSec, 0.2);
  assert.equal(arranged[1].clips.find((c) => c.id === 'c2')?.startSec, 2.7);
  assert.equal(arranged[0].clips.find((c) => c.id === 'c3')?.startSec, 5.2);
  assert.equal(findOverlappingClipIds(arranged[0]).size, 0);
  assert.equal(arranged[0].clips[0].isSynthesized, true);
});

test('parseDialogueScript handles multiple speakers, tags, continuations, and URLs', () => {
  const parsed = parseDialogueScript(
    'Host: Hello [laugh] everyone!\nMore context here.\nGuest: Check https://voxforge.run.place\nAlice: [sigh] Bye!'
  );
  assert.deepEqual(parsed, [
    { speaker: 'Host', text: 'Hello [laugh] everyone! More context here.' },
    { speaker: 'Guest', text: 'Check https://voxforge.run.place' },
    { speaker: 'Alice', text: '[sigh] Bye!' },
  ]);
});

test('serializeTimelineProject and deserializeTimelineProject round-trip safely', () => {
  const snap = {
    version: 1,
    projectName: 'Episode 1',
    zoomPxPerSec: 55,
    autoSequence: true,
    gapSec: 0.4,
    activeTrackId: 't2',
    tracks: [
      {
        id: 't1',
        name: 'Host',
        voiceId: 'v1',
        color: '#F5A524',
        volume: 0.9,
        pan: -0.1,
        isMuted: false,
        isSoloed: false,
        clips: [
          { id: 'c1', startSec: 0.2, durationSec: 3.1, text: 'Welcome', voiceId: 'v1', speed: 1.1, isSynthesized: true, audioRev: 2, backend: 'omnivoice' },
        ],
      },
      {
        id: 't2',
        name: 'Guest',
        voiceId: 'v2',
        color: '#38BDF8',
        volume: 0.8,
        pan: 0.15,
        isMuted: false,
        isSoloed: true,
        clips: [],
      },
    ],
  };
  const back = deserializeTimelineProject(serializeTimelineProject(snap));
  assert.deepEqual(back, snap);
  assert.equal(deserializeTimelineProject('{bad json'), null);
});

test('MultiTrackTimeline avoids detached master new Audio() and uses Redux persistence', () => {
  const src = fs.readFileSync(
    path.resolve('src/components/timeline/MultiTrackTimeline.tsx'),
    'utf8'
  );
  assert.match(src, /useAppSelector/);
  assert.match(src, /useAppDispatch/);
  assert.match(src, /saveClipAudioBlob/);
  assert.match(src, /loadAllClipAudioBlobs/);
  // Only single-clip audition creates new Audio(clipUrl); master uses unified <audio ref={attachMasterAudio}>
  const matches = src.match(/new Audio\(/g) ?? [];
  assert.equal(matches.length, 1);
});

test('pickReadyDefaultVoice skips openai-router and mock-tts', () => {
  const voices = [
    { id: 'fable', name: 'Fable', engine_id: 'openai-router', language: 'en-US' },
    { id: 'onyx', name: 'Onyx', engine_id: 'openai-router', language: 'en-US' },
    { id: 'mock-1', name: 'Mock', engine_id: 'mock-tts', language: 'en-US' },
    { id: 'en_US-lessac-medium', name: 'Lessac', engine_id: 'piper-tts', language: 'en-US' },
    { id: 'en-US-AriaNeural', name: 'Aria', engine_id: 'edge-tts', language: 'en-US' },
  ];
  assert.equal(pickReadyDefaultVoice(voices, 'fable', 0), 'en_US-lessac-medium');
  assert.equal(pickReadyDefaultVoice(voices, '', 1), 'en-US-AriaNeural');
});

test('pickReadyDefaultVoice honors an explicit engine order for new timeline characters', () => {
  const voices = [
    { id: 'danny', name: 'Danny', engine_id: 'piper-tts', language: 'en-US' },
    { id: 'jenny', name: 'Jenny', engine_id: 'edge-tts', language: 'en-US' },
    { id: 'sonia', name: 'Sonia', engine_id: 'edge-tts', language: 'en-GB' },
  ];
  assert.equal(pickReadyDefaultVoice(voices, '', 0, ['edge-tts', 'piper-tts']), 'jenny');
  assert.equal(pickReadyDefaultVoice(voices, '', 1, ['edge-tts', 'piper-tts']), 'sonia');
});
