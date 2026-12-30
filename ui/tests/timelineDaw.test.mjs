import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampClipFadeSec,
  clampClipGainDb,
  computeFitZoomPxPerSec,
  computeRulerTicks,
  dbToLinearGain,
  formatChaptersText,
  formatRulerLabel,
  resolveClipFades,
  scheduleClipGainEnvelope,
  snapTimeSec,
} from '../src/services/timelineDaw.ts';

test('adaptive ruler ticks stay readable across extreme zoom levels', () => {
  const wide = computeRulerTicks(180, 12);
  const majorsWide = wide.filter((t) => t.isMajor);
  assert.ok(majorsWide.length >= 10 && majorsWide.length <= 25);
  assert.equal(majorsWide[0].label, '0:00');
  assert.ok(majorsWide.some((t) => t.sec === 60 && t.label === '1:00'));

  const tight = computeRulerTicks(12, 220);
  const majorsTight = tight.filter((t) => t.isMajor);
  assert.ok(majorsTight.some((t) => t.sec === 0.5 && t.label === '0.5s'));
  assert.equal(formatRulerLabel(125, false), '2:05');
});

test('fit zoom clamps cleanly to pro DAW range [10, 240]', () => {
  assert.equal(computeFitZoomPxPerSec(1280, 272, 2), 240);
  assert.equal(computeFitZoomPxPerSec(1280, 272, 600), 10);
  const mid = computeFitZoomPxPerSec(1280, 272, 20);
  assert.ok(mid >= 40 && mid <= 55);
});

test('magnetic snap prefers clip/playhead edges, respects grid and Alt bypass', () => {
  const hit = snapTimeSec(4.08, 0.5, [4.15, 9.0], 50, 9, false);
  assert.equal(hit.timeSec, 4.15);
  assert.equal(hit.snappedToSec, 4.15);

  const grid = snapTimeSec(4.62, 0.5, [1.0, 9.0], 50, 9, false);
  assert.equal(grid.timeSec, 4.5);
  assert.equal(grid.snappedToSec, null);

  const bypassed = snapTimeSec(4.08, 0.5, [4.15], 50, 9, true);
  assert.equal(bypassed.timeSec, 4.08);
  assert.equal(bypassed.snappedToSec, null);

  const off = snapTimeSec(4.08, 'off', [4.15], 50, 9, false);
  assert.equal(off.timeSec, 4.08);
  assert.equal(off.snappedToSec, null);
});

test('clip gain dB conversion and fade clamping are safe', () => {
  assert.equal(dbToLinearGain(0), 1);
  assert.ok(Math.abs(dbToLinearGain(-6) - 0.501) < 0.01);
  assert.ok(Math.abs(dbToLinearGain(6) - 1.995) < 0.01);
  assert.equal(clampClipGainDb(99), 12);
  assert.equal(clampClipGainDb(-99), -24);
  assert.equal(clampClipFadeSec(2, 1.5), 1.5);

  const scaled = resolveClipFades(1.0, 0.8, 0.8);
  assert.ok(scaled.fadeIn + scaled.fadeOut <= 1.001);
  assert.equal(scaled.fadeIn, 0.5);
  assert.equal(scaled.fadeOut, 0.5);
});

test('scheduleClipGainEnvelope emits fade-in and fade-out linear ramps', () => {
  const ops = [];
  const fakeParam = {
    setValueAtTime: (v, t) => ops.push(['set', Number(v.toFixed(4)), Number(t.toFixed(3))]),
    linearRampToValueAtTime: (v, t) => ops.push(['ramp', Number(v.toFixed(4)), Number(t.toFixed(3))]),
  };
  scheduleClipGainEnvelope(fakeParam, 0.5, 2.0, 4.0, 0.5, 1.0);
  assert.deepEqual(ops, [
    ['set', 0.0001, 2],
    ['ramp', 0.5, 2.5],
    ['set', 0.5, 5],
    ['ramp', 0.0001, 6],
  ]);
});

test('formatChaptersText sorts markers and formats mm:ss and h:mm:ss', () => {
  const text = formatChaptersText([
    { id: '2', timeSec: 3725, label: 'Deep Dive' },
    { id: '1', timeSec: 0, label: 'Intro' },
    { id: '3', timeSec: 84, label: 'Guest Arrives' },
  ]);
  assert.equal(text, '00:00 Intro\n01:24 Guest Arrives\n1:02:05 Deep Dive');
});

