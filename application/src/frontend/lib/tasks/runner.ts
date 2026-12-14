import type { LibraryInfo, SearchResult } from '@ogi-sdk/connect';
import { Effect } from 'effect';
import { createNotification } from '@/frontend/store.svelte';

export type SearchResultWithAddon = SearchResult & {
  addonSource: string;
  addonName: string;
  capsuleImage: string;
  coverImage: string;
  storefront: string;
  isUpdate?: boolean;
  updateVersion?: string;
  clearOldFilesBeforeUpdate?: boolean;
} & (
    | { downloadType: 'task'; taskName: string }
    | { downloadType?: 'torrent' | 'magnet' | 'direct' | 'request' | 'empty' }
  );

/**
 * Addon tasks ran over the addon server's own socket; the host protocol has
 * no task-run call yet, so this reports that instead of hanging.
 */
export function runTask(
  result: SearchResultWithAddon,
  _originalFilePath: string,
  _libraryInfo?: LibraryInfo
): Effect.Effect<void> {
  return Effect.sync(() =>
    createNotification({
      id: Math.random().toString(36).substring(7),
      type: 'error',
      message: `${result.name}: addon tasks are not supported by this host yet.`,
    })
  );
}
