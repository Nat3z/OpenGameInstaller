/**
 * UMU/Proton for Windows games on Linux: the launcher binary, Wine prefixes,
 * launch commands and redistributables. Shared by every host; nothing here
 * knows about windows or IPC. Notices go out through core `Events`.
 */
import {
  type ChildProcess,
  execFileSync,
  type SpawnOptions,
  spawn,
} from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { Events, Library } from '@ogi-sdk/core';
import {
  type DatabaseError,
  formatError,
  PlatformError,
} from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Deferred, Effect, type Scope } from 'effect';
import semver from 'semver';
import { parse as shellQuoteParse } from 'shell-quote';
import {
  type LaunchArgumentToken,
  parseLaunchArgumentTokens,
  resolveLaunchCommandTokens,
} from './launch-command.js';
import { resolveSpawnInvocation } from './spawn-shell.js';
import {
  resolveLegacyPrefixSource,
  stagedPrefixMigration,
} from './umu-prefix-migration.js';

const logger = createLogger(LOGGER_PREFIXES.core);

export const isLinux = (): boolean => process.platform === 'linux';

const platformError = (message: string) =>
  new PlatformError({ message, platform: process.platform });

/** Publishes a toast to every client. */
export const notify = (
  level: 'info' | 'success' | 'warning' | 'error',
  message: string
): Effect.Effect<void, never, Events> =>
  Effect.flatMap(Events, (events) =>
    events.publish({
      _tag: 'Notification',
      id: Math.random().toString(36).slice(2, 9),
      level,
      message,
    })
  );

// ---- the umu-run binary ----------------------------------------------------

const RELEASES_URL =
  'https://api.github.com/repos/Open-Wine-Components/umu-launcher/releases/latest';

/** `umu-run` inside a host's data directory. */
export const umuRunPath = (dataDir: string): string =>
  path.join(dataDir, 'bin', 'umu', 'umu-run');

export type UmuUpdateResult = {
  success: boolean;
  updated: boolean;
  currentVersion?: string;
  latestVersion?: string;
  error?: string;
};

const runText = (command: string, args: string[], cwd?: string) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error(`${command} exited with ${code}: ${output.trim()}`))
    );
  });

