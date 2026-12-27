import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeFavoriteVoiceIds,
  sortVoicesFavoritesFirst,
} from '../src/utils/voiceFavorites.ts';

test('normalizeFavoriteVoiceIds trims, dedupes, and drops invalid entries', () => {
  assert.deepEqual(
    normalizeFavoriteVoiceIds([
      ' en-US-AriaNeural ',
      'en-US-AriaNeural',
      '',
      42,
      null,
      'custom-voice-1',
    ]),
    ['en-US-AriaNeural', 'custom-voice-1']
  );
  assert.deepEqual(normalizeFavoriteVoiceIds('en-US-AriaNeural'), []);
  assert.deepEqual(normalizeFavoriteVoiceIds(null), []);
});

test('sortVoicesFavoritesFirst pins favorites without reordering within groups', () => {
  const voices = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
    { id: 'c', name: 'C' },
    { id: 'd', name: 'D' },
  ];
  assert.deepEqual(
    sortVoicesFavoritesFirst(voices, ['c', 'a']).map((v) => v.id),
    ['a', 'c', 'b', 'd']
  );
  assert.deepEqual(
    sortVoicesFavoritesFirst(voices, []).map((v) => v.id),
    ['a', 'b', 'c', 'd']
  );
  assert.deepEqual(voices.map((v) => v.id), ['a', 'b', 'c', 'd']);
});
