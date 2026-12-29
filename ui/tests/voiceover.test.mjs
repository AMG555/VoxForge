import test from 'node:test';
import assert from 'node:assert/strict';

test('parseSubtitleFile parses SRT and WebVTT with speaker prefixes and voice tags', async () => {
  const { parseSubtitleFile } = await import('../src/services/subtitleService.ts');

  const srt = `\uFEFF1\r\n00:00:01,500 --> 00:00:04,200\r\nHost: <i>Welcome</i> back!\r\n\r\n2\r\n00:00:05,000 --> 00:00:07,500\r\nSee https://voxforge.run.place today.`;
  const srtCues = parseSubtitleFile(srt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].startSec, 1.5);
  assert.equal(srtCues[0].endSec, 4.2);
  assert.equal(srtCues[0].targetDurationSec, 2.7);
  assert.equal(srtCues[0].speaker, 'Host');
  assert.equal(srtCues[0].text, 'Welcome back!');
  assert.equal(srtCues[1].speaker, undefined);
  assert.equal(srtCues[1].text, 'See https://voxforge.run.place today.');

  const vtt = `WEBVTT\n\nNOTE ignore me\n\n00:02.000 --> 00:05.500 align:start\n<v Alice>Hello <b>world</b></v>\n`;
  const vttCues = parseSubtitleFile(vtt);
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].startSec, 2.0);
  assert.equal(vttCues[0].targetDurationSec, 3.5);
  assert.equal(vttCues[0].speaker, 'Alice');
  assert.equal(vttCues[0].text, 'Hello world');
});

test('buildSrtFromTracks and buildVttFromTracks export unmuted chronological captions', async () => {
  const { buildSrtFromTracks, buildVttFromTracks } = await import('../src/services/subtitleService.ts');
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
      clips: [{ id: 'c2', startSec: 4, durationSec: 2.5, text: 'Second line', voiceId: 'v1', isSynthesized: false }],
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
      clips: [{ id: 'c1', startSec: 0.5, durationSec: 1.8, text: 'First line', voiceId: 'v2', isSynthesized: false }],
    },
    {
      id: 't3',
      name: 'Muted',
      voiceId: 'v3',
      color: '#34D399',
      volume: 1,
      pan: 0,
      isMuted: true,
      isSoloed: false,
      clips: [{ id: 'c3', startSec: 0, durationSec: 1, text: 'Skip me', voiceId: 'v3', isSynthesized: false }],
    },
  ];

  const srt = buildSrtFromTracks(tracks);
  assert.match(srt, /1\n00:00:00,500 --> 00:00:02,300\nFirst line/);
  assert.match(srt, /2\n00:00:04,000 --> 00:00:06,500\nSecond line/);
  assert.ok(!srt.includes('Skip me'));

  const vtt = buildVttFromTracks(tracks);
  assert.match(vtt, /^WEBVTT\n\n00:00:00\.500 --> 00:00:02\.300\n<v Guest>First line<\/v>/);
});

test('computeCueFit clamps auto-fit speed safely between 0.85x and 1.25x', async () => {
  const { computeCueFit } = await import('../src/services/subtitleService.ts');
  const fit = computeCueFit(3.6, 3.0, 1.0);
  assert.equal(fit.status, 'overrun');
  assert.equal(fit.deltaSec, 0.6);
  assert.equal(fit.suggestedSpeed, 1.2);
  assert.equal(fit.canAutoFit, true);

  const clamped = computeCueFit(10.0, 2.0, 1.0);
  assert.equal(clamped.suggestedSpeed, 1.25);

  const ok = computeCueFit(3.0, 3.0, 1.0);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.canAutoFit, false);
});

test('computeDuckingGainPoints merges close voice spans and smoothly attenuates bed audio', async () => {
  const { mergeVoiceRanges, computeDuckingGainPoints } = await import('../src/services/subtitleService.ts');
  const merged = mergeVoiceRanges([
    { startSec: 1, endSec: 2 },
    { startSec: 2.1, endSec: 3.5 },
    { startSec: 6, endSec: 7 },
  ]);
  assert.deepEqual(merged, [
    { startSec: 1, endSec: 3.5 },
    { startSec: 6, endSec: 7 },
  ]);

  const points = computeDuckingGainPoints(merged, 10, 0.5, -12, 0.1, 0.3);
  assert.equal(points[0].time, 0);
  assert.equal(points[0].gain, 0.5);
  const ducked = points.find((p) => p.time === 1);
  assert.ok(ducked);
  assert.ok(ducked.gain < 0.15 && ducked.gain > 0.11);
  assert.equal(points[points.length - 1].time, 10);
  assert.equal(points[points.length - 1].gain, 0.5);
});

