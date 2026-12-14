import { Database as Sqlite } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';

/**
 * Holds the profile for this process. An exclusive SQLite lock on `host.lock`
 * is released by the kernel when the process dies (even on kill -9), so there
 * is no stale-pid check to race. Fails when another live host holds it.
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
      catch: () =>
        new Error(
          'This profile belongs to another host. Choose a separate OGI_DIRECTORY.'
        ),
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
