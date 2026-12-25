import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { quote as shellQuote } from 'shell-quote';

export type LaunchForwardPayload = {
  gameId: number;
  noLaunch: boolean;
  runPre: boolean;
  runPost: boolean;
  wrapperCommand?: string | null;
  originalArgv?: string[];
  launchEnv?: Record<string, string>;
};

export type SingleInstanceData = {
  /**
   * Base64 of the deflated JSON `{ argv, launchEnv, partial }`, `partial` if
   * variables were left out. Plain values break the handoff: Chromium trims
   * whitespace bytes (9-13, 32) next to a NUL in the serialized data, then
   * rejects it as truncated. Absent if it cannot fit.
   */
  launch?: string;
};

/**
 * Chromium drops messages over 32 KiB, which hold the working directory, the
 * command line and this data. 5 KiB is left for the directory (up to 4 KiB)
 * and what Chromium adds.
 */
const MAX_HANDOFF_BYTES = 27 * 1024;

function collectLaunchEnvironment(
  environment: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
}

/** Unpacks `launch`; older versions send a plain `launchEnv` instead. */
function readSingleInstanceData(additionalData: unknown): {
  argv?: unknown;
  launchEnv?: unknown;
  partial?: unknown;
} {
  if (typeof additionalData !== 'object' || additionalData === null) return {};
  if (!('launch' in additionalData)) return additionalData;
  const { launch } = additionalData;
  if (typeof launch !== 'string' || launch.length > MAX_HANDOFF_BYTES)
    return {};
  try {
    const data: unknown = JSON.parse(
      inflateRawSync(Buffer.from(launch, 'base64'), {
        maxOutputLength: 4 * 1024 * 1024,
      }).toString()
    );
    return typeof data === 'object' && data !== null ? data : {};
  } catch {
    return {};
  }
}

/** The second instance's environment, if it sent a usable one. */
function readForwardedEnvironment(
  additionalData: unknown
): Record<string, string> | undefined {
  const { launchEnv } = readSingleInstanceData(additionalData);
  return typeof launchEnv === 'object' &&
    launchEnv !== null &&
    Object.values(launchEnv).every((value) => typeof value === 'string')
    ? { ...launchEnv }
    : undefined;
}

/**
 * Makes `environment` the second instance's, for a relaunch to inherit.
 * `APPIMAGE` stays: it names the executable being relaunched. Variables the
 * second instance lacks are removed, unless some were left out to fit.
 */
export function applyForwardedEnvironment(
  additionalData: unknown,
  environment: NodeJS.ProcessEnv = process.env
): void {
  const forwarded = readForwardedEnvironment(additionalData);
  if (!forwarded) return;
  delete forwarded.APPIMAGE;
  if (readSingleInstanceData(additionalData).partial !== true) {
    for (const name of Object.keys(environment))
      if (name !== 'APPIMAGE' && !(name in forwarded)) delete environment[name];
  }
  Object.assign(environment, forwarded);
}

/**
 * What a second instance hands to the first. If the environment is too big,
 * its largest variables are left out and keep the first instance's values.
 */
export function createSingleInstanceData(
  environment: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
): SingleInstanceData {
  const entries: [string, string][] = Object.entries(
    collectLaunchEnvironment(environment)
  ).sort((a, b) => a.join().length - b.join().length);
  const maxLength: number =
    MAX_HANDOFF_BYTES - Buffer.byteLength(argv.join('\0'));

  // Binary search for how many variables fit, trying all of them first.
  let launch: string | undefined;
  let low: number = 0;
  let high: number = entries.length;
  let count: number = high;
  while (low <= high) {
    const launchEnv = Object.fromEntries(entries.slice(0, count));
    const packed: string = deflateRawSync(
      JSON.stringify({ argv, launchEnv, partial: count < entries.length })
    ).toString('base64');
    if (packed.length <= maxLength) {
      launch = packed;
      low = count + 1;
    } else {
      high = count - 1;
    }
    count = Math.floor((low + high) / 2);
  }
  return launch === undefined ? {} : { launch };
}

/**
 * The second instance's own `process.argv`. Chromium's `commandLine` moves
 * switches ahead of other arguments and adds its own, so it is only a fallback.
 */
export function getForwardedArgv(
  commandLine: readonly string[],
  additionalData: unknown
): readonly string[] {
  const { argv } = readSingleInstanceData(additionalData);
  return Array.isArray(argv) && argv.every((arg) => typeof arg === 'string')
    ? argv
    : commandLine;
}

/** Parse the game ID supplied by an OGI-managed Steam shortcut. */
export function parseGameIdArg(
  argv: readonly string[] = process.argv
): number | null {
  const gameIdArg = argv.find((arg) => arg.startsWith('--game-id='));
  if (gameIdArg) {
    const gameId = parseInt(gameIdArg.split('=')[1], 10);
    if (!Number.isNaN(gameId)) {
      return gameId;
    }
  }
  return null;
}

/** Whether this session was launched for a specific game (Steam shortcut). */
export function isGameSpecificLaunch(): boolean {
  return parseGameIdArg() !== null;
}

export type LaunchHookArgs = ReturnType<typeof parseLaunchHookArgs>;

/** Parse the pre/post hook flags used by Steam shortcut launches. */
export function parseLaunchHookArgs(argv: readonly string[] = process.argv): {
  noLaunch: boolean;
  runPre: boolean;
  runPost: boolean;
  noAddonServer: boolean;
  skipOOBE: boolean;
} {
  return {
    noLaunch: argv.includes('--no-launch'),
    runPre: argv.includes('--pre'),
    runPost: argv.includes('--post'),
    noAddonServer: argv.includes('--no-server'),
    skipOOBE: argv.includes('--skip-oobe'),
  };
}

/** Preserve the Steam wrapper command following the `--` separator. */
export function parseWrapperAfterSeparator(
  argv: readonly string[] = process.argv
): string | null {
  const separatorIndex = argv.indexOf('--');
  if (separatorIndex === -1 || separatorIndex >= argv.length - 1) {
    return null;
  }

  const args = argv.slice(separatorIndex + 1);
  return args.map((arg) => shellQuote([arg])).join(' ');
}

export function parseLaunchRequestFromArgv(
  argv: readonly string[],
  additionalData?: unknown,
  fallbackEnvironment: NodeJS.ProcessEnv = process.env
): LaunchForwardPayload | null {
  const gameId = parseGameIdArg(argv);
  if (gameId === null) {
    return null;
  }

  const hookArgs = parseLaunchHookArgs(argv);
  return {
    gameId,
    noLaunch: hookArgs.noLaunch,
    runPre: hookArgs.runPre,
    runPost: hookArgs.runPost,
    wrapperCommand: parseWrapperAfterSeparator(argv),
    originalArgv: [...argv].slice(1),
    launchEnv:
      readForwardedEnvironment(additionalData) ??
      collectLaunchEnvironment(fallbackEnvironment),
  };
}
