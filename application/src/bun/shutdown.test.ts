import { expect, setSystemTime, test } from 'bun:test';
import { Effect } from 'effect';
import { beginShutdown, withinShutdown } from './shutdown';

test('the stop budget bounds a finalizer that never ends', async () => {
  const now = Date.now();
  // As if the host was asked to stop just under the whole budget ago.
  setSystemTime(now - 24_900);
  Effect.runSync(beginShutdown);
  setSystemTime();
  await Effect.runPromise(
    Effect.scoped(Effect.addFinalizer(() => withinShutdown(Effect.never)))
  );
  expect(Date.now() - now).toBeLessThan(2_000);
});
