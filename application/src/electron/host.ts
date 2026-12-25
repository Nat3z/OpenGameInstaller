import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Credentials, OGIClient } from '@ogi-sdk/client-kit';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Data, Duration, Effect, Fiber, Schedule } from 'effect';
import { app } from 'electron';
import { parseGameIdArg } from '@/electron/lib/single-instance-launch.js';
import { __dirname as dataDirectory } from '@/electron/manager/manager.paths.js';
import {
  HOST_EXIT,
  type HostExitCode,
  isFatalHostExit,
} from '@/lib/host-exit.js';

const logger = createLogger(LOGGER_PREFIXES.electron);

/**
 * Supervises the Bun host, which owns addons, downloads and the library.
 * Electron is only its desktop shell: it starts the host on the same data
 * directory, restarts it when it crashes and stops it on quit. A host that
 * exits with a fatal code (see `host-exit.ts`), cannot be spawned or never gets
 * ready is not restarted; one that stopped cleanly on its own (code 0) quits
 * the app.
 */

/** The host ended in a way a restart would only repeat. */
export class HostFatal extends Data.TaggedError('HostFatal')<{
  readonly code: HostExitCode;
}> {}

let child: ChildProcess | undefined;
let connection: Credentials | undefined;
let supervisor: Fiber.RuntimeFiber<void, never> | undefined;
let client: OGIClient | undefined;
/** Set once `stopHost` runs: nothing restarts the host after that. */
let stopping = false;

/**
 * What Steam and desktop shortcuts run: the AppImage, else the packaged one
 * next to the data directory, else this executable.
 */
export const ogiExecutable = (): string => {
  if (process.env.APPIMAGE) return process.env.APPIMAGE;
  const packaged = join(dataDirectory, '../../OpenGameInstaller.AppImage');
  return existsSync(packaged) ? packaged : process.execPath;
};

/** Where the renderer and shell connect; undefined while the host starts. */
export const hostConnection = (): Credentials | undefined => connection;

const command = (): [string, string[]] => {
  if (!app.isPackaged)
    return ['bun', [join(app.getAppPath(), 'src', 'bun', 'main.ts')]];
  const name = process.platform === 'win32' ? 'ogi-host.exe' : 'ogi-host';
  return [join(process.resourcesPath, 'host', name), []];
};

/** client.json written by this child, once it listens. */
const readCredentials = (pid: number): Credentials | undefined => {
  const file = join(dataDirectory, 'client.json');
  if (!existsSync(file)) return undefined;
  try {
    const { url, token, hostPid } = JSON.parse(readFileSync(file, 'utf8')) as {
      url: string;
      token: string;
      hostPid: number;
    };
    return hostPid === pid ? { url, token } : undefined;
  } catch {
    return undefined;
  }
};

/** How a host process ended. `ready`: it had published its endpoint. */
type HostExit = { readonly code: number | null; readonly ready: boolean };

/** How long a host may take to publish its endpoint (migrations, slow disks). */
export const STARTUP_TIMEOUT_MS = 120_000;

/** One host process: publishes its endpoint once ready, resolves when it exits. */
const runOnce = Effect.async<HostExit, HostFatal>((resume) => {
  const [executable, args] = command();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OGI_DIRECTORY: dataDirectory,
    // Shortcuts the host writes must launch the desktop app, not the host.
    OGI_EXECUTABLE: ogiExecutable(),
    // The host stops once its stdin closes: on `stopProcess`, or when this
    // shell dies and the OS closes the pipe.
    OGI_SHELL_PIPE: '1',
  };
  // Addons see a Steam `--game-id` launch as one (`launchMode`).
  if (parseGameIdArg() !== null) env.OGI_GAME_LAUNCH = '1';
  else delete env.OGI_GAME_LAUNCH;
  if (app.isPackaged)
    env.OGI_MIGRATIONS = join(process.resourcesPath, 'drizzle');
  let proc: ChildProcess;
  try {
    proc = spawn(executable, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    // Launch errors other than a few like ENOENT throw (ETXTBSY, say) instead
    // of reaching the `error` event below.
    logger.sync.error('[host] Could not launch', error);
    return resume(Effect.fail(new HostFatal({ code: HOST_EXIT.unlaunchable })));
  }
  child = proc;
  // Ending stdin of a host that just died must not crash the shell.
  proc.stdin?.on('error', () => {});
  proc.stdout?.on('data', (data) =>
    logger.sync.info(`[host] ${String(data).trimEnd()}`)
  );
  proc.stderr?.on('data', (data) =>
    logger.sync.warn(`[host] ${String(data).trimEnd()}`)
  );

  const checkReady = (): boolean => {
    if (!connection && proc.pid) connection = readCredentials(proc.pid);
    return connection !== undefined;
  };
  const poll = setInterval(checkReady, 100);
  const timeout = setTimeout(() => {
    if (checkReady()) return;
    logger.sync.error(
      `[host] No client.json after ${STARTUP_TIMEOUT_MS / 1000}s; killing it`
    );
    done();
    // A starting host only acts on a closed stdin once it is ready.
    proc.kill('SIGKILL');
    resume(Effect.fail(new HostFatal({ code: HOST_EXIT.hung })));
  }, STARTUP_TIMEOUT_MS);
  const done = () => {
    clearInterval(poll);
    clearTimeout(timeout);
    connection = undefined;
    if (child === proc) child = undefined;
  };
  proc.once('error', (error: NodeJS.ErrnoException) => {
    logger.sync.error('[host] Process error', error);
    const ready = checkReady();
    done();
    // A missing or non-executable host would only fail the same way again.
    resume(
      error.code === 'ENOENT' || error.code === 'EACCES'
        ? Effect.fail(new HostFatal({ code: HOST_EXIT.unlaunchable }))
        : Effect.succeed({ code: null, ready })
    );
  });
  proc.once('exit', (code) => {
    // It may have become ready since the last poll.
    const ready = checkReady();
    done();
    resume(
      // A missing loader or invalid executable can exit before spawn reports an error.
      code === 127 && !ready
        ? Effect.fail(new HostFatal({ code: HOST_EXIT.unlaunchable }))
        : Effect.succeed({ code, ready })
    );
  });
  return Effect.sync(() => {
    clearTimeout(timeout);
    stopProcess(proc);
  });
});

