import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import '@/electron/lib/source-maps.js';
import { formatError } from '@ogi-sdk/errors';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  shell,
} from 'electron';
import { join } from 'path';
import { closeDatabase, getOpenDatabase } from '@/electron/database/index.js';
import {
  type HostFatal,
  hostClient,
  PROFILE_WAIT_MS,
  STARTUP_TIMEOUT_MS,
  startHost,
  stopHost,
  waitForHost,
} from '@/electron/host.js';
import {
  isGamescopeSession,
  tagWindowForGamescope,
} from '@/electron/lib/gamescope.js';
import {
  isQuitHeld,
  setQuitHold,
  waitForQuitRelease,
} from '@/electron/lib/quit-hold.js';
import {
  flushRendererEvents,
  publishShellEvent,
  trackRendererWindow,
} from '@/electron/lib/renderer-events.js';
import {
  applyForwardedEnvironment,
  createSingleInstanceData,
  getForwardedArgv,
  type LaunchForwardPayload,
  type LaunchHookArgs,
  parseGameIdArg,
  parseLaunchHookArgs,
  parseLaunchRequestFromArgv,
  parseWrapperAfterSeparator,
} from '@/electron/lib/single-instance-launch.js';
import { __dirname, isDev } from '@/electron/manager/manager.paths.js';
import { createElectronRouter } from '@/electron/rpc/router.js';
import { registerElectronRpcHandlers } from '@/electron/rpc/server.js';
import {
  disposeElectronRuntime,
  runElectronEffect,
} from '@/electron/runtime.js';
import { startupEnvironmentReady } from '@/electron/startup.js';
import {
  closeSplashWindow,
  runStartupTasks,
} from '@/electron/startup-runner.js';
import { HOST_EXIT_MESSAGES } from '@/lib/host-exit.js';

const logger = createLogger(LOGGER_PREFIXES.electron);

/** Renderer flags every launch carries, from the cli args. */
function launchParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (hookArgs?.skipOOBE) params.set('skipOOBE', 'true');
  if (hookArgs?.noAddonServer) params.set('noServer', 'true');
  return params;
}

/**
 * Handle launch hooks (pre/post) for games
 * This runs addon events without actually launching the game
 * Used for save backup/restore and other addon-managed tasks
 */
async function handleLaunchHooks(
  gameId: number,
  hookType: 'pre' | 'post'
): Promise<void> {
  logger.sync.info(
    `[launch-hooks] Running ${hookType}-launch hooks for game ${gameId}`
  );

  // Create main window to show the launch screen
  createWindow({ gameLaunchMode: true });

  if (mainWindow) {
    registerMainHandlers(mainWindow);
    const startupResult = await runElectronEffect(runStartupTasks(mainWindow));
    if (startupResult.shutdownPending) {
      shutdownAfterStartup(mainWindow);
      return;
    }
    if (!(await startAddonRuntime(mainWindow))) return;

    // Load the main app with game ID and hook flags
    const baseUrl = isDev()
      ? `http://localhost:8080`
      : `file://${join(app.getAppPath(), 'out', 'renderer', 'index.html')}`;

    // Add flags to indicate this is a hook-only launch
    const launchUrl = `${baseUrl}?launchGameId=${gameId}&hookType=${hookType}&noLaunch=true&${launchParams()}`;

    await mainWindow.loadURL(launchUrl);

    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
      onMainAppReady();
    });
  }
}

/**
 * Launch a game directly by ID (used from Steam shortcuts)
 * Now integrated into the main Svelte UI via query parameters
 */
async function launchGameById(gameId: number, wrapperCommand?: string | null) {
  logger.sync.info(
    `[launch] Steam shortcut launch detected for game ${gameId}, loading into main UI`
  );

  // Single window: create main window and pass game ID via query param
  createWindow({ gameLaunchMode: true });

  if (mainWindow) {
    registerMainHandlers(mainWindow);
    // Run startup tasks first
    const startupResult = await runElectronEffect(runStartupTasks(mainWindow));
    if (startupResult.shutdownPending) {
      shutdownAfterStartup(mainWindow);
      return;
    }
    if (!(await startAddonRuntime(mainWindow))) return;

    // Load the main app with the game ID in the query params
    // The Svelte frontend will detect this and show the GameLaunchOverlay
    const baseUrl = isDev()
      ? `http://localhost:8080`
      : `file://${join(app.getAppPath(), 'out', 'renderer', 'index.html')}`;

    logger.sync.info('Direct wrapper command: ' + wrapperCommand);

    const wrapperQuery = wrapperCommand
      ? `&wrapperCommand=${encodeURIComponent(wrapperCommand)}`
      : '';
    const launchUrl = `${baseUrl}?launchGameId=${gameId}${wrapperQuery}&${launchParams()}`;

    await mainWindow.loadURL(launchUrl);

    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
      onMainAppReady();
    });
  }
}

