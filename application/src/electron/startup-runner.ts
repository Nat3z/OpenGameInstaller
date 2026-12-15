import { formatError, UpdateError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Deferred, Effect, Schedule } from 'effect';
import { app, BrowserWindow, dialog } from 'electron';
import { join } from 'path';
import { getDatabase, profileLocked } from '@/electron/database/index.js';
import { PROFILE_WAIT_MS } from '@/electron/host.js';
import { __dirname as dataDirectory } from '@/electron/manager/manager.paths.js';
import { execute as executeMigrations } from '@/electron/migrations.js';
import type { AppServices } from '@/electron/services/index.js';
import {
  removeCachedAppUpdates,
  resetRestoredAddons,
  restoreBackup,
} from '@/electron/startup.js';
import {
  createDefaultSystemUpdateManager,
  requiresSystemUpdateShutdown,
} from '@/electron/system-updater.js';
import type { UpdaterCallbacks } from '@/electron/updater.js';
import { HOST_EXIT, HOST_EXIT_MESSAGES } from '@/lib/host-exit.js';

const logger = createLogger(LOGGER_PREFIXES.electron);

let splashWindow: BrowserWindow | null = null;

/**
 * Creates and returns a configured splash screen BrowserWindow used during app startup.
 *
 * The window is frameless, non-resizable, always-on-top, and loads the bundled splash HTML; the preload script path is chosen based on development vs production mode.
 *
 * @returns The created splash-screen BrowserWindow
 */
function createSplashWindow(): BrowserWindow {
  const splash = new BrowserWindow({
    width: 300,
    height: 350,
    frame: false,
    resizable: false,
    transparent: false,
    alwaysOnTop: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: true,
      devTools: false,
      preload: join(app.getAppPath(), 'out/preload/splash.mjs'),
    },
  });
  splash.loadURL('file://' + join(app.getAppPath(), 'public', 'splash.html'));
  splash.once('ready-to-show', () => {
    splash.show();
  });
  return splash;
}

/** When set, splash updates are sent to this window (single-window / Steam Deck flow). */
let splashTargetWindow: BrowserWindow | null = null;

/**
 * Updates the splash screen's status message shown to the user.
 *
 * @param text - The status message to display on the splash screen
 * @param subtext - Optional secondary text (e.g., download speed, file name)
 */
function updateSplashStatus(text: string, subtext?: string) {
  logger.sync.info(`[startup] ${text}${subtext ? ` (${subtext})` : ''}`);
  if (splashTargetWindow && !splashTargetWindow.isDestroyed()) {
    splashTargetWindow.webContents.send('splash-status', text, subtext);
  }
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('splash-status', text, subtext);
  }
}

/**
 * Updates the splash screen's progress bar.
 *
 * @param current - Current progress value
 * @param total - Total/maximum progress value
 * @param speed - Optional speed text (e.g., "1.5MB/s")
 */
function updateSplashProgress(current: number, total: number, speed?: string) {
  if (splashTargetWindow && !splashTargetWindow.isDestroyed()) {
    splashTargetWindow.webContents.send(
      'splash-progress',
      current,
      total,
      speed
    );
  }
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('splash-progress', current, total, speed);
  }
}

/**
 * Closes the currently open splash window and clears the internal reference.
 *
 * If no splash window is present or it has already been destroyed, the function does nothing.
 */
export function closeSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    splashWindow = null;
  }
}

export type StartupTasksResult = {
  /** When true, the app is shutting down (installer update or fatal startup error); do not load the main UI. */
  shutdownPending: boolean;
};

/**
 * The tasks run once per shell. A later window (the macOS dock reopening
 * one, a hook-only launch's second hook) gets the first run's result: by
 * then this shell's own host holds the profile, so nothing may restore,
 * migrate or update under it.
 */
let started = false;
const firstRun: Deferred.Deferred<StartupTasksResult> = Effect.runSync(
  Deferred.make<StartupTasksResult>()
);

/**
 * Runs all pre-launch startup tasks with splash screen feedback.
 * This includes restoring backups, running migrations, checking for updates, etc.
 *
 * When mainWindow is passed (single-window / Steam Deck Game Mode flow), splash
 * status is sent to that window only; no separate splash window is created.
 * This keeps one window so Steam focuses the same window throughout.
 *
 * Runs once per shell process (see `firstRun`).
 *
 * @param mainWindow - Optional. When provided, use this window for splash UI instead of creating a separate splash window.
 */
