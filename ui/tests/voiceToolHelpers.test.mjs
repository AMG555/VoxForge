import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatClipboardError,
  manuscriptManifestFilename,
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
