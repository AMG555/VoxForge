import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  clearRenderedAudioMemoryCache,
  getCachedRenderedAudio,
  loadRenderedAudio,
  renderedAudioDataFingerprint,
  renderedAudioFingerprint,
  renderedAudioTextFingerprint,
  saveRenderedAudio,
  stableStringify,
} from '../src/services/renderedAudioCache.ts';

test('stableStringify sorts object keys and ignores undefined values', () => {
  assert.equal(
    stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] }, skip: undefined }),
    '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}'
  );
});

test('renderedAudioFingerprint is deterministic and sensitive to input changes', async () => {
  const a = await renderedAudioFingerprint({ kind: 'dub', lines: [{ text: 'Hi' }], speed: 1 });
  const b = await renderedAudioFingerprint({ speed: 1, lines: [{ text: 'Hi' }], kind: 'dub' });
  const changed = await renderedAudioFingerprint({
    kind: 'dub',
    lines: [{ text: 'Hi!' }],
    speed: 1,
  });
  assert.equal(a, b);
  assert.notEqual(a, changed);
});

test('uploaded audio data URLs hash deterministically and change with bytes', async () => {
  const a = await renderedAudioDataFingerprint('data:audio/wav;base64,UklGRg==');
  const b = await renderedAudioDataFingerprint('data:audio/wav;base64,UklGRg==');
  const changed = await renderedAudioDataFingerprint('data:audio/wav;base64,UklGRw==');
  const payloadA = await renderedAudioTextFingerprint('{"kind":"pipeline"}');
  const payloadB = await renderedAudioTextFingerprint('{"kind":"pipeline"}');
  const payloadChanged = await renderedAudioTextFingerprint('{"kind":"pipeline","v":2}');
  assert.equal(a, b);
  assert.notEqual(a, changed);
  assert.equal(payloadA, payloadB);
  assert.notEqual(payloadA, payloadChanged);
});

test('rendered audio cache stores blobs with metadata and isolates keys', async () => {
  clearRenderedAudioMemoryCache();
  const blob = new Blob(['wav-bytes'], { type: 'audio/wav' });
  await saveRenderedAudio('dub:abc', blob, { response: { lines: [] } });
  const hit = getCachedRenderedAudio('dub:abc');
  assert.equal(hit?.blob, blob);
  assert.deepEqual(hit?.meta, { response: { lines: [] } });
  assert.equal(getCachedRenderedAudio('dub:other'), undefined);

  clearRenderedAudioMemoryCache();
  // Without IndexedDB (Node), the cache degrades to memory-only and reports a miss.
  assert.equal(await loadRenderedAudio('dub:abc'), undefined);
});

test('pipeline, dubbing, and audiobook surfaces reuse cached renders', () => {
  const read = (rel) => fs.readFileSync(path.resolve(import.meta.dirname, '..', rel), 'utf8');

  const canvas = read('src/components/canvas/PipelineCanvas.tsx');
  assert.match(canvas, /buildExecutablePipeline/);
  assert.match(canvas, /PIPELINE_CACHE_PREFIX/);
  assert.match(canvas, /loadRenderedAudio\(cacheKey\)/);
  assert.match(canvas, /saveRenderedAudio\(cacheKey, blob/);
  const canvasRun = canvas.slice(canvas.indexOf('const handleRunPipeline'));
  assert.ok(
    canvasRun.indexOf('loadRenderedAudio(cacheKey)') < canvasRun.indexOf('api.executePipeline('),
    'pipeline run must consult cache before calling api.executePipeline'
  );

  const dubbing = read('src/components/studio/DubbingStudio.tsx');
  assert.match(dubbing, /dub:\$\{await renderedAudioFingerprint/);
  assert.match(dubbing, /restoreCachedDub\(cacheKey\)/);
  assert.match(dubbing, /saveRenderedAudio\(cacheKey, blob/);
  const dubRun = dubbing.slice(dubbing.indexOf('const executeRender'));
  assert.ok(
    dubRun.indexOf('restoreCachedDub(cacheKey)') < dubRun.indexOf('api.dubScriptStream('),
    'dubbing must consult cache before calling api.dubScriptStream'
  );

  const audiobooks = read('src/components/studio/AudiobooksStudio.tsx');
  assert.match(audiobooks, /audiobook:\$\{fingerprint\}/);
  assert.match(audiobooks, /hydrateBookAudioFromCache/);
  assert.match(audiobooks, /saveRenderedAudio\(cacheKey, blob/);
  const chapterRun = audiobooks.slice(audiobooks.indexOf('const renderOneChapter'));
  assert.ok(
    chapterRun.indexOf('loadRenderedAudio(cacheKey)') <
      chapterRun.indexOf('api.synthesizeDirectWithMeta('),
    'audiobook chapters must consult cache before calling api.synthesizeDirectWithMeta'
  );
});