export function runStartupTasks(
  mainWindow?: BrowserWindow | null,
  /** False for `--headless`: progress goes to the log, not a splash window. */
  showSplash = true
): Effect.Effect<StartupTasksResult, never, AppServices> {
  if (started) return Deferred.await(firstRun);
  started = true;
  let shutdownPending = false;

  return Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (!showSplash) return;
          if (mainWindow && !mainWindow.isDestroyed()) {
            splashTargetWindow = mainWindow;
          } else {
            // Legacy: separate splash window (e.g. if run without main window)
            splashWindow = createSplashWindow();
          }
        }),
        () =>
          Effect.sync(() => {
            if (!shutdownPending) {
              splashTargetWindow = null;
              // Ensure splash window is closed if it was created
              closeSplashWindow();
            }
          })
      );

      // A host left by a crashed shell still holds the profile while it
      // stops; nothing below may touch the profile until it lets go. A probe
      // that can't run (no driver) leaves it to the host's own check.
      const locked = Effect.sync(() => {
        try {
          return profileLocked();
        } catch {
          return false;
        }
      });
      if (yield* locked) {
        updateSplashStatus('Waiting for the previous session to close...');
        const free = yield* locked.pipe(
          Effect.repeat({
            schedule: Schedule.spaced('500 millis'),
            while: (still) => still,
          }),
          Effect.timeoutOption(PROFILE_WAIT_MS)
        );
        if (free._tag === 'None')
          return yield* new UpdateError({
            message: HOST_EXIT_MESSAGES[HOST_EXIT.profileLocked],
          });
      }

      // Restore backup if it exists
      updateSplashStatus('Restoring backup...');
      const backupResult = yield* Effect.tryPromise({
        try: () =>
          restoreBackup((file, current, total) => {
            updateSplashStatus(
              'Restoring backup',
              `${file} (${current}/${total})`
            );
            updateSplashProgress(current, total, '');
          }),
        catch: (cause) =>
          new UpdateError({
            message: `Failed to restore startup backup: ${formatError(cause)}`,
            cause,
          }),
      });

      // Opened explicitly so a broken native module, unwritable data dir, or
      // corrupt file fails startup with a reason instead of a fiber defect.
      updateSplashStatus('Opening database...');
      yield* Effect.try({
        try: () => getDatabase(),
        catch: (cause) =>
          new UpdateError({
            message: `Failed to open the database in ${dataDirectory}: ${formatError(cause)}`,
            cause,
          }),
      });

      // Run any migrations if necessary
      updateSplashStatus('Running migrations...');
      yield* executeMigrations().pipe(
        Effect.mapError(
          (cause) =>
            new UpdateError({
              message: `Failed to run startup migrations: ${cause.message}`,
              cause,
            })
        )
      );

      // Remove cached app updates
      updateSplashStatus('Cleaning up...');
      yield* Effect.tryPromise({
        try: () => removeCachedAppUpdates(),
        catch: (cause) =>
          new UpdateError({
            message: `Failed to remove cached app updates: ${formatError(cause)}`,
            cause,
          }),
      }).pipe(
        Effect.catchAll((error) =>
          logger.error('[chore] Failed to remove cached app updates', error)
        )
      );

      // node_modules were skipped during backup, so addons set up again.
      if (backupResult.needsAddonReinstall) resetRestoredAddons();

      // Dedicated online system update task (installer/setup, UMU, and future system updaters)
      updateSplashStatus('Checking for system updates...');
      const updaterCallbacks: UpdaterCallbacks = {
        onStatus: (text: string, subtext?: string) => {
          updateSplashStatus(text, subtext);
        },
        onProgress: (current: number, total: number, speed: string) => {
          updateSplashProgress(current, total, speed);
        },
      };
      const updateResults =
        yield* createDefaultSystemUpdateManager().updateOnlineSystem(
          updaterCallbacks
        );

      shutdownPending = requiresSystemUpdateShutdown(updateResults);

      // Final status before main window loads (skip when installer update will exit)
      if (!shutdownPending) {
        updateSplashStatus('Starting application...');
      }

      return { shutdownPending };
    })
  ).pipe(
    Effect.catchTag('UpdateError', (error) =>
      reportFatalStartupError(error, showSplash)
    ),
    Effect.onExit((exit) => Deferred.done(firstRun, exit))
  );
}

/**
 * A failed startup step leaves the app unusable, so tell the user why and quit
 * rather than leaving them on the splash screen. Headless only logs: nobody
 * is there to dismiss a dialog.
 */
function reportFatalStartupError(
  error: UpdateError,
  showDialog: boolean
): Effect.Effect<StartupTasksResult> {
  return Effect.gen(function* () {
    yield* logger.error('[startup] Fatal startup error', error);
    if (showDialog)
      dialog.showErrorBox(
        'OpenGameInstaller failed to start',
        `${error.message}\n\nThe app will now close. Check the logs for details.`
      );
    // A failed start must not look like a clean exit to whatever ran us.
    process.exitCode = 1;
    app.quit();
    return { shutdownPending: true };
  });
}