test('serializeTimelineProject and deserializeTimelineProject persist targetDurationSec, fitStretch, and voiceOver', async () => {
  const {
    serializeTimelineProject,
    deserializeTimelineProject,
    clipHasAudioWindow,
    DEFAULT_VOICE_OVER_SETTINGS,
  } = await import('../src/services/timelineStorage.ts');

  const snapshot = {
    version: 1,
    projectName: 'VO Persistence',
    zoomPxPerSec: 45,
    autoSequence: true,
    gapSec: 0.35,
    activeTrackId: 't1',
    voiceOver: {
      ...DEFAULT_VOICE_OVER_SETTINGS,
      panelOpen: true,
      bgmFileName: 'bgm_bed.wav',
      bgmVolume: 0.45,
      bgmOffsetSec: 1.2,
      bgmLoop: false,
      bgmFadeInSec: 0.8,
      bgmFadeOutSec: 1.5,
      duckDb: -15,
      targetLufs: -16,
    },
    tracks: [
      {
        id: 't1',
        name: 'Host',
        voiceId: 'en-US-AriaNeural',
        color: '#F5A524',
        volume: 0.9,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        clips: [
          {
            id: 'c1',
            startSec: 0.2,
            durationSec: 2.4,
            sourceDurationSec: 3.2,
            targetDurationSec: 1.3,
            fitStretch: 1.33,
            text: 'Hello voice-over world',
            voiceId: 'en-US-AriaNeural',
            speed: 1.0,
            isSynthesized: true,
            audioRev: 2,
          },
        ],
      },
    ],
  };

  const restored = deserializeTimelineProject(serializeTimelineProject(snapshot));
  assert.ok(restored);
  assert.equal(restored.tracks[0].clips[0].targetDurationSec, 1.3);
  assert.equal(restored.tracks[0].clips[0].fitStretch, 1.33);
  assert.equal(clipHasAudioWindow(restored.tracks[0].clips[0]), false);
  assert.equal(restored.voiceOver?.panelOpen, true);
  assert.equal(restored.voiceOver?.bgmFileName, 'bgm_bed.wav');
  assert.equal(restored.voiceOver?.bgmVolume, 0.45);
  assert.equal(restored.voiceOver?.bgmOffsetSec, 1.2);
  assert.equal(restored.voiceOver?.bgmLoop, false);
  assert.equal(restored.voiceOver?.bgmFadeInSec, 0.8);
  assert.equal(restored.voiceOver?.bgmFadeOutSec, 1.5);
  assert.equal(restored.voiceOver?.duckDb, -15);
  assert.equal(restored.voiceOver?.targetLufs, -16);
});

test('wsolaTimeStretch shortens duration while preserving dominant pitch', async () => {
  const { wsolaTimeStretch } = await import('../src/services/audioStretch.ts');
  const sr = 24000;
  const durationSec = 1.0;
  const freq = 220;
  const samples = new Float32Array(sr * durationSec);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / sr);
  }

  const stretched = wsolaTimeStretch(samples, sr, 1.4);
  const expectedLen = Math.round(samples.length / 1.4);
  assert.ok(Math.abs(stretched.length - expectedLen) <= 2);

  // Measure positive zero crossings across interior to confirm pitch stayed near 220 Hz.
  let crossings = 0;
  const start = Math.floor(stretched.length * 0.1);
  const end = Math.floor(stretched.length * 0.9);
  for (let i = start + 1; i < end; i++) {
    assert.ok(Number.isFinite(stretched[i]));
    if (stretched[i - 1] <= 0 && stretched[i] > 0) crossings += 1;
  }
  const measuredHz = crossings / ((end - start) / sr);
  assert.ok(
    Math.abs(measuredHz - freq) < 12,
    `Expected ~${freq} Hz after 1.4x WSOLA stretch, got ${measuredHz.toFixed(1)} Hz`
  );
});

test('applyLoudnessTarget normalizes quiet stereo audio toward -16 LUFS safely', async () => {
  const { applyLoudnessTarget, measureStereoLufs } = await import('../src/services/audioStretch.ts');
  const sr = 24000;
  const len = sr * 1.2;
  const quiet = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    quiet[i] = 0.03 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  const before = measureStereoLufs(quiet, quiet, sr);
  const out = applyLoudnessTarget(quiet, quiet, sr, -16);
  const after = measureStereoLufs(out.left, out.right, sr);
  assert.ok(after > before + 6, `Expected significant gain lift: ${before} -> ${after}`);
  assert.ok(Math.abs(after - -16) < 2.0, `Expected near -16 LUFS, got ${after}`);
  let peak = 0;
  for (let i = 0; i < out.left.length; i++) {
    peak = Math.max(peak, Math.abs(out.left[i]), Math.abs(out.right[i]));
  }
  assert.ok(peak <= 0.90, `Peak exceeded -1 dBFS ceiling: ${peak}`);
});

test('computeBgmEnvelope combines offset silence, fade-in, ducking, and fade-out', async () => {
  const { computeBgmEnvelope } = await import('../src/services/subtitleService.ts');
  const env = computeBgmEnvelope({
    voiceRanges: [{ startSec: 3, endSec: 5 }],
    totalDurationSec: 8,
    baseGain: 0.4,
    duckingEnabled: true,
    duckDb: -12,
    offsetSec: 1,
    fadeInSec: 1,
    fadeOutSec: 1,
    bedEndSec: 8,
  });
  assert.equal(env[0].gain, 0);
  const atOne = env.find((p) => Math.abs(p.time - 1) < 0.01);
  assert.ok(atOne && atOne.gain === 0);
  const atTwo = env.find((p) => Math.abs(p.time - 2) < 0.01);
  assert.ok(atTwo && Math.abs(atTwo.gain - 0.4) < 0.02);
  const atThree = env.find((p) => Math.abs(p.time - 3) < 0.01);
  assert.ok(atThree && atThree.gain < 0.13);
  assert.equal(env[env.length - 1].gain, 0);
});
