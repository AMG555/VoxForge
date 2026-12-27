import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Voice Changer normalizes recordings and uploads to WAV in the browser', () => {
  const processor = read('src/services/audioProcessor.ts');
  const lab = read('src/components/voices/VoiceLab.tsx');

  const start = processor.indexOf('static async normalizeForVoiceConversion');
  assert.ok(start >= 0, 'normalizeForVoiceConversion helper must exist');
  const nextDoc = processor.indexOf('/**', start + 10);
  const body = processor.slice(start, nextDoc > start ? nextDoc : undefined);
  assert.match(body, /decodeAudioData/);
  assert.match(body, /downmixToMono/);
  assert.match(body, /encodePcm16Wav\(samples, sampleRate\)/);
  // Full recording must reach ASR untouched (no cloning pre-processing chain).
  assert.ok(!body.includes('applyHighPassFilter'));
  assert.ok(!body.includes('trimSilence'));
  assert.ok(!body.includes('normalizePeak'));
  assert.ok(!body.includes('resampleTo24k'));

  assert.match(lab, /const prepared = await AudioProcessor\.normalizeForVoiceConversion\(blob\)/);
  const prepareCalls = lab.match(/void prepareStsAudio\(/g) || [];
  assert.ok(prepareCalls.length >= 2, 'recording and file upload must both normalize');
  const uploadStart = lab.indexOf('const handleStsFileUpload');
  const uploadEnd = lab.indexOf('const handleCancelSts', uploadStart);
  const uploadBody = lab.slice(uploadStart, uploadEnd);
  assert.ok(uploadStart >= 0 && uploadEnd > uploadStart);
  assert.ok(!uploadBody.includes('readAsDataURL'), 'upload must not send raw file bytes');
  assert.ok(uploadBody.includes('void prepareStsAudio(file, file.name)'));
});

test('Voice Changer copy, error surface and Edge-TTS consent gate are honest', () => {
  const lab = read('src/components/voices/VoiceLab.tsx');

  assert.ok(!lab.includes('Speech pauses and timing dynamics are preserved.'));
  assert.ok(lab.includes('Audio is transcribed, then re-voiced in the target voice.'));
  assert.ok(lab.includes('Match source pacing (approx.)'));
  assert.ok(!lab.includes('Keep original pacing and breath intervals'));
  assert.ok(!lab.includes('<span className="truncate">{stsError}</span>'));
  assert.ok(lab.includes('break-words whitespace-pre-wrap select-text'));
  assert.match(lab, /selectedVoice\?\.engine_id === 'edge-tts'/);
  assert.ok(lab.includes('edgeCloudActionRef.current = \'sts\''));
  assert.ok(lab.includes('handleConvertVoice({ skipCloudGate: true })'));
  assert.ok(lab.includes('{stsConvertedUrl && ('));
  assert.ok(!lab.includes('{stsConvertedUrl && audioUrl && ('));
});
