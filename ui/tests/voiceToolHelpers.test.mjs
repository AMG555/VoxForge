import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatClipboardError,
  manuscriptManifestFilename,
  personaFilename,
  sanitizeDownloadName,
  takeDownloadFilename,
  voiceOutputFilename,
} from '../src/utils/voiceToolHelpers.ts';

test('formatClipboardError avoids duplicated trailing punctuation', () => {
  assert.equal(
    formatClipboardError(
      new Error('Write permission denied.'),
      'Clipboard API unavailable',
      'Use Export instead.'
    ),
    'Copy failed: Write permission denied. Use Export instead.'
  );
  assert.equal(
    formatClipboardError(
      new Error('Permission denied...'),
      'Clipboard API unavailable',
      'Select the text manually.'
    ),
    'Copy failed: Permission denied. Select the text manually.'
  );
  assert.equal(
    formatClipboardError(
      undefined,
      'Clipboard API unavailable in this context',
      'Use Export instead.'
    ),
    'Copy failed: Clipboard API unavailable in this context. Use Export instead.'
  );
  assert.equal(
    formatClipboardError(
      '  ',
      'Clipboard API unavailable',
      'Select and copy manually.'
    ),
    'Copy failed: Clipboard API unavailable. Select and copy manually.'
  );
});

test('manuscriptManifestFilename sanitizes titles and falls back safely', () => {
  assert.equal(
    manuscriptManifestFilename('The Chrono Engine'),
    'the-chrono-engine-manifest.json'
  );
  assert.equal(
    manuscriptManifestFilename('  Chapter 1: Café & Echo!!  '),
    'chapter-1-caf-echo-manifest.json'
  );
  assert.equal(
    manuscriptManifestFilename('///'),
    'voxforge-manuscript-manifest.json'
  );
  assert.equal(
    manuscriptManifestFilename(''),
    'voxforge-manuscript-manifest.json'
  );
  assert.equal(
    manuscriptManifestFilename('A'.repeat(90)),
    `${'a'.repeat(64)}-manifest.json`
  );
});

test('sanitizeDownloadName strips unsafe characters and handles Windows edge cases', () => {
  assert.equal(sanitizeDownloadName('  My: Voice / Clone?  '), 'My Voice Clone');
  assert.equal(sanitizeDownloadName('...'), '');
  assert.equal(sanitizeDownloadName('CON'), 'CON-voice');
  assert.equal(sanitizeDownloadName('lpt1'), 'lpt1-voice');
  assert.equal(sanitizeDownloadName('Café — മലയാളം'), 'Café — മലയാളം');
  assert.equal(sanitizeDownloadName('A'.repeat(120), 100), 'A'.repeat(100));
  assert.equal(sanitizeDownloadName(undefined), '');
});

test('personaFilename matches the clone display name and falls back to id', () => {
  assert.equal(
    personaFilename('Audit Tone Clone', 'qwen3-cloned-bde25465'),
    'Audit Tone Clone.voxpersona'
  );
  assert.equal(
    personaFilename('  My: Voice / Clone?  ', 'qwen3-cloned-bde25465'),
    'My Voice Clone.voxpersona'
  );
  assert.equal(
    personaFilename('', 'qwen3-cloned-bde25465'),
    'qwen3-cloned-bde25465.voxpersona'
  );
  assert.equal(
    personaFilename('...', 'qwen3-cloned-bde25465'),
    'qwen3-cloned-bde25465.voxpersona'
  );
  assert.equal(personaFilename(null, null), 'voxforge-voice.voxpersona');
});

test('take and main output filenames use display names safely', () => {
  assert.equal(
    takeDownloadFilename(3, 'Audit Tone Clone', 'qwen3-cloned-bde25465'),
    'voxforge_take_3_Audit Tone Clone.wav'
  );
  assert.equal(
    takeDownloadFilename(1, '', 'qwen3-cloned-bde25465'),
    'voxforge_take_1_qwen3-cloned-bde25465.wav'
  );
  assert.equal(voiceOutputFilename('Audit Tone Clone'), 'voxforge-audit-tone-clone.wav');
  assert.equal(voiceOutputFilename('Aria (Neural)'), 'voxforge-aria-neural.wav');
  assert.equal(
    voiceOutputFilename('പുതിയ ശബ്ദം'),
    'voxforge-പുതിയ-ശബ്ദം.wav'
  );
  assert.equal(voiceOutputFilename(''), 'voxforge-output.wav');
});
