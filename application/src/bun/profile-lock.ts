import { Database as Sqlite } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { Data, Effect } from 'effect';

/** `held`: another live host has the profile; otherwise it can't be locked at all. */
export class ProfileLockError extends Data.TaggedError('ProfileLockError')<{
  readonly held: boolean;
  readonly message: string;
}> {}

const lockError = (cause: unknown): ProfileLockError => {
  const { code, message } = cause as { code?: string; message?: string };
  const held = code?.startsWith('SQLITE_BUSY') ?? false;
  return new ProfileLockError({
    held,
    message: held
      ? 'This profile belongs to another host. Choose a separate OGI_DIRECTORY.'
      : `Could not lock the profile: ${message ?? String(cause)}`,
  });
};

/**
 * Holds the profile for this process. An exclusive SQLite lock on `host.lock`
 * is released by the kernel when the process dies (even on kill -9), so there
 * is no stale-pid check to race.
 */
export const lockProfile = (directory: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const lock = new Sqlite(join(directory, 'host.lock'));
        try {
          lock.exec(
            'PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE'
          );
        } catch (cause) {
          lock.close();
          throw cause;
        }
        return lock;
      },
      catch: lockError,
    }),
    (lock) => Effect.sync(() => lock.close())
  );

const inode = (path: string): number | undefined => {
  try {
    return statSync(path).ino;
  } catch {
    return undefined;
  }
};

/**
 * Whether the locked profile has since been deleted or swapped for another
 * (its `host.lock` is gone or a different file). Call after `lockProfile`.
 */
export const profileReplaced = (directory: string): (() => boolean) => {
  const path = join(directory, 'host.lock');
  const owned = inode(path);
  return () => inode(path) !== owned;
};
