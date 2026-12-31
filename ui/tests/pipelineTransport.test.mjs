import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.resolve(import.meta.dirname, '..', rel), 'utf8');

test('workflow sync pushes dirty workflows through a bounded concurrent pool', () => {
  const storage = read('src/services/workflowStorage.ts');
  assert.match(storage, /const SYNC_PUSH_CONCURRENCY = 4;/);
  const sync = storage.slice(storage.indexOf('private static async syncFromServerInner'));
  assert.match(sync, /Array\.from\(\{ length: workerCount \}/);
  assert.match(sync, /results\[index\] = await this\.pushWorkflow\(toPush\[index\]\)/);
  assert.ok(
    sync.indexOf('for (const result of results)') > sync.indexOf('await Promise.all('),
    'push results must be tallied in deterministic input order after the pool settles'
  );
});

test('canvas uploads background audio once as an asset with base64 fallbacks', () => {
  const canvas = read('src/components/canvas/PipelineCanvas.tsx');
  const run = canvas.slice(canvas.indexOf('const handleRunPipeline'));
  assert.match(canvas, /backgroundAudioAssetRef/);
  assert.match(run, /api\.uploadPipelineAsset\(/);
  assert.match(run, /assetReusable/);
  assert.match(run, /backgroundAudioAssetId/);
  assert.ok(
    run.indexOf('api.uploadPipelineAsset(') < run.indexOf('api.executePipeline('),
    'asset upload must happen before execute'
  );
  assert.match(
    run,
    /status !== 404[\s\S]*backgroundAudioBase64: backgroundAudioBase64/,
    'a missing cached asset must retry with inline base64'
  );
  assert.match(run, /falling back to inline base64/);
});

test('pipeline API exposes raw asset upload and asset-id execute field', () => {
  const api = read('src/services/api.ts');
  assert.match(api, /\/v1\/pipeline\/assets/);
  assert.match(api, /'Content-Type': 'application\/octet-stream'/);
  assert.match(api, /background_audio_asset_id: options\.backgroundAudioAssetId/);
  assert.match(api, /background_audio_base64: options\.backgroundAudioBase64/);
});
