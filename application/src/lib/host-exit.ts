/**
 * Exit codes the Bun host ends with when restarting it cannot help (and those
 * the shell uses for a host that never gets to run). The desktop shell tells
 * the user and quits instead of retrying.
 */
export const HOST_EXIT = {
  /** Another live host holds the profile lock. */
  profileLocked: 10,
  /** ogi.sqlite would not open or migrate. */
  database: 11,
  /** The profile folder cannot be created or written. */
  unwritable: 12,
  /** The shell found no host executable, or may not run it. */
  unlaunchable: 13,
  /** The shell saw the host crash on every start in a row. */
  crashing: 14,
  /** The shell gave up on a host that never became ready. */
  hung: 15,
} as const;

export type HostExitCode = (typeof HOST_EXIT)[keyof typeof HOST_EXIT];

/** What the user is told for each fatal exit. */
export const HOST_EXIT_MESSAGES: Record<HostExitCode, string> = {
  [HOST_EXIT.profileLocked]:
    'Another OpenGameInstaller is already using this profile. Close it and start again.',
  [HOST_EXIT.database]:
    'The OpenGameInstaller database could not be opened or upgraded. See the log for details.',
  [HOST_EXIT.unwritable]:
    'OpenGameInstaller cannot write to its data folder. Check its permissions and free space.',
  [HOST_EXIT.unlaunchable]:
    'The OpenGameInstaller host is missing or cannot be run. Reinstall OpenGameInstaller.',
  [HOST_EXIT.crashing]:
    'The OpenGameInstaller host keeps crashing while it starts. See the log for the reason.',
  [HOST_EXIT.hung]:
    'The OpenGameInstaller host stopped responding while it started. See the log for details and try again.',
};

const FATAL: ReadonlySet<number> = new Set(Object.values(HOST_EXIT));

export const isFatalHostExit = (code: number | null): code is HostExitCode =>
  code !== null && FATAL.has(code);