const installedVersion = async (binDir: string): Promise<string | null> => {
  const saved = path.join(binDir, '.version');
  if (fs.existsSync(saved)) {
    const version = fs.readFileSync(saved, 'utf-8').trim();
    if (version) return version;
  }
  const umuRun = path.join(binDir, 'umu-run');
  if (!fs.existsSync(umuRun)) return null;
  for (const flag of ['--version', '-V']) {
    const output = await runText(umuRun, [flag]).catch(() => '');
    const match = output.match(/v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
    if (match) return match[0];
  }
  return null;
};

/** In-flight updates per `umu` folder, so concurrent callers share one. */
const updating = new Map<string, Promise<UmuUpdateResult>>();

/**
 * Downloads the latest umu-launcher zipapp into `dataDir` unless it is
 * current. It unpacks into a staging folder that replaces the old one
 * whole, so no caller ever sees a half-extracted `umu-run`.
 */
export const updateUmu = (dataDir: string): Promise<UmuUpdateResult> => {
  const binDir = path.dirname(umuRunPath(dataDir));
  const running = updating.get(binDir);
  if (running) return running;
  const update = downloadUmu(binDir).finally(() => updating.delete(binDir));
  updating.set(binDir, update);
  return update;
};

const downloadUmu = async (binDir: string): Promise<UmuUpdateResult> => {
  let latestVersion: string | undefined;
  let currentVersion: string | undefined;
  let staging: string | undefined;
  try {
    const response = await fetch(RELEASES_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'OpenGameInstaller',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(
        `GitHub API failed: ${response.status} ${response.statusText}`
      );
    const release = (await response.json()) as {
      tag_name?: string;
      assets?: { name: string; browser_download_url: string }[];
    };
    latestVersion = release.tag_name?.trim() || undefined;
    if (!latestVersion)
      throw new Error('Latest release did not include a tag_name');
    const asset = release.assets?.find((a) => a.name.includes('-zipapp.tar'));
    if (!asset) throw new Error('No zipapp tarball found in latest release');

    currentVersion = (await installedVersion(binDir)) ?? undefined;
    const current = currentVersion && semver.coerce(currentVersion)?.version;
    const latest = semver.coerce(latestVersion)?.version;
    if (
      currentVersion &&
      (current && latest
        ? semver.gte(current, latest)
        : currentVersion === latestVersion)
    )
      return { success: true, updated: false, currentVersion, latestVersion };

    const parent = path.dirname(binDir);
    fs.mkdirSync(parent, { recursive: true });
    const dir = fs.mkdtempSync(path.join(parent, '.umu-'));
    staging = dir;
    const download = await fetch(asset.browser_download_url, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!download.ok)
      throw new Error(
        `Download failed: ${download.status} ${download.statusText}`
      );
    const tarball = 'umu-launcher-zipapp.tar';
    fs.writeFileSync(
      path.join(dir, tarball),
      Buffer.from(await download.arrayBuffer())
    );
    await runText('tar', ['-xf', tarball], dir);
    fs.rmSync(path.join(dir, tarball));

    // The archive usually nests everything in one top-level folder.
    const folders = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory());
    const nested =
      folders.find((entry) =>
        fs.existsSync(path.join(dir, entry.name, 'umu-run'))
      ) ?? (folders.length === 1 ? folders[0] : undefined);
    const extracted = nested ? path.join(dir, nested.name) : dir;
    if (!fs.existsSync(path.join(extracted, 'umu-run')))
      throw new Error('UMU run binary not found after extract');
    fs.writeFileSync(path.join(extracted, '.version'), `${latestVersion}\n`);

    // Swap the folders: the old one moves aside first, and comes back if
    // the new one can't take its place (another host's update won).
    const previous = `${dir}.old`;
    const had = fs.existsSync(binDir);
    if (had) fs.renameSync(binDir, previous);
    try {
      fs.renameSync(extracted, binDir);
    } catch (error) {
      if (had) fs.renameSync(previous, binDir);
      throw error;
    }
    fs.rmSync(previous, { recursive: true, force: true });
    return { success: true, updated: true, currentVersion, latestVersion };
  } catch (error) {
    return {
      success: false,
      updated: false,
      currentVersion,
      latestVersion,
      error: formatError(error),
    };
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
};

/** The `umu-run` path, downloading it first when missing. */
export const ensureUmu = (
  dataDir: string
): Effect.Effect<string, PlatformError> =>
  Effect.gen(function* () {
    const umuRun = umuRunPath(dataDir);
    if (fs.existsSync(umuRun)) return umuRun;
    logger.sync.info('[umu] umu-run missing, downloading it');
    const result = yield* Effect.promise(() => updateUmu(dataDir));
    // Another host may have put it in place first.
    if (!result.success && !fs.existsSync(umuRun))
      return yield* Effect.fail(
        platformError(
          `UMU is not installed and could not be downloaded: ${result.error}`
        )
      );
    return umuRun;
  });

// ---- prefixes and launch settings -------------------------------------------

/** `steam:123` and `umu:123` both become UMU's `umu-123` GAMEID. */
export const convertUmuId = (umuId: string): string =>
  umuId.replace(/^(?:steam|umu):/, 'umu-');

const prefixBase = (): string => {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home)
    throw platformError('Cannot determine home directory for UMU prefixes');
  return path.join(home, '.ogi-wine-prefixes');
};

export const getUmuWinePrefix = (umuId: string): string =>
  path.join(prefixBase(), `umu-${convertUmuId(umuId).replace('umu-', '')}`);

export const getLibraryUmuWinePrefix = (
  info: Pick<LibraryInfo, 'umu'>
): string => {
  if (!info.umu) throw platformError('No UMU configuration found');
  return info.umu.winePrefixPath ?? getUmuWinePrefix(info.umu.umuId);
};

/** Windows games on Linux run through UMU; this gives them a config and prefix. */
export const withUmuConfig = (info: LibraryInfo): LibraryInfo => {
  if (!isLinux()) return info;
  const umu =
    info.umu ??
    (info.launchExecutable.toLowerCase().endsWith('.exe')
      ? { umuId: `umu:${info.appID}` }
      : undefined);
  if (!umu) return info;
  const winePrefixPath = umu.winePrefixPath ?? getUmuWinePrefix(umu.umuId);
  fs.mkdirSync(winePrefixPath, { recursive: true });
  return { ...info, umu: { ...umu, winePrefixPath } };
};

// Leading `KEY=value` tokens (Steam style), and env keys OGI sets itself.
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MANAGED_ENV = new Set([
  'WINEPREFIX',
  'WINEDLLOVERRIDES',
  'STEAM_COMPAT_DATA_PATH',
  'PROTONPATH',
  'GAMEID',
  'STORE',
]);
const isManagedAssignment = (token: string): boolean =>
  MANAGED_ENV.has(token.slice(0, Math.max(0, token.indexOf('='))));

/** Launch tokens without the leading env assignments or managed keys. */
const commandTokens = (launchArguments?: string): LaunchArgumentToken[] => {
  const tokens = parseLaunchArgumentTokens(launchArguments);
  const start = tokens.findIndex((token) => !ENV_ASSIGNMENT.test(token.value));
  return (start === -1 ? [] : tokens.slice(start)).filter(
    (token) => !isManagedAssignment(token.value)
  );
};

const leadingEnv = (launchArguments?: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const { value } of parseLaunchArgumentTokens(launchArguments)) {
    if (!ENV_ASSIGNMENT.test(value)) break;
    const at = value.indexOf('=');
    env[value.slice(0, at).trim()] = value.slice(at + 1).trim();
  }
  return env;
};

/** `umu-proton` means "UMU's default", the same as leaving it unset. */
const protonPath = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.toLowerCase() !== 'umu-proton'
    ? trimmed
    : undefined;
};

