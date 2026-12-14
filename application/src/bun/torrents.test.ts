import { expect, test } from 'bun:test';
import { claimOf } from './torrents';

test('a qBittorrent torrent is adopted only for the same folder', () => {
  const folder = '/dl/Game/';
  // Ours, or the old backend's untagged one in the same folder.
  expect(claimOf({ tags: 'x, ogi', save_path: '/dl/Game' }, folder)).toBe(
    'ours'
  );
  expect(claimOf({ tags: '', save_path: '/dl/Game' }, folder)).toBe('adopt');
  // Anywhere else it is the user's, tagged or not.
  expect(claimOf({ tags: 'ogi', save_path: '/other' }, folder)).toBe(
    'foreign'
  );
  expect(claimOf({ tags: '', save_path: '/other' }, folder)).toBe('foreign');
});
