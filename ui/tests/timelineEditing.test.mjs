import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  clipAudioFingerprint,
  clipHasAudioWindow,
  computeTimelineRenderFingerprint,
  deserializeTimelineProject,
  duplicateClipData,
  getClipAudioSourceId,
  getClipSourceDurationSec,
  getClipSourceOffsetSec,
  serializeTimelineProject,
  slicePeakEnvelope,
  splitClipAtTime,
  trimClipWindow,
} from '../src/services/timelineStorage.ts';
import timelineReducer, {
  duplicateClip,
  hydrateTimeline,
  markClipRendered,
  redo,
  splitClip,
  trimClip,
  undo,
  updateClip,
  updateTrack,
} from '../src/store/timelineSlice.ts';

function renderedClip(extra = {}) {
  return {
    id: 'clip-a',
    startSec: 2,
    durationSec: 4,
    text: 'Line clip-a',
    voiceId: 'v1',
    speed: 1,
    isSynthesized: true,
    audioRev: 2,
    backend: 'edge-tts',
    sourceDurationSec: 4,
    ...extra,
  };
}

function track(id, clips, extra = {}) {
  return {
    id,
    name: id,
    voiceId: 'v1',
    color: '#F5A524',
    volume: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    clips,
    ...extra,
  };
}

function snapshot(tracks, extra = {}) {
  return {
    version: 1,
    projectName: 'Edit Test',
    zoomPxPerSec: 45,
    autoSequence: true,
    gapSec: 0.35,
    activeTrackId: tracks[0]?.id ?? '',
    tracks,
    ...extra,
  };
}

test('splitClipAtTime shares cached source audio and preserves audio identity', () => {
  const base = renderedClip();
  const split = splitClipAtTime(base, 4, 'clip-b');
  assert.ok(split);
  assert.equal(split.left.id, 'clip-a');
  assert.equal(split.left.startSec, 2);
  assert.equal(split.left.durationSec, 2);
  assert.equal(split.right.id, 'clip-b');
  assert.equal(split.right.startSec, 4);
  assert.equal(split.right.durationSec, 2);
  assert.equal(getClipAudioSourceId(split.left), 'clip-a');
  assert.equal(getClipAudioSourceId(split.right), 'clip-a');
  assert.equal(getClipSourceOffsetSec(split.left), 0);
  assert.equal(getClipSourceOffsetSec(split.right), 2);
  assert.equal(getClipSourceDurationSec(split.right), 4);
  assert.equal(clipHasAudioWindow(split.left), true);
  assert.equal(clipHasAudioWindow(split.right), true);
  assert.equal(clipAudioFingerprint(split.left), clipAudioFingerprint(base));
  assert.equal(clipAudioFingerprint(split.right), clipAudioFingerprint(base));
  assert.equal(split.left.isSynthesized, true);
  assert.equal(split.right.isSynthesized, true);
  assert.equal(split.left.audioRev, 2);
  assert.equal(split.right.audioRev, 2);

  assert.equal(splitClipAtTime(base, 2.05, 'clip-x'), null);
  assert.equal(splitClipAtTime(base, 5.9, 'clip-x'), null);
  assert.equal(splitClipAtTime(base, 4, 'clip-a'), null);
});

test('splitClipAtTime composes over an already trimmed window', () => {
  const base = renderedClip({ sourceOffsetSec: 1, durationSec: 2.5 });
  // Timeline span is [2, 4.5), source window is [1, 3.5).
  const split = splitClipAtTime(base, 3, 'clip-b');
  assert.ok(split);
  assert.equal(split.left.sourceOffsetSec, 1);
  assert.equal(split.left.durationSec, 1);
  assert.equal(split.right.sourceOffsetSec, 2);
  assert.equal(split.right.durationSec, 1.5);
  assert.equal(getClipSourceDurationSec(split.right), 4);
});

test('trimClipWindow adjusts non-destructive windows without changing audio fingerprint', () => {
  const base = renderedClip();
  const fingerprint = clipAudioFingerprint(base);

  const endTrim = trimClipWindow(base, 'end', -0.05);
  assert.ok(endTrim);
  assert.equal(endTrim.startSec, 2);
  assert.equal(endTrim.durationSec, 3.95);
  assert.equal(endTrim.sourceDurationSec, 4);
  assert.equal(clipHasAudioWindow(endTrim), true);
  assert.equal(clipAudioFingerprint(endTrim), fingerprint);
  assert.equal(endTrim.isSynthesized, true);
  assert.equal(endTrim.audioRev, 2);

  const startTrim = trimClipWindow(base, 'start', 0.5);
  assert.ok(startTrim);
  assert.equal(startTrim.startSec, 2.5);
  assert.equal(startTrim.durationSec, 3.5);
  assert.equal(startTrim.sourceOffsetSec, 0.5);
  assert.equal(startTrim.sourceDurationSec, 4);

  // Cannot extend before the cached source starts or shrink below minimum.
  assert.equal(trimClipWindow(base, 'start', -0.5), null);
  assert.equal(trimClipWindow(base, 'end', -10), null);
  assert.equal(trimClipWindow(base, 'end', 0), null);

  // Extending a trimmed clip restores hidden audio from the same cached blob.
  const extended = trimClipWindow(startTrim, 'start', -0.5);
  assert.ok(extended);
  assert.equal(extended.startSec, 2);
  assert.equal(extended.durationSec, 4);
  assert.equal(getClipSourceOffsetSec(extended), 0);
  assert.equal(clipHasAudioWindow(extended), false);

  // Extending a full-length clip is a no-op rather than a destructive edit.
  assert.equal(trimClipWindow(base, 'end', 10), null);
});