test('timeline slice supports markers, lock guard, ripple delete, clip gain/fades, loop range, and cross-track move', async () => {
  const { default: reducer, hydrateTimeline, addMarker, deleteMarker, updateTrack, setClipMixProps, rippleDeleteClip, moveClipToTrack, setLoopRange, undo, redo } =
    await import('../src/store/timelineSlice.ts');

  const base = {
    version: 1,
    projectName: 'DAW Test',
    zoomPxPerSec: 45,
    autoSequence: false,
    gapSec: 0.35,
    activeTrackId: 't1',
    tracks: [
      {
        id: 't1',
        name: 'Host',
        voiceId: 'v1',
        color: '#F5A524',
        volume: 0.9,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        clips: [
          { id: 'c1', startSec: 0, durationSec: 2, text: 'First', voiceId: 'v1', isSynthesized: true },
          { id: 'c2', startSec: 2.5, durationSec: 2, text: 'Second', voiceId: 'v1', isSynthesized: true },
          { id: 'c3', startSec: 5.0, durationSec: 2, text: 'Third', voiceId: 'v1', isSynthesized: true },
        ],
      },
      {
        id: 't2',
        name: 'Guest',
        voiceId: 'v2',
        color: '#38BDF8',
        volume: 0.9,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        clips: [],
      },
    ],
  };

  let s = reducer(undefined, hydrateTimeline(base));
  // Markers undo/redo
  s = reducer(s, addMarker({ id: 'm1', timeSec: 2.5, label: 'Hook' }));
  assert.equal(s.markers.length, 1);
  s = reducer(s, undo());
  assert.equal(s.markers.length, 0);
  s = reducer(s, redo());
  assert.equal(s.markers[0].label, 'Hook');
  s = reducer(s, deleteMarker('m1'));
  assert.equal(s.markers.length, 0);

  // Clip gain/fades + master dirty
  s = reducer(s, setClipMixProps({ trackId: 't1', clipId: 'c1', gainDb: 3.5, fadeInSec: 0.2, fadeOutSec: 0.4 }));
  assert.equal(s.tracks[0].clips[0].gainDb, 3.5);
  assert.equal(s.tracks[0].clips[0].fadeInSec, 0.2);
  assert.equal(s.tracks[0].clips[0].fadeOutSec, 0.4);

  // Track lock blocks ripple delete and cross-track moves
  s = reducer(s, updateTrack({ trackId: 't1', patch: { isLocked: true } }));
  s = reducer(s, rippleDeleteClip({ trackId: 't1', clipId: 'c2' }));
  assert.equal(s.tracks[0].clips.length, 3);
  s = reducer(s, moveClipToTrack({ fromTrackId: 't1', toTrackId: 't2', clipId: 'c1', startSec: 1.0 }));
  assert.equal(s.tracks[0].clips.length, 3);

  // Unlock -> ripple delete shifts c3 left by c2..c3 gap (2.5s)
  s = reducer(s, updateTrack({ trackId: 't1', patch: { isLocked: false } }));
  s = reducer(s, rippleDeleteClip({ trackId: 't1', clipId: 'c2' }));
  assert.deepEqual(s.tracks[0].clips.map((c) => [c.id, c.startSec]), [['c1', 0], ['c3', 2.5]]);

  // Cross-track move reassigns speaker and resets synth flag when voice differs
  s = reducer(s, moveClipToTrack({ fromTrackId: 't1', toTrackId: 't2', clipId: 'c3', startSec: 4.0 }));
  assert.equal(s.tracks[1].clips.length, 1);
  assert.equal(s.tracks[1].clips[0].voiceId, 'v2');
  assert.equal(s.tracks[1].clips[0].isSynthesized, false);

  // Loop range invariant: out > in
  s = reducer(s, setLoopRange({ loopInSec: 5, loopOutSec: 2, loopEnabled: true }));
  assert.equal(s.loopEnabled, true);
  assert.ok(s.loopOutSec > s.loopInSec);
});

test('serialize/deserialize round-trips markers, track isLocked, clip gain/fades, and wide zoom', async () => {
  const { serializeTimelineProject, deserializeTimelineProject, computeTimelineRenderFingerprint, clipAudioFingerprint } =
    await import('../src/services/timelineStorage.ts');

  const proj = {
    version: 1,
    projectName: 'Pro Mix',
    zoomPxPerSec: 180,
    autoSequence: false,
    gapSec: 0.3,
    activeTrackId: 't1',
    markers: [{ id: 'm1', timeSec: 12.3, label: 'Chapter 1' }],
    tracks: [
      {
        id: 't1',
        name: 'Host',
        voiceId: 'v1',
        color: '#F5A524',
        volume: 0.9,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        isLocked: true,
        clips: [
          { id: 'c1', startSec: 0, durationSec: 3, text: 'Hello', voiceId: 'v1', isSynthesized: true, gainDb: -3, fadeInSec: 0.25, fadeOutSec: 0.3 },
        ],
      },
    ],
  };

  const out = deserializeTimelineProject(serializeTimelineProject(proj));
  assert.equal(out.zoomPxPerSec, 180);
  assert.equal(out.markers[0].label, 'Chapter 1');
  assert.equal(out.tracks[0].isLocked, true);
  assert.equal(out.tracks[0].clips[0].gainDb, -3);
  assert.equal(out.tracks[0].clips[0].fadeInSec, 0.25);
  assert.equal(out.tracks[0].clips[0].fadeOutSec, 0.3);

  // Changing gain/fade must NOT invalidate clip synth cache, but MUST invalidate master mix fingerprint.
  const clipA = proj.tracks[0].clips[0];
  const clipB = { ...clipA, gainDb: 4, fadeInSec: 0.5 };
  assert.equal(clipAudioFingerprint(clipA), clipAudioFingerprint(clipB));
  assert.notEqual(
    computeTimelineRenderFingerprint(proj.tracks),
    computeTimelineRenderFingerprint([{ ...proj.tracks[0], clips: [clipB] }])
  );
});
