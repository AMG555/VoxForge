import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  clipAudioFingerprint,
  computeTimelineRenderFingerprint,
  deleteClipAudioBlobs,
  deserializeTimelineProject,
  findOverlapConflicts,
  getCachedClipAudioBlob,
  getCachedMasterAudioBlob,
  hasUnpinnedOverlap,
  loadClipAudioBlob,
  resolveAutoSequence,
  saveClipAudioBlob,
  saveMasterAudioBlob,
  serializeTimelineProject,
} from '../src/services/timelineStorage.ts';
import timelineReducer, {
  addClip,
  deleteClip,
  hydrateTimeline,
  markClipRendered,
  moveClipStart,
  redo,
  selectClip,
  setMasterDirty,
  undo,
} from '../src/store/timelineSlice.ts';
import { PARALINGUISTIC_TAG_CHIPS, TIMELINE_TAG_SUGGESTIONS } from '../src/utils/paralinguisticTags.ts';

function clip(id, startSec, durationSec, extra = {}) {
  return {
    id,
    startSec,
    durationSec,
    text: `Line ${id}`,
    voiceId: 'v1',
    speed: 1,
    isSynthesized: false,
    audioRev: 0,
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
    projectName: 'Test Story',
    zoomPxPerSec: 45,
    autoSequence: true,
    gapSec: 0.35,
    activeTrackId: tracks[0]?.id ?? '',
    tracks,
    ...extra,
  };
}

test('findOverlapConflicts reports cross-track overlaps and ignores touching clips', () => {
  const tracks = [
    track('t1', [clip('a', 0.3, 4.5)]),
    track('t2', [clip('b', 5.2, 4.0), clip('c', 9.2, 1.0)]),
  ];
  assert.equal(findOverlapConflicts(tracks).size, 0);
  assert.equal(hasUnpinnedOverlap(tracks), false);

  const overlapping = [
    track('t1', [clip('a', 0.3, 7.8)]),
    track('t2', [clip('b', 5.2, 4.0)]),
  ];
  const conflicts = findOverlapConflicts(overlapping);
  assert.deepEqual(conflicts.get('a'), ['b']);
  assert.deepEqual(conflicts.get('b'), ['a']);
  assert.equal(hasUnpinnedOverlap(overlapping), true);
});

test('resolveAutoSequence fixes accidental unpinned overlap but keeps manual overlap', () => {
  const accidental = [
    track('t1', [clip('a', 0.3, 7.8)]),
    track('t2', [clip('b', 5.2, 4.0)]),
  ];
  const fixed = resolveAutoSequence(accidental, 0.35);
  assert.equal(fixed[0].clips[0].startSec, 0.3);
  assert.equal(fixed[1].clips[0].startSec, 8.5);
  assert.equal(hasUnpinnedOverlap(fixed), false);

  // Dragging clip B onto clip A pins B: the overlap is now manual and kept.
  const manual = [
    track('t1', [clip('a', 0.3, 7.8)]),
    track('t2', [clip('b', 5.2, 4.0, { pinnedStart: true })]),
  ];
  assert.equal(hasUnpinnedOverlap(manual), false);
  const kept = resolveAutoSequence(manual, 0.35);
  assert.equal(kept[0].clips[0].startSec, 0.3);
  assert.equal(kept[1].clips[0].startSec, 5.2);
  assert.equal(kept[1].clips[0].pinnedStart, true);
});