// Embedded gamescope only shows XWayland windows it can classify, so pin
// Chromium to X11 there; must run before app 'ready' to take effect.
// (ozone-platform-hint was removed in Electron 40 — use ozone-platform.)
if (isGamescopeSession()) {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
}

logger.sync.info('Running in directory: ' + __dirname);

// disable hardware acceleration on windows to prevent rendering glitches
if (process.platform === 'win32') {
  app.disableHardwareAcceleration();
}

/* Sync IPC for initial theme: must be registered before renderer loads to avoid
   flash. Reads the database directly because it runs before the window exists
   and Electron requires a synchronous return value. Never opens it: before
   startup has (backup restore must run first) this falls back to light. */
ipcMain.on('get-initial-theme', (event) => {
  try {
    event.returnValue = getOpenDatabase()?.getSettings().theme ?? 'light';
  } catch {
    event.returnValue = 'light';
  }
});

/* Sync IPC used by renderer during load; must be registered before any window loads */
ipcMain.on('is-dev', (event) => {
  event.returnValue = isDev();
});
ipcMain.on('get-version', (event) => {
  event.returnValue = app.getVersion();
});
// The renderer attached its app-event listener; replay what startup queued.
ipcMain.on('app-events-ready', () => flushRendererEvents());

let mainWindow: BrowserWindow | null;

// Flag to ensure process-wide listeners are registered only once
let listenersRegistered = false;

/**
 * Single-window flow for Steam Deck / Game Mode: one BrowserWindow shows splash first, then the main app.
 * This avoids Steam focusing a separate splash window and leaving the main window black.
 */

const ogiDebug = () => (process.env.OGI_DEBUG ?? 'false') === 'true';

/**
 * Runs when the main app page has finished loading in the main window (second ready-to-show).
 */
let handlersRegistered = false;

function registerMainHandlers(win: BrowserWindow) {
  if (handlersRegistered) return;
  handlersRegistered = true;

  registerElectronRpcHandlers(createElectronRouter(win));
}

/** A host that cannot start (locked profile, say) ends the app with a reason. */
function hostFailed({ code }: HostFatal): void {
  const message = HOST_EXIT_MESSAGES[code];
  logger.sync.error(`[host] ${message} (exit code ${code})`);
  process.exitCode = code;
  if (!isHeadless())
    dialog.showErrorBox('OpenGameInstaller could not start', message);
  app.quit();
}

/** As long as the supervisor gives a start: a held profile, then a slow host. */
const HOST_READY_TIMEOUT_MS = PROFILE_WAIT_MS + STARTUP_TIMEOUT_MS;

/**
 * The Bun host owns addons and the protocol; `win` keeps its splash until it
 * is ready. False when the window closed or the app began quitting meanwhile
 * (a host that cannot start quits it), so there is nothing left to load.
 */
async function startAddonRuntime(win: BrowserWindow | null): Promise<boolean> {
  startHost(hostFailed);
  const ready = await waitForHost(HOST_READY_TIMEOUT_MS);
  if (!win || win.isDestroyed() || shutdownState !== 'idle') return false;
  if (!ready) logger.sync.error('[host] The Bun host did not start in time');
  return true;
}

async function onMainAppReady() {
  closeSplashWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;

  // Register process-wide listeners only once
  if (!listenersRegistered) {
    listenersRegistered = true;

    app.on('browser-window-focus', function () {
      globalShortcut.register('CommandOrControl+R', () => {
        logger.sync.info('CommandOrControl+R is pressed: Shortcut Disabled');
      });
      globalShortcut.register('F5', () => {
        logger.sync.info('F5 is pressed: Shortcut Disabled');
      });
    });

    app.on('browser-window-blur', function () {
      globalShortcut.unregister('CommandOrControl+R');
      globalShortcut.unregister('F5');
    });
  }

  logger.sync.info('showing window');
  mainWindow?.show();
  mainWindow?.focus();

  if (ogiDebug()) {
    mainWindow?.webContents?.openDevTools();
  }
  mainWindow?.webContents?.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  mainWindow?.webContents?.on('devtools-opened', () => {
    if (!isDev() && !ogiDebug()) mainWindow?.webContents?.closeDevTools();
  });
}