test('duplicateClipData shares cached audio and starts after the source clip', () => {
  const base = renderedClip({ sourceOffsetSec: 0.4, durationSec: 2.6 });
  const copy = duplicateClipData(base, 'clip-b');
  assert.equal(copy.id, 'clip-b');
  assert.equal(copy.startSec, 4.6);
  assert.equal(copy.durationSec, 2.6);
  assert.equal(copy.sourceAudioClipId, 'clip-a');
  assert.equal(getClipAudioSourceId(copy), 'clip-a');
  assert.equal(getClipSourceOffsetSec(copy), 0.4);
  assert.equal(copy.sourceDurationSec, 4);
  assert.equal(copy.isSynthesized, true);
  assert.equal(copy.audioRev, 2);
  assert.equal(clipAudioFingerprint(copy), clipAudioFingerprint(base));

  const placed = duplicateClipData(base, 'clip-c', 7.26);
  assert.equal(placed.startSec, 7.3);
});

test('master fingerprint changes for cut geometry while clip audio fingerprint stays stable', () => {
  const base = renderedClip();
  const original = [track('t1', [base])];
  const split = splitClipAtTime(base, 4, 'clip-b');
  assert.ok(split);
  const edited = [track('t1', [split.left, split.right])];
  assert.equal(
    clipAudioFingerprint(split.left),
    clipAudioFingerprint(base)
  );
  assert.equal(
    clipAudioFingerprint(split.right),
    clipAudioFingerprint(base)
  );
  assert.notEqual(
    computeTimelineRenderFingerprint(original),
    computeTimelineRenderFingerprint(edited)
  );

  const trimmed = trimClipWindow(base, 'end', -1);
  assert.ok(trimmed);
  assert.notEqual(
    computeTimelineRenderFingerprint(original),
    computeTimelineRenderFingerprint([track('t1', [trimmed])])
  );
});

test('slicePeakEnvelope returns a shorter envelope for trimmed windows', () => {
  const peaks = Array.from({ length: 40 }, (_, i) => i / 40);
  const full = slicePeakEnvelope(peaks, 0, 4, 4);
  assert.equal(full.length, 40);
  const half = slicePeakEnvelope(peaks, 2, 2, 4);
  assert.ok(half.length >= 8 && half.length < full.length);
  assert.equal(half[0], peaks[20]);
  assert.equal(half[half.length - 1], peaks[39]);
});

test('serialize/deserialize round-trips non-destructive edit metadata', () => {
  const base = renderedClip();
  const split = splitClipAtTime(base, 4, 'clip-b');
  assert.ok(split);
  const snap = snapshot([track('t1', [split.left, split.right])]);
  const raw = serializeTimelineProject(snap);
  assert.match(raw, /"sourceAudioClipId": "clip-a"/);
  assert.match(raw, /"sourceOffsetSec": 2/);
  assert.deepEqual(deserializeTimelineProject(raw), snap);
});

