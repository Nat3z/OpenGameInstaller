import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Effect, Schedule } from 'effect';
import { ogi } from '@/frontend/lib/core/ogi';
import { runFrontendEffect } from '@/frontend/lib/core/runtime';
import type { AppState, Settings } from '@/lib/state';
import { DEFAULT_SETTINGS } from '@/lib/state';

const logger = createLogger(LOGGER_PREFIXES.frontend);

// In-memory mirror of the host's persisted state. Loaded once at boot so
// synchronous readers (download services, option views) never wait on it;
// every write goes to the host first and updates the mirror from the reply.

export const settings: Settings = $state({ ...DEFAULT_SETTINGS });
export const appState: AppState = $state({
  installed: false,
  oobeRestartRequired: false,
  lastVersion: null,
});

function assign<A extends object>(target: A, source: A): void {
  Object.assign(target, source);
}

/**
 * Fails after a few attempts, or when the host never answers (calls wait for
 * a connection); callers must not treat the defaults as real.
 */
export function loadPersistedState() {
  return Effect.gen(function* () {
    const [nextSettings, nextAppState] = yield* Effect.all([
      ogi.effect.settings.get(),
      ogi.effect.settings.appState(),
    ]);
    // Readonly arrays on the wire, mutable ones in the mirror.
    assign(settings, nextSettings as Settings);
    assign(appState, nextAppState as AppState);
  }).pipe(
    Effect.retry(Schedule.intersect(Schedule.recurs(3), Schedule.spaced(500))),
    Effect.timeoutFail({
      duration: '45 seconds',
      onTimeout: () => new Error('The OpenGameInstaller host did not answer'),
    }),
    Effect.tapError((error) => logger.error('Failed to load state:', error))
  );
}

export function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  return runFrontendEffect(
    ogi.effect.settings.set(patch).pipe(
      Effect.map((next) => next as Settings),
      Effect.tap((next) => Effect.sync(() => assign(settings, next)))
    )
  );
}

export function updateAppState(patch: Partial<AppState>): Promise<AppState> {
  return runFrontendEffect(
    ogi.effect.settings
      .setAppState(patch)
      .pipe(Effect.tap((next) => Effect.sync(() => assign(appState, next))))
  );
}