/**
 * Creates the main BrowserWindow, loads splash first, then caller loads the app and registers onMainAppReady.
 * Single-window flow so Steam Deck / Game Mode keeps focus on the same window.
 */
function createWindow(options: { gameLaunchMode?: boolean } = {}) {
  const gameLaunchMode = options.gameLaunchMode === true;

  mainWindow = new BrowserWindow({
    width: gameLaunchMode ? 1280 : 1000,
    height: gameLaunchMode ? 720 : 700,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: true,
      devTools: ogiDebug() || isDev(),
      preload: join(app.getAppPath(), 'out/preload/index.mjs'),
    },
    title: 'OpenGameInstaller',
    fullscreen: gameLaunchMode,
    fullscreenable: gameLaunchMode,
    resizable: gameLaunchMode,
    icon: join(app.getAppPath(), 'public/favicon.ico'),
    autoHideMenuBar: true,
    show: false,
  });

  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(navigationUrl);
    } catch {
      event.preventDefault();
      logger.sync.error('Blocked navigation to malformed URL:', navigationUrl);
      return;
    }

    if (
      parsedUrl.origin !== 'http://localhost:8080' &&
      parsedUrl.protocol !== 'file:'
    ) {
      event.preventDefault();
      logger.sync.warn(`Blocked navigation to: ${navigationUrl}`);
    }
  });

  if (!isDev() && !ogiDebug()) mainWindow.removeMenu();

  app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');

  // Load splash first so there is only one window (fixes Steam Deck Game Mode black screen)
  mainWindow.loadURL(
    'file://' + join(app.getAppPath(), 'public', 'splash.html')
  );

  trackRendererWindow(mainWindow);
  mainWindow.on('closed', function () {
    mainWindow = null;
  });

  // renderer messages already include the prefix and level, so forward as-is
  mainWindow.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') console.error(message);
    else if (level === 'warning') console.warn(message);
    else console.log(message);
  });

  // First ready-to-show: splash is ready; show window so user sees loading
  mainWindow.once('ready-to-show', () => {
    if (gameLaunchMode && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setResizable(true);
      mainWindow.setFullScreen(true);
    }
    mainWindow?.show();
    // Game Mode won't display an untagged Chromium window; tag after show so
    // the X11 window exists.
    if (mainWindow) void tagWindowForGamescope(mainWindow);
  });
}

async function startAppFlow(win: BrowserWindow) {
  // Run startup tasks; splash updates go to the main window
  let shutdownPending = false;
  if (win && !win.isDestroyed()) {
    const startupResult = await runElectronEffect(runStartupTasks(win));
    shutdownPending = startupResult.shutdownPending;
  }

  if (shutdownPending) {
    shutdownAfterStartup(win);
    return;
  }

  if (!(await startAddonRuntime(win))) return;

  // Load the main app into the same window (replaces splash)
  if (win && !win.isDestroyed()) {
    const params = launchParams();
    if (isDev()) {
      win.loadURL(`http://localhost:8080/?${params}`);
      logger.sync.info('Running in development');
    } else {
      win.loadURL(
        'file://' +
          join(app.getAppPath(), 'out', 'renderer', 'index.html') +
          `?${params}`
      );
    }
    win.once('ready-to-show', onMainAppReady);
  }
}

/** `--headless`: the backend without a window, driven over the protocol. */
const isHeadless = (): boolean => process.argv.includes('--headless');

/**
 * Starts everything a protocol client needs (database, migrations, addons,
 * the /client socket) and no window. Startup progress goes to the log; quit
 * with SIGTERM / SIGINT, which Electron turns into app.quit().
 */
async function startHeadless(): Promise<void> {
  logger.sync.info('[headless] Starting without a window');
  hookArgs = parseLaunchHookArgs();
  const startup = await runElectronEffect(runStartupTasks(null, false));
  if (startup.shutdownPending) {
    app.quit();
    return;
  }
  // The Bun host serves the protocol; headless only keeps it running.
  startHost(hostFailed);
  if (!(await waitForHost(HOST_READY_TIMEOUT_MS))) {
    process.exitCode ??= 1;
    app.quit();
    return;
  }
  logger.sync.info(
    '[headless] Ready; client.json written to the data directory'
  );
}

function shutdownAfterStartup(win: BrowserWindow): void {
  if (!win.isDestroyed()) {
    win.close();
    return;
  }
  app.quit();
}

function focusMainWindow(): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();
  return true;
}

