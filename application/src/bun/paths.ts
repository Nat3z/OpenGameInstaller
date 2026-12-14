import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Where a packaged desktop install keeps its profile, for processes that are
 * not Electron. Mirrors manager.paths.ts: Linux uses XDG data, Windows and
 * macOS use the app's own folder (the NSIS setup installs it under update/).
 */
export const dataDirectory = (): string => {
  if (process.env.OGI_DIRECTORY) return resolve(process.env.OGI_DIRECTORY);
  switch (process.platform) {
    case 'win32':
      return join(
        process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
        'Programs',
        'OpenGameInstaller',
        'update'
      );
    case 'darwin':
      return '/Applications/OpenGameInstaller.app/Contents/MacOS';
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
