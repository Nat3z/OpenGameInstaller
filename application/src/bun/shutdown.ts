import { Effect, type Option } from 'effect';

/**
 * The desktop shell kills the host 30s after asking it to stop. What the
 * host waits on while stopping (post-launch hooks, and the running games before
 * them on a signal or on Windows, then game deletions) shares one budget, so
 * the addons, stopped after, are never orphaned.
 */
const BUDGET_MS = 25_000;
let deadline: number | undefined;

/** Starts the budget, once the host is asked to stop. */
export const beginShutdown: Effect.Effect<void> = Effect.sync(() => {
  deadline ??= Date.now() + BUDGET_MS;
});

/**
 * `effect`, bounded by what is left of the budget (all of it before a stop).
 * Interruptible even in a finalizer, where the timeout would otherwise wait
 * for `effect` to end anyway.
 */
export const withinShutdown = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.suspend(() =>
    Effect.timeoutOption(
      Effect.interruptible(effect),
      Math.max(0, (deadline ?? Date.now() + BUDGET_MS) - Date.now())
    )
  );