test('fingerprints change with rendered inputs and stay stable otherwise', () => {
  const base = clip('c1', 0.2, 2.0, { text: 'Hello there', voiceId: 'v1', speed: 1 });
  assert.equal(clipAudioFingerprint(base), clipAudioFingerprint({ ...base, startSec: 9 }));
  assert.notEqual(clipAudioFingerprint(base), clipAudioFingerprint({ ...base, text: 'Hello there!' }));
  assert.notEqual(clipAudioFingerprint(base), clipAudioFingerprint({ ...base, voiceId: 'v2' }));
  assert.notEqual(clipAudioFingerprint(base), clipAudioFingerprint({ ...base, speed: 1.25 }));

  const tracks = [track('t1', [base])];
  const fp = computeTimelineRenderFingerprint(tracks);
  assert.equal(fp, computeTimelineRenderFingerprint([track('t1', [{ ...base }])]));
  assert.notEqual(fp, computeTimelineRenderFingerprint([track('t1', [{ ...base, startSec: 0.3 }])]));
  assert.notEqual(
    fp,
    computeTimelineRenderFingerprint([{ ...track('t1', [base]), volume: 0.5 }])
  );
  assert.notEqual(
    fp,
    computeTimelineRenderFingerprint([track('t1', [{ ...base, text: 'Changed' }])])
  );
});

test('serialize/deserialize preserves pinnedStart only when set', () => {
  const snap = snapshot([
    track('t1', [clip('a', 0.3, 4.5), clip('b', 5.2, 4.0, { pinnedStart: true })]),
  ]);
  const raw = serializeTimelineProject(snap);
  assert.match(raw, /"pinnedStart": true/);
  assert.deepEqual(deserializeTimelineProject(raw), snap);
});

test('versioned clip blob cache keeps edit versions for undo and legacy opt-out works', async () => {
  const blobA = new Blob(['audio-a'], { type: 'audio/wav' });
  const blobB = new Blob(['audio-b'], { type: 'audio/wav' });
  assert.equal(await saveClipAudioBlob('clip-v', blobA, 'fp-a'), false); // no IDB in node
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-a'), blobA);
  await saveClipAudioBlob('clip-v', blobB, 'fp-b');
  // Undo back to fp-a still finds the earlier version.
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-a'), blobA);
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-b'), blobB);
  // A new edit does not collide with either cached version.
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-c'), undefined);

  // Legacy unfingerprinted entry is readable only when legacy is allowed.
  const legacy = new Blob(['legacy'], { type: 'audio/wav' });
  await saveClipAudioBlob('clip-legacy', legacy);
  assert.equal(getCachedClipAudioBlob('clip-legacy', 'fp-new', true), legacy);
  assert.equal(getCachedClipAudioBlob('clip-legacy', 'fp-new', false), undefined);
  assert.equal(await loadClipAudioBlob('clip-legacy', 'fp-new', false), undefined);

  await deleteClipAudioBlobs(['clip-v']);
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-a'), undefined);
  assert.equal(getCachedClipAudioBlob('clip-v', 'fp-b'), undefined);
});

test('master cache stores and restores rendered masters by fingerprint', async () => {
  const master = new Blob(['master-wav'], { type: 'audio/wav' });
  await saveMasterAudioBlob('master-fp', master);
  assert.equal(getCachedMasterAudioBlob('master-fp'), master);
  assert.equal(getCachedMasterAudioBlob('other-fp'), undefined);
});