test('timeline slice split/trim/duplicate are undoable and keep rendered audio intact', () => {
  let state = timelineReducer(
    undefined,
    hydrateTimeline(snapshot([track('t1', [renderedClip()])], { autoSequence: false }))
  );

  state = timelineReducer(
    state,
    splitClip({ trackId: 't1', clipId: 'clip-a', atSec: 4, newClipId: 'clip-b' })
  );
  assert.deepEqual(state.tracks[0].clips.map((c) => c.id), ['clip-a', 'clip-b']);
  assert.equal(state.tracks[0].clips[1].sourceAudioClipId, 'clip-a');
  assert.equal(state.tracks[0].clips[1].sourceOffsetSec, 2);
  assert.equal(state.tracks[0].clips[1].isSynthesized, true);
  assert.equal(state.tracks[0].clips[1].audioRev, 2);
  assert.equal(state.selectedClipId, 'clip-a');
  assert.equal(state.historyPast.length, 1);

  // Confirming/incrementing rendered metadata must not flatten a cut window.
  state = timelineReducer(
    state,
    markClipRendered({ trackId: 't1', clipId: 'clip-b', durationSec: 4, backend: 'piper-tts' })
  );
  const right = state.tracks[0].clips[1];
  assert.equal(right.startSec, 4);
  assert.equal(right.durationSec, 2);
  assert.equal(right.sourceOffsetSec, 2);
  assert.equal(right.sourceDurationSec, 4);
  assert.equal(right.audioRev, 3);

  state = timelineReducer(state, undo());
  assert.deepEqual(state.tracks[0].clips.map((c) => c.id), ['clip-a']);
  assert.equal(state.tracks[0].clips[0].durationSec, 4);
  assert.equal(state.tracks[0].clips[0].sourceOffsetSec, undefined);
  state = timelineReducer(state, redo());
  assert.deepEqual(state.tracks[0].clips.map((c) => c.id), ['clip-a', 'clip-b']);

  // Trim is one undoable action and preserves cached audio flags.
  state = timelineReducer(
    state,
    trimClip({ trackId: 't1', clipId: 'clip-a', edge: 'end', deltaSec: -1 })
  );
  assert.equal(state.tracks[0].clips[0].durationSec, 1);
  assert.equal(state.tracks[0].clips[0].sourceDurationSec, 4);
  assert.equal(state.tracks[0].clips[0].isSynthesized, true);
  assert.equal(state.tracks[0].clips[0].audioRev, 2);
  state = timelineReducer(state, undo());
  assert.equal(state.tracks[0].clips[0].durationSec, 2);
  assert.equal(state.tracks[0].clips[0].sourceDurationSec, 4);

  // Duplicate inserts a cached-audio copy and can be undone.
  state = timelineReducer(
    state,
    duplicateClip({ trackId: 't1', clipId: 'clip-a', newClipId: 'clip-c' })
  );
  const copy = state.tracks[0].clips.find((c) => c.id === 'clip-c');
  assert.ok(copy);
  assert.equal(copy.sourceAudioClipId, 'clip-a');
  assert.equal(copy.durationSec, 2);
  assert.equal(copy.isSynthesized, true);
  assert.equal(copy.audioRev, 2);
  assert.equal(state.selectedClipId, 'clip-c');
  state = timelineReducer(state, undo());
  assert.equal(state.tracks[0].clips.some((c) => c.id === 'clip-c'), false);
});

test('text and voice edits invalidate split windows and require fresh synthesis', () => {
  let state = timelineReducer(
    undefined,
    hydrateTimeline(snapshot([track('t1', [renderedClip()])], { autoSequence: false }))
  );
  state = timelineReducer(
    state,
    splitClip({ trackId: 't1', clipId: 'clip-a', atSec: 4, newClipId: 'clip-b' })
  );

  // Moving the clip is geometry-only: cached window and synthesis state stay.
  state = timelineReducer(
    state,
    updateClip({ fromTrackId: 't1', clipId: 'clip-b', startSec: 5.5 })
  );
  let right = state.tracks[0].clips[1];
  assert.equal(right.startSec, 5.5);
  assert.equal(right.sourceOffsetSec, 2);
  assert.equal(right.isSynthesized, true);
  assert.equal(right.audioRev, 2);

  // Text change must drop the cut window and invalidate audio.
  state = timelineReducer(
    state,
    updateClip({ fromTrackId: 't1', clipId: 'clip-b', text: 'New line' })
  );
  right = state.tracks[0].clips[1];
  assert.equal(right.sourceOffsetSec, undefined);
  assert.equal(right.sourceAudioClipId, undefined);
  assert.equal(right.sourceDurationSec, undefined);
  assert.equal(right.isSynthesized, false);
  assert.equal(right.audioRev, 0);

  state = timelineReducer(state, undo());
  state = timelineReducer(state, undo());
  right = state.tracks[0].clips[1];
  assert.equal(right.sourceOffsetSec, 2);
  assert.equal(right.isSynthesized, true);

  // Track voice change also clears cut windows and invalidates all clips.
  state = timelineReducer(
    state,
    updateTrack({ trackId: 't1', patch: { voiceId: 'v2' }, invalidateClips: true })
  );
  for (const c of state.tracks[0].clips) {
    assert.equal(c.voiceId, 'v2');
    assert.equal(c.sourceOffsetSec, undefined);
    assert.equal(c.sourceAudioClipId, undefined);
    assert.equal(c.isSynthesized, false);
  }
});

test('MultiTrackTimeline exposes clip editing controls and local window slicing', () => {
  const src = fs.readFileSync(
    path.resolve('src/components/timeline/MultiTrackTimeline.tsx'),
    'utf8'
  );
  assert.match(src, /data-testid="timeline-edit-toolbar"/);
  assert.match(src, /data-trim-handle="start"/);
  assert.match(src, /data-trim-handle="end"/);
  assert.match(src, /data-testid="timeline-clip-context-menu"/);
  assert.match(src, /extractClipWindowBlob/);
  assert.match(src, /source\.start\(item\.clip\.startSec, sourceOffset, visibleDuration\)/);
  assert.match(src, /slicePeakEnvelope/);
  assert.match(src, /e\.key\.toLowerCase\(\) === 's'/);
  assert.match(src, /e\.key\.toLowerCase\(\) === 'd'/);
  assert.match(src, /e\.key\.toLowerCase\(\) === 'c'/);
  assert.match(src, /e\.key\.toLowerCase\(\) === 'x'/);
  assert.match(src, /e\.key\.toLowerCase\(\) === 'v'/);
});
