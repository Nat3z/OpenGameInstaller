import type { LibraryInfo, SearchResult } from '@ogi-sdk/connect';
import { AddonError } from '@ogi-sdk/errors';
import { Effect } from 'effect';
import { ogi } from '@/frontend/lib/core/ogi';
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
 * Runs an addon task through the host and waits for it. The host tracks it as
 * a deferred task, so its progress and logs show in the notifications panel.
 */
export function runTask(
  result: SearchResultWithAddon,
  originalFilePath: string,
  libraryInfo?: LibraryInfo
): Effect.Effect<void, AddonError> {
  const manifest = (result.manifest ?? {}) as Record<string, unknown>;
  const taskName: string | undefined =
    result.downloadType === 'task'
      ? result.taskName
      : typeof manifest.__taskName === 'string'
        ? manifest.__taskName
        : undefined;
  return Effect.gen(function* () {
    if (!taskName)
      return yield* new AddonError({
        message: `${result.name} is not a task`,
        addonName: result.addonSource,
      });
    yield* notify(
      'info',
      'Task started. You can view progress in the Notifications tab.'
    );
    yield* ogi.effect.addons
      .runTask({
        addonId: result.addonSource,
        taskName,
        // plain copies, so svelte state proxies serialize
        manifest: JSON.parse(JSON.stringify(manifest)),
        downloadPath: originalFilePath,
        name: result.name,
        libraryInfo: libraryInfo && JSON.parse(JSON.stringify(libraryInfo)),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AddonError({
              message: cause.message,
              addonName: result.addonSource,
            })
        )
      );
    yield* notify('success', 'Task completed');
  }).pipe(Effect.tapError((error) => notify('error', error.message)));
}

const notify = (type: 'info' | 'success' | 'error', message: string) =>
  Effect.sync(() =>
    createNotification({
      id: Math.random().toString(36).substring(7),
      type,
      message,
    })
  );