/** How long a host left by a crashed shell may hold the profile (it stops within ~25s). */
export const PROFILE_WAIT_MS = 30_000;

/** `runOnce`, started again while that host still holds the profile. */
const runUnlocked = (deadline: number): Effect.Effect<HostExit, HostFatal> =>
  Effect.flatMap(runOnce, (exit) =>
    exit.code === HOST_EXIT.profileLocked && !stopping && Date.now() < deadline
      ? Effect.zipRight(Effect.sleep('1 second'), runUnlocked(deadline))
      : Effect.succeed(exit)
  );

/** Crashes in a row before the host was ready, after which it is given up on. */
export const MAX_FAILED_STARTS = 5;

const stopProcess = (proc: ChildProcess): void => {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  // Closing stdin asks for a graceful stop on every platform (SIGTERM is
  // TerminateProcess on Windows). Give active save backups and deletions
  // time to finish. The host also waits for games on Windows or on a signal.
  proc.stdin?.end();
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null)
      proc.kill('SIGKILL');
  }, 30_000).unref();
};

/**
 * Starts the host and keeps it running until `stopHost`. A host that was
 * ready is always restarted after a crash. `onFatal` hears one that cannot
 * start (profile locked, bad migrations, unwritable folder, hung, or
 * `MAX_FAILED_STARTS` crashes in a row); it is not retried.
 */
export const startHost = (onFatal: (error: HostFatal) => void): void => {
  if (supervisor || stopping) return;
  let failedStarts = 0;
  const loop = Effect.suspend(() =>
    runUnlocked(Date.now() + PROFILE_WAIT_MS)
  ).pipe(
    Effect.flatMap(({ code, ready }): Effect.Effect<void, Error> => {
      if (isFatalHostExit(code)) return Effect.fail(new HostFatal({ code }));
      if (code === 0) return Effect.void;
      failedStarts = ready ? 0 : failedStarts + 1;
      return Effect.fail(
        failedStarts >= MAX_FAILED_STARTS
          ? new HostFatal({ code: HOST_EXIT.crashing })
          : new Error(
              `Host exited with code ${code ?? 'signal'}${ready ? '' : ' before it was ready'}`
            )
      );
    }),
    Effect.tapError((error) =>
      error instanceof HostFatal
        ? Effect.void
        : logger.warn('[host] Restarting', error)
    ),
    // Crashes restart with a growing delay, capped at 10 seconds.
    Effect.retry({
      schedule: Schedule.exponential('500 millis').pipe(
        Schedule.union(Schedule.spaced('10 seconds'))
      ),
      while: (error) => !(error instanceof HostFatal) && !stopping,
    }),
    // Stopped on its own (a signal, its profile replaced): so does the app.
    Effect.zipRight(
      Effect.sync(() => {
        if (!stopping) app.quit();
      })
    ),
    Effect.catchAll((error) =>
      error instanceof HostFatal
        ? Effect.sync(() => onFatal(error))
        : Effect.void
    )
  );
  supervisor = Effect.runFork(loop);
};

/** Waits until the host has published its endpoint. */
export const waitForHost = (
  timeout: Duration.DurationInput = '30 seconds'
): Promise<Credentials | undefined> =>
  Effect.runPromise(
    Effect.suspend(() =>
      connection ? Effect.succeed(connection) : Effect.fail('starting')
    ).pipe(
      Effect.retry(Schedule.spaced('100 millis')),
      Effect.timeout(timeout),
      Effect.orElseSucceed(() => undefined)
    )
  );

/** The shell's own client to the host, for single-instance launches. */
export const hostClient = (): OGIClient => {
  client ??= OGIClient.live({
    credentials: Effect.suspend(() =>
      connection ? Effect.succeed(connection) : Effect.fail('not ready')
    ),
    retryDelay: '500 millis',
  });
  return client;
};

/** Stops supervising and the host (stdin closed, then SIGKILL after 30s). */
export const stopHost = async (): Promise<void> => {
  stopping = true;
  const running = child;
  if (supervisor) await Effect.runPromise(Fiber.interrupt(supervisor));
  supervisor = undefined;
  await client?.close();
  client = undefined;
  if (running && running.exitCode === null && running.signalCode === null)
    await new Promise<void>((resolve) => running.once('exit', () => resolve()));
};
