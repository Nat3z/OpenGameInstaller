import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { lockProfile } from './profile-lock';

let directory: string;
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const tryLock = () =>
  Effect.runPromiseExit(Effect.scoped(lockProfile(directory)));

test('a second host is refused until the first dies, even by SIGKILL', async () => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-lock-'));
  // Another process, since the lock is per process like a real host's.
  const holder = Bun.spawn(
    [
      'bun',
      '-e',
      `import { Effect } from 'effect';
       import { lockProfile } from ${JSON.stringify(join(import.meta.dir, 'profile-lock.ts'))};
       await Effect.runPromise(Effect.scoped(
         lockProfile(${JSON.stringify(directory)}).pipe(
           Effect.zipRight(Effect.sync(() => console.log('locked'))),
           Effect.zipRight(Effect.never)
         )
       ));`,
    ],
    { stdout: 'pipe', cwd: import.meta.dir }
  );
  await holder.stdout.getReader().read();
  expect(Exit.isFailure(await tryLock())).toBe(true);
  holder.kill('SIGKILL');
  await holder.exited;
  expect(Exit.isSuccess(await tryLock())).toBe(true);
});

test('a profile that cannot be locked is not reported as held', async () => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-lock-'));
  mkdirSync(join(directory, 'host.lock'));
  const error = await Effect.runPromise(
    Effect.flip(Effect.scoped(lockProfile(directory)))
  );
  expect(error.held).toBe(false);
});