export const resolveLaunchCommand = (
  launchExecutable: string,
  launchArguments?: string,
  executableArgs: readonly string[] = []
) =>
  resolveLaunchCommandTokens(
    launchExecutable,
    executableArgs,
    commandTokens(launchArguments)
  );

/** Arguments after `%command%`, for wrappers that supply the command. */
export const parseLaunchArgumentsAfterCommand = (
  launchArguments?: string
): string[] => {
  const values = commandTokens(launchArguments).map((token) => token.value);
  const at = values.indexOf('%command%');
  return at === -1 ? [] : values.slice(at + 1).filter((v) => v !== '%command%');
};

/** Launch env from leading `KEY=value` arguments, overridden by `launchEnv`. */
export const getEffectiveLaunchEnv = (
  info: Pick<LibraryInfo, 'launchArguments' | 'launchEnv'>
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries({
    ...leadingEnv(info.launchArguments),
    ...info.launchEnv,
  })) {
    const key = rawKey.trim();
    if (!key || value == null) continue;
    const resolved =
      key === 'PROTONPATH' ? protonPath(String(value)) : String(value);
    if (resolved !== undefined) env[key] = resolved;
  }
  return env;
};

const unquote = (value: string): string =>
  value.replace(/^\\?['"]|\\?['"]$/g, '');

/** `a,b=n;c` into `['a=n', 'b=n', 'c']`. Bare names get `=n,b` later. */
const parseDllOverrides = (raw?: string): string[] =>
  unquote(raw?.trim() ?? '')
    .split(';')
    .flatMap((segment) => {
      const at = segment.indexOf('=');
      if (at === -1) return [unquote(segment.trim())];
      const value = segment.slice(at + 1).trim();
      return segment
        .slice(0, at)
        .split(',')
        .map((name) => unquote(name.trim()))
        .filter(Boolean)
        .map((name) => `${name}=${value}`);
    })
    .filter(Boolean);

const uniqueIgnoringCase = (values: string[]): string[] => {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
};

/** DLL overrides from the UMU config, launch arguments and launch env. */
export const getEffectiveDllOverrides = (
  info: Pick<LibraryInfo, 'launchArguments' | 'launchEnv' | 'umu'>
): string[] =>
  uniqueIgnoringCase([
    ...(info.umu?.dllOverrides ?? []),
    ...parseDllOverrides(
      parseLaunchArgumentTokens(info.launchArguments)
        .find((token) => token.value.startsWith('WINEDLLOVERRIDES='))
        ?.value.slice('WINEDLLOVERRIDES='.length)
    ),
    ...parseDllOverrides(getEffectiveLaunchEnv(info).WINEDLLOVERRIDES),
  ]);

/** Wine's `WINEDLLOVERRIDES`: names without `.dll`, bare names as `=n,b`. */
export const buildDllOverrides = (overrides: readonly string[]): string =>
  overrides
    .map((entry) => {
      const at = entry.indexOf('=');
      const name = path
        .basename((at === -1 ? entry : entry.slice(0, at)).trim())
        .replace(/\.dll$/i, '');
      const value = at === -1 ? '' : entry.slice(at + 1).trim();
      return name ? `${name}=${value || 'n,b'}` : '';
    })
    .filter(Boolean)
    .join(';');

/** UMU's environment; Xalia is off so its own prompts never block a game. */
export const umuEnvironment = (options: {
  gameId: string;
  winePrefix: string;
  cwd: string;
  protonPath?: string;
  extra?: Record<string, string>;
  base?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv => ({
  ...(options.base ?? process.env),
  ...options.extra,
  GAMEID: options.gameId,
  WINEPREFIX: options.winePrefix,
  UMU_LOG: 'debug',
  PROTON_USE_XALIA: '0',
  PWD: options.cwd,
  ...(options.protonPath && { PROTONPATH: options.protonPath }),
});

// ---- launching -------------------------------------------------------------

export type GameProcessSpec = {
  command: string;
  args?: string[];
  shell: SpawnOptions['shell'];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/**
 * A native game's executable, from its folder when it is a path or a file
 * there (`run.sh`); otherwise a bare command (`java`) for the system to find.
 */
const executableOf = (info: LibraryInfo): string => {
  const local: string = path.resolve(info.cwd, info.launchExecutable);
  return /[/\\]/.test(info.launchExecutable) || fs.existsSync(local)
    ? local
    : info.launchExecutable;
};

/**
 * How to start a game: through `umuRun` when it has a UMU config, otherwise
 * its own executable. `extraEnv` sits under the game's own launch env.
 */
export const gameProcessSpec = (
  info: LibraryInfo,
  umuRun?: string,
  extraEnv?: Record<string, string>
): GameProcessSpec => {
  const launchEnv = getEffectiveLaunchEnv(info);
  if (!info.umu || !umuRun) {
    const { command, args, tokens } = resolveLaunchCommand(
      executableOf(info),
      info.launchArguments
    );
    return {
      ...resolveSpawnInvocation(command, args, tokens),
      cwd: info.cwd,
      env: { ...process.env, ...extraEnv, ...launchEnv },
    };
  }
  const dllOverrides = buildDllOverrides(getEffectiveDllOverrides(info));
  const env = umuEnvironment({
    gameId: convertUmuId(info.umu.umuId),
    winePrefix: getLibraryUmuWinePrefix(info),
    cwd: info.cwd,
    protonPath: protonPath(info.umu.protonVersion),
    extra: { ...extraEnv, ...launchEnv },
  });
  if (info.umu.store) env.STORE = info.umu.store;
  if (dllOverrides) env.WINEDLLOVERRIDES = dllOverrides;
  const { command, args, tokens } = resolveLaunchCommand(
    umuRun,
    info.launchArguments,
    // umu-run gets a Windows executable, always one in the game's folder.
    [path.resolve(info.cwd, info.launchExecutable)]
  );
  return {
    ...resolveSpawnInvocation(command, args, tokens),
    cwd: info.cwd,
    env,
  };
};

/**
 * Runs a game under a Steam launch command (`... waitforexitandrun <exe>`),
 * as Steam passes it to a shortcut. The command's own executable is swapped
 * for the game's, and its arguments after `%command%` are kept.
 */
export const wrapperProcessSpec = (
  info: LibraryInfo,
  wrapperCommand: string,
  extraEnv?: Record<string, string>
): GameProcessSpec => {
  type Tokens = ReturnType<typeof shellQuoteParse>;
  const verb = 'waitforexitandrun';
  const separator = ' -- ';
  // Everything after the verb is the exe path (may contain spaces), so only
  // the prefix is parsed.
  const verbAt = wrapperCommand.indexOf(` ${verb} `);
  let parsed: Tokens;
  if (verbAt !== -1) {
    parsed = shellQuoteParse(wrapperCommand.slice(0, verbAt).trimEnd());
    parsed.push(verb);
  } else {
    parsed = shellQuoteParse(wrapperCommand);
    const first = typeof parsed[0] === 'string' ? parsed[0] : '';
    const lastSeparator = wrapperCommand.lastIndexOf(separator);
    if (
      first.includes('steam-launch-wrapper') &&
      first.includes(separator) &&
      lastSeparator !== -1
    ) {
      parsed = shellQuoteParse(
        wrapperCommand.slice(0, lastSeparator).trimEnd()
      );
      parsed.push('--');
    }
  }
  // Steam can split a Proton path across tokens (".../common/Proton", "-",
  // "Experimental/proton"); join them back into one executable path.
  const tokens: Tokens = [];
  for (let i = 0; i < parsed.length; i++) {
    const token = parsed[i]!;
    if (
      typeof token !== 'string' ||
      !token.includes('/steamapps/common/Proton') ||
      token.includes('/proton')
    ) {
      tokens.push(token);
      continue;
    }
    let merged = token;
    let j = i + 1;
    while (j < parsed.length) {
      const next = parsed[j];
      if (typeof next !== 'string' || next === '--' || next === verb) break;
      merged += ` ${next}`;
      j++;
      if (merged.includes('/proton')) break;
    }
    tokens.push(merged);
    i = j - 1;
  }
  if (tokens.length === 0)
    throw platformError('Wrapper command could not be parsed');

  const verbIndex = tokens.indexOf(verb);
  const fixed = [
    ...(verbIndex === -1 ? tokens : tokens.slice(0, verbIndex + 1)),
    executableOf(info),
  ].map(String);
  const afterCommand = parseLaunchArgumentsAfterCommand(info.launchArguments);
  // Without `%command%`, keep tokens like `WINEPREFIX=/path --fullscreen`.
  const gameArgs = afterCommand.length
    ? afterCommand
    : resolveLaunchCommand(info.launchExecutable, info.launchArguments).args;
  const dllOverrides = buildDllOverrides(getEffectiveDllOverrides(info));
  const prefix = info.umu ? getLibraryUmuWinePrefix(info) : undefined;
  return {
    command: fixed[0]!,
    args: [...fixed.slice(1), ...gameArgs],
    shell: false,
    cwd: info.cwd,
    env: {
      ...process.env,
      ...extraEnv,
      ...getEffectiveLaunchEnv(info),
      PROTON_LOG: '1',
      ...(prefix && { STEAM_COMPAT_DATA_PATH: prefix, WINEPREFIX: prefix }),
      ...(prefix && dllOverrides && { WINEDLLOVERRIDES: dllOverrides }),
    },
  };
};

const pipeOutput = (child: ChildProcess, prefix: string): void => {
  const lines = (log: 'info' | 'error') => (chunk: Buffer) => {
    for (const line of chunk.toString().split(/\r?\n/).filter(Boolean))
      logger.sync[log](`${prefix} ${line}`);
  };
  child.stdout?.on('data', lines('info'));
  child.stderr?.on('data', lines('error'));
};

// ---- running games across host restarts -------------------------------------

/**
 * A started game's pid. `started` (Linux) tells a reused pid apart; elsewhere
 * the record's own age does (`isReused`).
 */
type RunningRecord = { readonly pid: number; readonly started?: string };

const gamesFolder = (dataDir: string): string =>
  path.join(dataDir, 'logs', 'games');
const recordFile = (dataDir: string, appID: number): string =>
  path.join(gamesFolder(dataDir), `${appID}.pid`);

/** Atomically hand off a finished process to post-hook recovery. */
const recordExit = (file: string): void => {
  try {
    fs.renameSync(file, file.replace(/\.pid$/, '.hooks'));
  } catch (cause) {
    logger.sync.warn('[launch] Could not record pending post hooks', cause);
  }
};

/** Field 22 of /proc/<pid>/stat, or undefined off Linux (or once it's gone). */
const startTimeOf = (pid: number): string | undefined => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
};

const readRecord = (file: string): RunningRecord | undefined => {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as RunningRecord;
    return Number.isInteger(record.pid) && record.pid > 0 ? record : undefined;
  } catch {
    return undefined;
  }
};

const isAlive = (record: RunningRecord): boolean => {
  try {
    process.kill(record.pid, 0);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  return (
    record.started === undefined || startTimeOf(record.pid) === record.started
  );
};

/** When `pid` started (epoch ms, NaN if unknown), asked of the OS. */
const startedAt = (pid: number): number => {
  const windows = process.platform === 'win32';
  // CIM also answers for other users' processes, unlike Get-Process.
  const [command, args]: [string, string[]] = windows
    ? [
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`,
        ],
      ]
    : ['/bin/ps', ['-o', 'lstart=', '-p', String(pid)]];
  const output = execFileSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
  }).trim();
  return Date.parse(windows ? output : `${output} UTC`);
};

/** Covers `ps` and file systems that only keep whole seconds. */
const START_TOLERANCE_MS = 5000;

/**
 * Off Linux, whether another process took a recorded game's pid: the game held
 * it when `file` was written, so one started later is not the game. False when
 * the lookup fails, so a real game is never given up on. Blocks on a
 * subprocess: ask once per leftover record, never while polling.
 */
const isReused = (file: string, record: RunningRecord): boolean => {
  if (isLinux()) return false;
  try {
    const recorded = fs.statSync(file).mtimeMs;
    return startedAt(record.pid) > recorded + START_TOLERANCE_MS;
  } catch (cause) {
    logger.sync.warn(`[launch] Could not identify pid ${record.pid}`, cause);
    return false;
  }
};

/** Whether `appID` has a recorded game process that is still alive. */
export const hasRunningRecord = (dataDir: string, appID: number): boolean => {
  const file = recordFile(dataDir, appID);
  const record = readRecord(file);
  return record !== undefined && isAlive(record) && !isReused(file, record);
};

/**
 * Games outlive the host, so one a crashed host started is still running.
 * Each recorded game still alive is claimed and reported as launched again,
 * then polled: its exit goes through the normal path, so post hooks run.
 */
export const restoreRunningGames = (
  dataDir: string
): Effect.Effect<void, never, Library | Scope.Scope> =>
  Effect.gen(function* () {
    const library = yield* Library;
    const live = new Map<number, string>();
    let names: string[] = [];
    try {
      names = fs.readdirSync(gamesFolder(dataDir));
    } catch {
      return;
    }
    for (const name of names) {
      const appID = Number(/^(\d+)\.pid$/.exec(name)?.[1] ?? Number.NaN);
      if (!Number.isInteger(appID)) continue;
      const file = recordFile(dataDir, appID);
      const record = readRecord(file);
      if (!record || !isAlive(record) || isReused(file, record)) {
        if (record) recordExit(file);
        else fs.rmSync(file, { force: true });
        continue;
      }
      if (!(yield* library.claimHooks(appID))) continue;
      live.set(appID, file);
      yield* library.notifyLaunched(appID);
      logger.sync.info(
        `[launch] ${appID} is still running (pid ${record.pid})`
      );
    }
    if (live.size === 0) return;
    const check = Effect.suspend(() =>
      Effect.forEach(
        [...live],
        ([appID, file]) => {
          const record = readRecord(file);
          if (record && isAlive(record)) return Effect.void;
          live.delete(appID);
          if (record) recordExit(file);
          return library.notifyExited(appID);
        },
        { discard: true }
      )
    );
    yield* Effect.forkScoped(
      Effect.repeat(Effect.sleep('2 seconds').pipe(Effect.zipRight(check)), {
        until: () => live.size === 0,
      })
    );
  });

/**
 * Spawns a game, settling on its `spawn` or `error` so a failed start never
 * counts as a launch. `onExit` fires once per started game. Its output goes
 * straight to `log` (replaced each launch), not through pipes: a game
 * outlives a host restart, and writing to a closed pipe would kill it. Its
 * pid goes to `record` while it runs, for `restoreRunningGames`.
 */
export const startGameProcess = (
  spec: GameProcessSpec,
  log: string,
  record: string,
  onExit: (code: number | null) => void
): Effect.Effect<ChildProcess, PlatformError> =>
  Effect.async<ChildProcess, PlatformError>((resume) => {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const output = fs.openSync(log, 'w');
    const options: SpawnOptions = {
      cwd: spec.cwd,
      env: spec.env,
      shell: spec.shell,
      detached: process.platform !== 'win32',
      stdio: ['ignore', output, output],
    };
    let child: ChildProcess;
    try {
      child = spec.args
        ? spawn(spec.command, spec.args, options)
        : spawn(spec.command, options);
    } finally {
      // The child has its own copy.
      fs.closeSync(output);
    }
    child.unref();
    let started = false;
    let exited = false;
    const exit = (code: number | null) => {
      if (!started || exited) return;
      exited = true;
      recordExit(record);
      onExit(code);
    };
    child.once('spawn', () => {
      started = true;
      // Write the PID before exit can rename it to a pending hook marker.
      try {
        const pid = child.pid;
        if (pid)
          fs.writeFileSync(
            record,
            JSON.stringify({ pid, started: startTimeOf(pid) })
          );
      } catch (cause) {
        logger.sync.warn('[launch] Could not record the game process', cause);
      }
      resume(Effect.succeed(child));
    });
    child.on('error', (error) => {
      if (started) return exit(null);
      resume(
        Effect.fail(platformError(`Failed to launch game: ${error.message}`))
      );
    });
    child.on('exit', (code) => exit(code));
  }).pipe(
    // Prefix helpers throw synchronously (no home dir, EACCES).
    Effect.catchAllDefect((defect) =>
      Effect.fail(platformError(formatError(defect)))
    )
  );

/**
 * Starts a saved game (UMU when configured) and reports it on the library
 * feed: `Launched` once it spawned, then its `Exited`, never the other way.
 */
export const launchGame = (
  info: LibraryInfo,
  dataDir: string,
  options: { env?: Record<string, string>; wrapper?: string } = {}
): Effect.Effect<void, PlatformError, Library | Events> =>
  Effect.gen(function* () {
    const library = yield* Library;
    const events = yield* Events;
    if (info.cwd && !fs.existsSync(info.cwd))
      return yield* Effect.fail(
        platformError(
          'The game folder is gone. Update the path in settings or remove the game from your library.'
        )
      );
    const umuRun =
      !options.wrapper && isLinux() && info.umu
        ? yield* ensureUmu(dataDir)
        : undefined;
    // Both resolve paths and prefixes, which throw synchronously.
    const spec = yield* Effect.try({
      try: () =>
        options.wrapper
          ? wrapperProcessSpec(info, options.wrapper, options.env)
          : gameProcessSpec(info, umuRun, options.env),
      catch: (cause) => platformError(formatError(cause)),
    });
    const launched = yield* Deferred.make<void>();
    const log = path.join(gamesFolder(dataDir), `${info.appID}.log`);
    const record = recordFile(dataDir, info.appID);
    yield* startGameProcess(spec, log, record, (code) =>
      Effect.runFork(
        Deferred.await(launched).pipe(
          Effect.zipRight(library.notifyExited(info.appID)),
          Effect.zipRight(
            code !== 0 && code != null
              ? notify('error', `${info.name} crashed (exit code ${code})`)
              : Effect.void
          ),
          Effect.provideService(Events, events)
        )
      )
    );
    yield* library
      .markLaunched(info.appID)
      .pipe(
        Effect.catchAll((cause) =>
          Effect.sync(() =>
            logger.sync.warn('[launch] Could not record launch', cause)
          )
        )
      );
    yield* library.notifyLaunched(info.appID);
    yield* Deferred.succeed(launched, undefined);
  });

/** How long a stopped process gets to exit before it is killed outright. */
const KILL_DEADLINE_MS = 5000;
/** Longest a redistributable installer may run (some unpack for a while). */
const REDIST_TIMEOUT_MS = 30 * 60_000;

/**
 * Signals `child` and everything it started: its process group on POSIX
 * (it must be spawned detached), its tree through taskkill on Windows.
 */
const killTree = (child: ChildProcess, force: boolean): void => {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const args = ['/pid', String(child.pid), '/T', ...(force ? ['/F'] : [])];
    spawn('taskkill', args, { stdio: 'ignore' }).on('error', () => {});
    return;
  }
  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // Already gone.
  }
};

/**
 * Runs a process to completion; true when it exits cleanly. An abort stops
 * its whole tree (outright after a deadline) and still settles only once it
 * has closed.
 */
const runToEnd = (
  command: string,
  args: string[],
  options: SpawnOptions,
  logPrefix: string,
  signal?: AbortSignal
): Promise<boolean> =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      ...options,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    pipeOutput(child, logPrefix);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      killTree(child, false);
      deadline = setTimeout(() => killTree(child, true), KILL_DEADLINE_MS);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => {
      logger.sync.error(`${logPrefix} ${error.message}`);
    });
    // `close` follows `error` too, once the streams are done.
    child.on('close', (code, killed) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(deadline);
      resolve(code === 0 && killed == null && !signal?.aborted);
    });
  });

/** Runs `run`; an interrupt aborts its signal and waits for it to settle. */
const untilSettled = <A>(
  run: (signal: AbortSignal) => Promise<A>
): Effect.Effect<A> =>
  Effect.async<A>((resume) => {
    const controller = new AbortController();
    const settled = run(controller.signal).then(
      (value) => resume(Effect.succeed(value)),
      (cause) => resume(Effect.die(cause))
    );
    return Effect.promise(() => {
      controller.abort();
      return settled;
    });
  });

// ---- redistributables ---------------------------------------------------------

/** Silent flags for common Windows redistributable installers. */
export const silentInstallFlags = (fileName: string): string[] => {
  const name = fileName.toLowerCase();
  if (name.includes('netfxrepairtool')) return ['/p'];
  if (/vc_?redist|dotnet|netfx/.test(name)) return ['/quiet', '/norestart'];
  if (name.endsWith('.msi')) return ['/S', '/qn'];
  if (name.includes('setup')) return ['/S'];
  if (name.includes('inno'))
    return ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];
  return name.includes('installshield') ? ['/S', '/v/qn'] : ['/S'];
};

export type RedistributableProgress = {
  kind: 'item' | 'done';
  total: number;
  completedCount: number;
  failedCount: number;
  overallProgress: number;
  redistributableName?: string;
  status?: 'installing' | 'completed' | 'failed';
  result?: 'success' | 'partial' | 'failed' | 'not-found';
  error?: string;
};

export type RedistributableResult =
  | 'success'
  | 'partial'
  | 'failed'
  | 'not-found';

/**
 * Installs a saved game's redistributables: into its UMU prefix on Linux, or
 * straight on Windows. They are cleared from the entry only when all succeed,
 * so a failure can be retried.
 */
export const installRedistributables = (
  appID: number,
  dataDir: string,
  report: (progress: RedistributableProgress) => Effect.Effect<void> = () =>
    Effect.void
): Effect.Effect<RedistributableResult, DatabaseError, Library | Events> =>
  Effect.gen(function* () {
    const library = yield* Library;
    const done = (
      result: RedistributableResult,
      total: number,
      error?: string
    ) =>
      report({
        kind: 'done',
        total,
        completedCount: 0,
        failedCount: result === 'success' ? 0 : total,
        overallProgress: 100,
        result,
        error,
      }).pipe(Effect.as(result));

    const info = yield* library.get(appID);
    if (!info)
      return yield* done('not-found', 0, `Game not found for appID ${appID}`);
    const items = info.redistributables ?? [];
    if (items.length === 0) return yield* done('success', 0);
    if (isLinux() && !info.umu)
      return yield* done('failed', items.length, 'No UMU configuration found');
    if (!isLinux() && process.platform !== 'win32')
      return yield* done(
        'failed',
        items.length,
        'Redistributables need Linux or Windows'
      );

    const umu = isLinux()
      ? yield* Effect.either(ensureUmu(dataDir))
      : undefined;
    if (umu?._tag === 'Left')
      return yield* done('failed', items.length, umu.left.message);
    const env =
      umu && info.umu
        ? umuEnvironment({
            gameId: convertUmuId(info.umu.umuId),
            winePrefix: getLibraryUmuWinePrefix(info),
            cwd: info.cwd,
            protonPath: protonPath(info.umu.protonVersion),
          })
        : process.env;

    let completedCount = 0;
    let failedCount = 0;
    const progress = (
      index: number,
      status: RedistributableProgress['status']
    ) =>
      report({
        kind: 'item',
        total: items.length,
        completedCount,
        failedCount,
        overallProgress: ((completedCount + failedCount) / items.length) * 100,
        redistributableName: items[index]?.name,
        status,
      });

    for (const [index, item] of items.entries()) {
      yield* progress(index, 'installing');
      yield* notify('info', `Installing ${item.name} for ${info.name}`);
      const prefix = `[redist:${item.name}]`;
      // A cancel interrupts this, kills the installer and waits for it.
      const ok = yield* untilSettled(async (cancel) => {
        const signal = AbortSignal.any([
          cancel,
          AbortSignal.timeout(REDIST_TIMEOUT_MS),
        ]);
        if (item.path === 'winetricks')
          return umu
            ? runToEnd(
                umu.right,
                ['winetricks', '-q', '-f', item.name],
                { env },
                prefix,
                signal
              )
            : false;
        const file = path.resolve(info.cwd, item.path);
        if (!fs.existsSync(file)) {
          logger.sync.error(`${prefix} not found: ${file}`);
          return false;
        }
        const flags = silentInstallFlags(path.basename(file));
        return umu
          ? runToEnd(
              umu.right,
              [path.basename(file), ...flags],
              { env, cwd: path.dirname(file) },
              prefix,
              signal
            )
          : runToEnd(file, flags, { cwd: path.dirname(file) }, prefix, signal);
      }).pipe(Effect.catchAllDefect(() => Effect.succeed(false)));
      if (ok) completedCount++;
      else failedCount++;
      yield* notify(
        ok ? 'success' : 'error',
        `${ok ? 'Installed' : 'Failed to install'} ${item.name} for ${info.name}`
      );
      yield* progress(index, ok ? 'completed' : 'failed');
    }

    const result: RedistributableResult =
      failedCount === 0 ? 'success' : completedCount > 0 ? 'partial' : 'failed';
    if (result === 'success') {
      const latest = yield* library.get(appID);
      if (latest) {
        delete latest.redistributables;
        yield* library.save(latest);
      }
    }
    yield* notify(
      result === 'success' ? 'success' : 'warning',
      `Finished installing redistributables for ${info.name}${result === 'success' ? '' : ' (some failed)'}`
    );
    yield* report({
      kind: 'done',
      total: items.length,
      completedCount,
      failedCount,
      overallProgress: 100,
      result,
    });
    return result;
  }).pipe(
    // Prefix setup throws synchronously; report a finished failure, not a hang.
    Effect.catchAllDefect((defect) =>
      report({
        kind: 'done',
        total: 0,
        completedCount: 0,
        failedCount: 0,
        overallProgress: 100,
        result: 'failed',
        error: formatError(defect),
      }).pipe(Effect.as('failed' as const))
    )
  );

// ---- migrating legacy Proton prefixes -------------------------------------------

/**
 * Moves a legacy (Steam compatdata or WINEPREFIX) game onto UMU. Its prefix is
 * copied, or freshly made by `umu-run`, through a validated staging folder.
 * `compatDataDir` is the Steam shortcut's compatdata, when it has one.
 */
export const migrateToUmu = (
  appID: number,
  dataDir: string,
  options: {
    oldSteamAppId?: number;
    compatDataDir?: string;
    updates?: Partial<LibraryInfo>;
  } = {}
): Effect.Effect<LibraryInfo, PlatformError | DatabaseError, Library> =>
  Effect.gen(function* () {
    if (!isLinux())
      return yield* Effect.fail(platformError('Only available on Linux'));
    const library = yield* Library;
    const info = yield* library.get(appID);
    if (!info) return yield* Effect.fail(platformError('Game not found'));
    const { oldSteamAppId } = options;

    const legacyEnv = {
      ...leadingEnv(info.launchArguments),
      ...info.launchEnv,
    };
    const legacyExecutable = info.launchExecutable;
    const legacyName = info.version?.trim()
      ? `${info.name} (${info.version})`
      : info.name;
    Object.assign(info, options.updates);
    if (info.launchEnv) {
      const {
        WINEPREFIX: _p,
        STEAM_COMPAT_DATA_PATH: _c,
        ...rest
      } = info.launchEnv;
      info.launchEnv = Object.keys(rest).length ? rest : undefined;
    }
    info.umu ??= {
      umuId: oldSteamAppId ? `steam:${oldSteamAppId}` : `umu:${appID}`,
    };
    if (oldSteamAppId !== undefined)
      Object.assign(info.umu, {
        steamShortcutReaddId: oldSteamAppId,
        steamShortcutLegacyExecutable: legacyExecutable,
        steamShortcutLegacyName: legacyName,
      });
    const dllOverrides = getEffectiveDllOverrides(info);
    if (dllOverrides.length) info.umu.dllOverrides = dllOverrides;
    info.launchArguments = info.launchArguments
      ?.replace(
        /(?:^|\s)WINEPREFIX=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S*)/gi,
        ' '
      )
      .replace(/\s+/g, ' ')
      .trim();

    const sourcePath = resolveLegacyPrefixSource({
      steamCompatDataPath:
        oldSteamAppId && options.compatDataDir
          ? path.join(options.compatDataDir, String(oldSteamAppId))
          : undefined,
      configuredCompatDataPath: legacyEnv.STEAM_COMPAT_DATA_PATH,
      configuredPrefix: legacyEnv.WINEPREFIX,
    });
    const umuId = info.umu.umuId;
    return yield* stagedPrefixMigration({
      libraryInfo: info,
      sourcePath,
      finalPath: getLibraryUmuWinePrefix(info),
      initialize: sourcePath
        ? undefined
        : async (staging, signal) => {
            const umuRun = await Effect.runPromise(ensureUmu(dataDir));
            const ok = await runToEnd(
              umuRun,
              [''],
              {
                cwd: info.cwd || process.cwd(),
                env: umuEnvironment({
                  gameId: convertUmuId(umuId),
                  winePrefix: staging,
                  cwd: info.cwd || process.cwd(),
                  protonPath: protonPath(info.umu?.protonVersion),
                }),
              },
              '[umu prefix-init]',
              AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
            );
            if (!ok)
              throw new Error('UMU could not initialize the Wine prefix');
          },
      commit: (next) => Effect.runSync(library.save({ ...next, appID })),
    });
  }).pipe(
    Effect.catchAllDefect((defect) =>
      Effect.fail(platformError(formatError(defect)))
    )
  );
