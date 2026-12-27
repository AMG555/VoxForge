import test from 'node:test';
import assert from 'node:assert/strict';

import {
  base64ToBlob,
  buildStoreZip,
  dubCuesFromResult,
  dubProgressPercent,
  formatSrtTimestamp,
  generateSrt,
  parseDubbingScript,
  parseWavDurationMs,
  queueProgressPercent,
  sha256Hex,
  timelineProgressPercent,
} from '../src/utils/studioHelpers.ts';

test('parseDubbingScript reads speakers, continuations, offsets and URLs', () => {
  const script = [
    'Maya [00:05]: Good evening.',
    'The harbor fog is rolling in early tonight.',
    'Elias (12.5s): Then we should finish loading.',
    'Maya: Check https://example.com for the tide table.',
    'https://example.org/notes',
  ].join('\n');

  const lines = parseDubbingScript(script);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], {
    speaker: 'Maya',
    text: 'Good evening. The harbor fog is rolling in early tonight.',
    startSeconds: 5,
  });
  assert.deepEqual(lines[1], {
    speaker: 'Elias',
    text: 'Then we should finish loading.',
    startSeconds: 12.5,
  });
  assert.equal(lines[2].speaker, 'Maya');
  assert.equal(
    lines[2].text,
    'Check https://example.com for the tide table. https://example.org/notes'
  );
  assert.equal(lines[2].startSeconds, undefined);
});

test('parseDubbingScript falls back to narrator for unlabelled input', () => {
  const lines = parseDubbingScript('Just a line without a speaker.\nAnd another.', 'Narrator');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].speaker, 'Narrator');
  assert.equal(lines[0].text, 'Just a line without a speaker. And another.');
  assert.deepEqual(parseDubbingScript('   \n  '), []);
});

test('formatSrtTimestamp and generateSrt format valid SRT cues', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(-4), '00:00:00,000');
  assert.equal(formatSrtTimestamp(65.25), '00:01:05,250');
  assert.equal(formatSrtTimestamp(3661.007), '01:01:01,007');

  const srt = generateSrt([
    { startSeconds: 0, durationSeconds: 1.5, speaker: 'Maya', text: 'Hello.' },
    { startSeconds: 2, durationSeconds: 0, speaker: 'Elias', text: '   ' },
    { startSeconds: 3, durationSeconds: 0, text: 'Plain cue' },
  ]);
  assert.equal(
    srt,
    [
      '1',
      '00:00:00,000 --> 00:00:01,500',
      'Maya: Hello.',
      '',
      '2',
      '00:00:03,000 --> 00:00:03,050',
      'Plain cue',
      '',
    ].join('\n')
  );
});

test('dubCuesFromResult prefers script role names over backend speaker ids', () => {
  const cues = dubCuesFromResult(
    [
      { speaker: 'en-US-AriaNeural', start_seconds: 0, duration_seconds: 2 },
      { speaker: 'en-US-GuyNeural', start_seconds: 2.5, duration_seconds: 1.2 },
    ],
    ['Hello there.', 'General Kenobi.'],
    ['Maya', 'Elias']
  );
  assert.equal(cues[0].speaker, 'Maya');
  assert.equal(cues[1].speaker, 'Elias');
  assert.equal(cues[1].startSeconds, 2.5);
  assert.equal(cues[1].text, 'General Kenobi.');
});

test('base64ToBlob decodes plain and data-URI payloads', async () => {
  const encoded = Buffer.from('hello voxforge').toString('base64');
  const plain = base64ToBlob(encoded, 'audio/wav');
  assert.equal(plain.type, 'audio/wav');
  assert.equal(await plain.text(), 'hello voxforge');

  const withPrefix = base64ToBlob(`data:audio/wav;base64,${encoded}`, 'audio/wav');
  assert.equal(await withPrefix.text(), 'hello voxforge');
});

test('sha256Hex matches known digest', async () => {
  const hex = await sha256Hex(new TextEncoder().encode('abc'));
  assert.equal(hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('parseWavDurationMs reads RIFF byte rate and data size', () => {
  const dataSize = 4000;
  const byteRate = 8000;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeTag = (offset, tag) => {
    for (let i = 0; i < 4; i++) view.setUint8(offset + i, tag.charCodeAt(i));
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, byteRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeTag(36, 'data');
  view.setUint32(40, dataSize, true);

  assert.equal(parseWavDurationMs(buffer), 500);
  assert.equal(parseWavDurationMs(new ArrayBuffer(10)), null);

  const mp3 = new ArrayBuffer(44);
  assert.equal(parseWavDurationMs(mp3), null);
});

test('buildStoreZip creates a valid store-only archive with entries', () => {
  const encoder = new TextEncoder();
  const a = encoder.encode('hello');
  const b = encoder.encode('world!');
  const zip = buildStoreZip([
    { name: 'a.txt', bytes: a },
    { name: 'dir/b.txt', bytes: b },
  ]);
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  assert.equal(zip[2], 0x03);
  assert.equal(zip[3], 0x04);
  const text = Buffer.from(zip).toString('latin1');
  assert.ok(text.includes('a.txt'));
  assert.ok(text.includes('dir/b.txt'));
  // End of central directory record present at the tail.
  const tail = Buffer.from(zip.slice(-22)).toString('latin1');
  assert.equal(tail.slice(0, 4), 'PK\x05\x06');
});

test('dubProgressPercent advances through per-line synthesis and mix stages', () => {
  assert.equal(dubProgressPercent('starting', 0, 4), 0);
  assert.equal(dubProgressPercent('line_start', 0, 4), 0);
  assert.equal(dubProgressPercent('line_done', 1, 4), 21);
  assert.equal(dubProgressPercent('line_done', 2, 4), 42);
  assert.equal(dubProgressPercent('line_done', 4, 4), 85);
  assert.equal(dubProgressPercent('mixing', 4, 4), 90);
  assert.equal(dubProgressPercent('mastering', 4, 4), 94);
  assert.equal(dubProgressPercent('encoding', 4, 4), 97);
  // Out-of-range inputs clamp and never go backwards past synthesis.
  assert.equal(dubProgressPercent('line_done', 99, 4), 85);
  assert.equal(dubProgressPercent('line_done', 1, 0), 0);
});

test('queueProgressPercent counts completed chapters and checkpoint stages honestly', () => {
  assert.equal(queueProgressPercent('synthesizing', 0, 4), 0);
  assert.equal(queueProgressPercent('saving', 0, 4), 13);
  assert.equal(queueProgressPercent('checkpointing', 0, 4), 21);
  assert.equal(queueProgressPercent('synthesizing', 1, 4), 25);
  assert.equal(queueProgressPercent('synthesizing', 4, 4), 100);
  assert.equal(queueProgressPercent('synthesizing', 0, 0), 0);
});

test('timelineProgressPercent separates per-clip progress from master mix phases', () => {
  assert.equal(timelineProgressPercent('clips', 'synthesizing', 0, 3), 0);
  assert.equal(timelineProgressPercent('clips', 'synthesizing', 1, 3), 33);
  assert.equal(timelineProgressPercent('clips', 'synthesizing', 3, 3), 100);
  assert.equal(timelineProgressPercent('master', 'synthesizing', 0, 2), 0);
  assert.equal(timelineProgressPercent('master', 'loading', 1, 2), 43);
  assert.equal(timelineProgressPercent('master', 'synthesizing', 2, 2), 85);
  assert.equal(timelineProgressPercent('master', 'mixing', 2, 2), 92);
  assert.equal(timelineProgressPercent('master', 'encoding', 2, 2), 97);
});