/** Forwards a second instance's launch to the host, which runs the hooks. */
async function handleRemoteLaunchRequest(
  payload: LaunchForwardPayload
): Promise<{ success: boolean; error?: string }> {
  logger.sync.info(
    `[single-instance] Remote launch requested for game ${payload.gameId}`
  );
  focusMainWindow();
  const library = hostClient().library;
  try {
    if (payload.noLaunch) {
      if (!payload.runPre && !payload.runPost)
        return {
          success: false,
          error: 'No hook stage specified for no-launch request',
        };
      if (payload.runPre)
        await library.hooks({ appID: payload.gameId, stage: 'pre' });
      if (payload.runPost)
        await library.hooks({ appID: payload.gameId, stage: 'post' });
      return { success: true };
    }
    const wrapper = payload.wrapperCommand?.trim() || undefined;
    // The window shows the game as launching until the host reports it.
    publishShellEvent({ _tag: 'GameLaunchRequested', appID: payload.gameId });
    // Steam runs a wrapped game in front; the window steps aside once it
    // has started (pre hooks may prompt here first) until it exits. Watched
    // before launching so a quick start or exit is never missed.
    const shown = wrapper ? stepAsideWhileRunning(payload.gameId) : undefined;
    await library
      .launch({ appID: payload.gameId, wrapper, env: payload.launchEnv })
      .catch((error: unknown) => {
        shown?.();
        throw error;
      });
    return { success: true };
  } catch (error) {
    if (!payload.noLaunch)
      publishShellEvent({ _tag: 'GameLaunchFailed', appID: payload.gameId });
    return { success: false, error: formatError(error) };
  }
}

/**
 * Hides the window once `appID` has started and brings it back when it
 * exits; the result brings it back early. A prompt (a post hook's form, an
 * addon asking for input) shows it meanwhile.
 */
function stepAsideWhileRunning(appID: number): () => void {
  let done = false;
  const show = () => {
    if (done) return;
    done = true;
    stopLibrary();
    stopPrompts();
    focusMainWindow();
  };
  // A later snapshot is a reconnect: the host may have lost the session.
  let snapshots = 0;
  const { library, prompts } = hostClient();
  const stopLibrary = library.watch((event) => {
    if (event._tag === 'Update') {
      const change = event.value;
      if (change._tag === 'Exited' && change.appID === appID) show();
      else if (
        change._tag === 'Launched' &&
        change.appID === appID &&
        !done &&
        mainWindow &&
        !mainWindow.isDestroyed()
      )
        mainWindow.hide();
    } else if (++snapshots > 1)
      library.running().then((running) => {
        if (!running.includes(appID)) show();
      }, show);
  });
  const stopPrompts = prompts.watch((event) => {
    const opened =
      event._tag === 'Snapshot'
        ? event.value.length > 0
        : event.value._tag === 'Opened';
    if (opened && !done) focusMainWindow();
  });
  return show;
}

// the lock is scoped to userData, so a separate data directory (e.g. `ogi dev`)
// gets its own instead of quitting into an installed OpenGameInstaller
if (process.env.OGI_DIRECTORY)
  app.setPath('userData', join(process.env.OGI_DIRECTORY, 'electron'));
const gotTheLock = app.requestSingleInstanceLock(createSingleInstanceData());

if (!gotTheLock) {
  app.quit();
} else {
  app.on(
    'second-instance',
    (_event, commandLine, _workingDirectory, additionalData) => {
      logger.sync.info('[single-instance] Second instance detected');
      const argv = getForwardedArgv(commandLine, additionalData);

      // Too late for this instance, which may be windowless while the host
      // finishes post hooks: the request gets a new one once it has quit.
      if (shutdownState !== 'idle') {
        reopen = { args: argv.slice(1), data: additionalData };
        return;
      }

      const launchPayload = parseLaunchRequestFromArgv(argv, additionalData);
      if (launchPayload) {
        void handleRemoteLaunchRequest(launchPayload)
          .then((result) => {
            if (!result.success) {
              logger.sync.error(
                `[single-instance] Launch failed for game ${launchPayload.gameId}: ${result.error ?? 'Unknown error'}`
              );
            }
          })
          .catch((error: unknown) => {
            focusMainWindow();
            logger.sync.error(
              `[single-instance] Launch failed for game ${launchPayload.gameId}:`,
              error
            );
          });
        return;
      }

      focusMainWindow();
    }
  );
}

