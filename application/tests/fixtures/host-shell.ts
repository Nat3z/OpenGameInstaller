import { startHost, stopHost } from '../../src/electron/host.js';

/**
 * A desktop shell reduced to its host supervisor, run by `host.test.ts` in
 * its own process (the supervisor starts once per process). `electron` comes
 * from `host-electron.ts`. Prints the fatal code; stops on a closed stdin.
 */

// Backoff and the startup timeout pass 40 times faster.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((
  callback: (...args: unknown[]) => void,
  delay = 0,
  ...args: unknown[]
) =>
  realSetTimeout(
    callback,
    delay / 40,
    ...args
  )) as typeof globalThis.setTimeout;

startHost(({ code }) => {
  console.log(`fatal ${code}`);
  process.exit(0);
});
process.stdin.once('end', () => void stopHost().then(() => process.exit(0)));
process.stdin.resume();
