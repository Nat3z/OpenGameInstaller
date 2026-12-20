import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Where a packaged desktop install keeps its profile, for processes that are
 * not Electron (which always passes OGI_DIRECTORY). Mirrors manager.paths.ts
 * (and client-kit's `dataDirectories`, which finds `client.json` the same way):
 * Linux uses XDG data, Windows and macOS use the app's own folder (the NSIS
 * setup installs it under update/). Those two are only a guess at where the
 * app was installed, so one with no profile there fails instead of starting
 * an empty one.
 */
export const dataDirectory = (): string => {
  if (process.env.OGI_DIRECTORY) return resolve(process.env.OGI_DIRECTORY);
  const guess = (directory: string): string => {
    // A database, or a legacy profile it imports from.
    if (
      ['ogi.sqlite', 'config'].some((name) => existsSync(join(directory, name)))
    )
      return directory;
    throw new Error(
      `No OpenGameInstaller profile at ${directory}. Set OGI_DIRECTORY to the profile folder.`
    );
  };
  switch (process.platform) {
    case 'win32':
      return guess(
        join(
          process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
          'Programs',
          'OpenGameInstaller',
          'update'
        )
      );
    case 'darwin':
      return guess('/Applications/OpenGameInstaller.app/Contents/MacOS');
    default:
      return join(homedir(), '.local', 'share', 'OpenGameInstaller');
  }
};

/** The folders host steps may write under, the current download location first. */
export type DownloadRoots = () => Promise<readonly string[]>;

/** `target` relative to `root` when strictly inside it, else undefined. */
const inside = (root: string, target: string): string | undefined => {
  const child = relative(root, target);
  return !child ||
    isAbsolute(child) ||
    child === '..' ||
    child.startsWith(`..${sep}`)
    ? undefined
    : child;
};

/**
 * Require a strict descendant of one of `roots`, including when the target
 * does not exist yet. A root may itself be a link (~/Games on an SD card);
 * nothing between it and the target may be.
 */
export async function safePath(
  roots: readonly string[],
  path: string
): Promise<string> {
  const target = resolve(path);
  for (const root of roots) {
    const given = resolve(root);
    const real = await realpath(given).catch(() => given);
    const child = inside(given, target) ?? inside(real, target);
    if (child === undefined) continue;
    // realpath alone misses dangling links pointing to a future file.
    let current = real;
    for (const part of child.split(sep)) {
      current = join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink())
          throw new Error(`Unexpected symbolic link: ${current}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return target;
  }
  throw new Error(`Path outside download root: ${path}`);
}
