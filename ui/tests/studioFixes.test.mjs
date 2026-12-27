import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('audioProcessor preserves native sample rate and supports 16/24/32-bit WAV mastering', async () => {
  const { AudioProcessor } = await import('../src/services/audioProcessor.ts');
  const samples = new Float32Array([0, 0.5, -0.5, 1.0, -1.0]);

  const w16 = AudioProcessor.encodePcmWav(samples, 44100, 16);
  const v16 = new DataView(await w16.arrayBuffer());
  assert.equal(v16.byteLength, 44 + 5 * 2);
  assert.equal(v16.getUint16(20, true), 1); // PCM
  assert.equal(v16.getUint32(24, true), 44100);
  assert.equal(v16.getUint16(34, true), 16);

  const w24 = AudioProcessor.encodePcmWav(samples, 48000, 24);
  const v24 = new DataView(await w24.arrayBuffer());
  assert.equal(v24.byteLength, 44 + 5 * 3);
  assert.equal(v24.getUint16(20, true), 1); // PCM
  assert.equal(v24.getUint32(24, true), 48000);
  assert.equal(v24.getUint16(34, true), 24);

  const w32 = AudioProcessor.encodePcmWav(samples, 44100, 32);
  const v32 = new DataView(await w32.arrayBuffer());
  assert.equal(v32.byteLength, 44 + 5 * 4);
  assert.equal(v32.getUint16(20, true), 3); // IEEE float
  assert.equal(v32.getUint32(24, true), 44100);
  assert.equal(v32.getUint16(34, true), 32);
  assert.equal(v32.getFloat32(44 + 4, true), 0.5);

  const src = fs.readFileSync(path.join(root, 'src/services/audioProcessor.ts'), 'utf8');
  assert.ok(!src.includes('const resampled = this.resampleTo24k(normalized, sampleRate, 24000);'));
});

test('getSidecarBackendCapabilities accurately reflects backend parameter support', async () => {
  const { getSidecarBackendCapabilities } = await import('../src/services/engineMetadata.ts');

  const omni = getSidecarBackendCapabilities('omnivoice');
  assert.equal(omni.supportsSpeed, true);
  assert.equal(omni.supportsInstruct, true);
  assert.equal(omni.supportsNumStep, true);
  assert.equal(omni.numStepMax, 64);

  const vox = getSidecarBackendCapabilities('voxcpm');
  assert.equal(vox.supportsSpeed, false);
  assert.equal(vox.supportsInstruct, false);
  assert.equal(vox.numStepMax, 16);

  const indic = getSidecarBackendCapabilities('indicf5');
  assert.equal(indic.supportsSpeed, false);
  assert.equal(indic.supportsInstruct, false);
  assert.equal(indic.supportsSplitSentences, true);

  const chatter = getSidecarBackendCapabilities('chatterbox');
  assert.equal(chatter.supportsSpeed, false);
  assert.equal(chatter.supportsNumStep, false);

  const qwen3 = getSidecarBackendCapabilities('qwen3_tts');
  assert.equal(qwen3.supportsSpeed, false);
  assert.equal(qwen3.supportsInstruct, false);
  assert.equal(qwen3.supportsNumStep, false);
  assert.equal(qwen3.supportsSplitSentences, true);
});

test('getLicenseChipInfo returns VoiceStudio-style concise commercial badges', async () => {
  const { getLicenseChipInfo } = await import('../src/services/engineMetadata.ts');

  const apache = getLicenseChipInfo('permissive', 'Apache-2.0');
  assert.equal(apache.label, 'Commercial OK');
  assert.equal(apache.tone, 'success');

  const piper = getLicenseChipInfo('permissive', 'MIT repository / per-voice terms');
  assert.equal(piper.label, 'Commercial OK');
  assert.match(piper.detail, /per-voice/i);

  const omni = getLicenseChipInfo('restricted', 'CC-BY-NC (weights) / Apache-2.0 (code)');
  assert.equal(omni.label, 'Non-commercial');
  assert.equal(omni.tone, 'danger');

  const rail = getLicenseChipInfo('restricted', 'OpenRAIL-M (weights) / MIT (sample code)');
  assert.equal(rail.label, 'Check terms');
  assert.equal(rail.tone, 'amber');

  const mirror = getLicenseChipInfo('unknown', 'Unverified community mirror');
  assert.equal(mirror.label, 'Community mirror');
  assert.equal(mirror.tone, 'amber');
});

test('Simple/Studio mode and Studio bugfixes are wired in VoiceLab and Navigation', () => {
  const nav = fs.readFileSync(path.join(root, 'src/components/Navigation.tsx'), 'utf8');
  const lab = fs.readFileSync(path.join(root, 'src/components/voices/VoiceLab.tsx'), 'utf8');
  const cat = fs.readFileSync(path.join(root, 'src/components/catalog/ModelCatalog.tsx'), 'utf8');

  assert.match(nav, /aria-label="Workspace interface mode"/);
  assert.match(nav, /setUiMode\('simple'\)/);
  assert.match(nav, /setUiMode\('studio'\)/);
  assert.match(lab, /applyStudioMastering\(\s*blob,\s*studioConfig,\s*audioPrecision\s*\)/);
  assert.match(lab, /Sound polish skipped/);
  assert.match(lab, /Deterministic seed applies to Studio \/ neural voices\./);
  assert.match(cat, /Accept license/);
});