let hookArgs: LaunchHookArgs | undefined = undefined;

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.on('ready', async () => {
  if (!gotTheLock) {
    return;
  }

  await startupEnvironmentReady;
  hookArgs = parseLaunchHookArgs();

  if (isHeadless()) {
    // A startup failure quits through the normal cleanup, stopping the host.
    await startHeadless().catch((error) => {
      logger.sync.error('[headless] Startup failed', error);
      process.exitCode = 1;
      app.quit();
    });
    return;
  }

  // Check if we're launching a specific game (--game-id flag from Steam)
  const gameIdToLaunch = parseGameIdArg();
  const wrapperCommand = parseWrapperAfterSeparator();
  if (gameIdToLaunch !== null) {
    logger.sync.info(
      `[app] Steam shortcut launch detected for game ${gameIdToLaunch}`
    );

    if (wrapperCommand) {
      logger.sync.info(
        `[app] Wrapper launch detected for game ${gameIdToLaunch}: ${wrapperCommand}`
      );
      await launchGameById(gameIdToLaunch, wrapperCommand);
      return;
    }

    // Check if this is a hook-only launch (--no-launch with --pre or --post)
    if (hookArgs.noLaunch && (hookArgs.runPre || hookArgs.runPost)) {
      if (hookArgs.runPre && hookArgs.runPost) {
        logger.sync.info(
          `[app] Hook-only launch detected (pre+post), running both hooks for game ${gameIdToLaunch}`
        );
        await handleLaunchHooks(gameIdToLaunch, 'pre');
        await handleLaunchHooks(gameIdToLaunch, 'post');
      } else {
        const hookType = hookArgs.runPre ? 'pre' : 'post';
        logger.sync.info(
          `[app] Hook-only launch detected (${hookType}-launch), running hooks for game ${gameIdToLaunch}`
        );
        await handleLaunchHooks(gameIdToLaunch, hookType);
      }
      return;
    }

    await launchGameById(gameIdToLaunch);
    return;
  }

  // Single window: create it and show splash first so Steam Deck / Game Mode keeps focus
  createWindow();

  if (mainWindow) {
    registerMainHandlers(mainWindow);
    await startAppFlow(mainWindow);
  }
});

// Quit when all windows are closed. No renderer is left to finish a held
// launch flow, so drop the hold rather than waiting it out.
app.on('window-all-closed', () => {
  // Headless has no windows to close; it quits on SIGTERM / SIGINT.
  if (!gotTheLock || process.platform === 'darwin' || isHeadless()) return;
  setQuitHold(false);
  app.quit();
});

// Cap on how long a launch flow may delay quitting; Steam force-kills the
// session eventually anyway.
const QUIT_HOLD_TIMEOUT_MS = 30_000;
let shutdownState: 'idle' | 'running' | 'done' = 'idle';
/**
 * The last instance opened while this one was quitting. `args` are as given:
 * they include the app path when unpackaged, which `app.relaunch` needs too.
 * `data` holds its environment.
 */
let reopen: { args: string[]; data: unknown } | undefined;

async function shutdown(): Promise<void> {
  if (isQuitHeld()) {
    logger.sync.info('[quit] Waiting for the launch flow to finish');
    await waitForQuitRelease(QUIT_HOLD_TIMEOUT_MS);
  }
  // The host finishes post-launch hooks and file deletions before it exits;
  // running games play on, unless a signal is ending them too (or on Windows,
  // where they would die with the host, so it waits for them).
  await stopHost().catch((error) =>
    logger.sync.error('Error stopping the host:', error)
  );
  closeDatabase();
  await disposeElectronRuntime();
}

// Every quit funnels through here: window close, app.quit(), and the
// SIGTERM/SIGINT Electron turns into app.quit() (Steam stopping a game). The
// window stays up so a held launch flow can finish, then the host stops its
// addons so no orphan keeps Steam's game session alive.
app.on('before-quit', (event) => {
  if (!gotTheLock || shutdownState === 'done') return;
  event.preventDefault();
  if (shutdownState === 'running') return;
  shutdownState = 'running';
  void shutdown().finally(() => {
    shutdownState = 'done';
    app.quit();
  });
});

// `app.quit()` exits 0 whatever `process.exitCode` says. Once cleanup is done
// (this fires last), carry a recorded failure (headless startup) to the OS.
app.on('quit', () => {
  if (reopen) {
    // The new process inherits this one's environment.
    applyForwardedEnvironment(reopen.data);
    app.relaunch({
      args: reopen.args,
      // The AppImage itself: its mounted executable is gone once this exits.
      execPath: process.env.APPIMAGE ?? process.execPath,
    });
  }
  const code = Number(process.exitCode ?? 0);
  if (code !== 0) app.exit(code);
});

app.on('activate', async function () {
  if (!gotTheLock) {
    return;
  }

  // On macOS it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (mainWindow === null) {
    createWindow();
    if (mainWindow) await startAppFlow(mainWindow);
  }
});
