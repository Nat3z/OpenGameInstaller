import { expect, test } from 'bun:test';
import { cachedAppUpdates } from './update-cache';

test('only versioned update caches are offered for cleanup', () => {
  expect(
    cachedAppUpdates([
      'ogi-live',
      'ogi-update-backup',
      'ogi-2.1.0-cache',
      'ogi-1.9.0-cache',
      'ogi-dev-cache',
      'ogi-setup.exe',
    ])
  ).toEqual(['ogi-1.9.0-cache', 'ogi-2.1.0-cache']);
});