test('timeline slice resolves unpinned conflict on render, keeps manual overlap, and supports undo/redo', () => {
  let state = timelineReducer(
    undefined,
    hydrateTimeline(
      snapshot([
        track('t1', [clip('a', 0.3, 4.5)]),
        track('t2', [clip('b', 5.2, 4.0)]),
      ])
    )
  );
  assert.equal(state.hydrated, true);
  assert.equal(state.tracks[0].clips[0].startSec, 0.3);
  assert.equal(state.tracks[1].clips[0].startSec, 5.2);

  // Host grows to 7.8s: unpinned Guest clip must flow after it with gap.
  state = timelineReducer(
    state,
    markClipRendered({ trackId: 't1', clipId: 'a', durationSec: 7.8, backend: 'edge-tts' })
  );
  assert.equal(state.tracks[0].clips[0].durationSec, 7.8);
  assert.equal(state.tracks[0].clips[0].isSynthesized, true);
  assert.equal(state.tracks[1].clips[0].startSec, 8.5);
  assert.equal(hasUnpinnedOverlap(state.tracks), false);
  // Render completion does not add an undo step.
  assert.equal(state.historyPast.length, 0);

  // Manual drag pins Guest at 5.2s; later render must keep the overlap.
  state = timelineReducer(
    state,
    moveClipStart({ trackId: 't2', clipId: 'b', startSec: 5.2 })
  );
  assert.equal(state.tracks[1].clips[0].pinnedStart, true);
  assert.equal(state.historyPast.length, 1);
  state = timelineReducer(
    state,
    markClipRendered({ trackId: 't2', clipId: 'b', durationSec: 4.6, backend: 'edge-tts' })
  );
  assert.equal(state.tracks[1].clips[0].startSec, 5.2);
  assert.equal(hasUnpinnedOverlap(state.tracks), false);

  // Undo restores pre-drag position and pin state; redo re-applies the pin.
  state = timelineReducer(state, undo());
  assert.equal(state.tracks[1].clips[0].startSec, 8.5);
  assert.equal(state.tracks[1].clips[0].pinnedStart, undefined);
  assert.equal(state.isMasterDirty, true);
  state = timelineReducer(state, redo());
  assert.equal(state.tracks[1].clips[0].startSec, 5.2);
  assert.equal(state.tracks[1].clips[0].pinnedStart, true);
});

test('timeline slice tracks selection and undoable clip add/delete without deleting other clips', () => {
  let state = timelineReducer(
    undefined,
    hydrateTimeline(
      snapshot([track('t1', [clip('a', 0.3, 4.5)])], { autoSequence: false })
    )
  );
  state = timelineReducer(
    state,
    addClip({ trackId: 't1', clip: clip('b', 5.2, 4.0) })
  );
  assert.equal(state.selectedClipId, 'b');
  state = timelineReducer(state, selectClip('a'));
  assert.equal(state.selectedClipId, 'a');
  state = timelineReducer(state, deleteClip({ trackId: 't1', clipId: 'a' }));
  assert.deepEqual(state.tracks[0].clips.map((c) => c.id), ['b']);
  assert.equal(state.selectedClipId, null);
  state = timelineReducer(state, undo());
  assert.deepEqual(state.tracks[0].clips.map((c) => c.id), ['a', 'b']);
  state = timelineReducer(state, setMasterDirty(false));
  assert.equal(state.isMasterDirty, false);
});

test('shared paralinguistic tag palette covers all 12 supported cues', () => {
  const expected = [
    '[whisper]',
    '[/whisper]',
    '[laugh]',
    '[sigh]',
    '[breath]',
    '[sniff]',
    '[pause:350ms]',
    '[chuckle]',
    '[gasp]',
    '[cough]',
    '[groan]',
    '[clear throat]',
  ];
  assert.deepEqual([...PARALINGUISTIC_TAG_CHIPS], expected);
  assert.deepEqual([...TIMELINE_TAG_SUGGESTIONS], expected);
});

test('MultiTrackTimeline wires cache reuse, overlap display, and keyboard shortcuts', () => {
  const src = fs.readFileSync(
    path.resolve('src/components/timeline/MultiTrackTimeline.tsx'),
    'utf8'
  );
  assert.match(src, /saveMasterAudioBlob/);
  assert.match(src, /getCachedMasterAudioBlob/);
  assert.match(src, /computeTimelineRenderFingerprint/);
  assert.match(src, /findOverlapConflicts/);
  assert.match(src, /PARALINGUISTIC_TAG_CHIPS/);
  assert.match(src, /data-overlap=/);
  assert.match(src, /aria-label="Timeline keyboard shortcuts"/);
  assert.match(src, /dispatch\(undo\(\)\)/);
  assert.match(src, /dispatch\(redo\(\)\)/);
  // Replacing a project must not wipe cached audio that Undo could restore.
  assert.doesNotMatch(src, /clearAllClipAudioBlobs/);
});
