import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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
