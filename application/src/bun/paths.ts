import { lstat } from 'node:fs/promises';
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

/** Require a strict descendant, including when the target does not exist yet. */
export async function safePath(root: string, path: string): Promise<string> {
  const target = resolve(path);
  const child = relative(root, target);
  if (
    !child ||
    isAbsolute(child) ||
    child === '..' ||
    child.startsWith(`..${sep}`)
  )
    throw new Error(`Path outside download root: ${path}`);

  // realpath alone misses dangling links pointing to a future file.
  let current = resolve(root);
  for (const part of ['', ...child.split(sep)]) {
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
