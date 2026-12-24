import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { LibraryInfo, SetupEventResponse } from '@ogi-sdk/connect';
import {
  Downloads,
  Events,
  Installer,
  Library,
  Prompts,
  SetupFiles,
} from '@ogi-sdk/core';
import { FileSystemError, formatError, LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer, Schema } from 'effect';
import { extraction } from 'ogi-addon';
import { Settings } from '../lib/settings-service';
import { addDeckGameToSteam } from '../lib/steam-service';
import { installRedistributables, withUmuConfig } from '../lib/umu';
import { identityOf, partOf } from './engines';
import { ensureUmuGame } from './games';
import { type DownloadRoots, safePath } from './paths';

/** Where an update parks a game's previous files until it succeeds. */
const OLD_FILES = 'old_files';
/**
 * Unfinished work in a game's folder, kept in the host's data where no archive
 * can write. `work` is ours to delete, once any `moves` of a merge (from its
 * `new`, parking what they replace in its `old`) are undone.
 */
const Journal = Schema.parseJson(
  Schema.Struct({
    work: Schema.String,
    moves: Schema.optional(Schema.Array(Schema.String)),
  })
);
type Journal = typeof Journal.Type;
/** Archive suffixes per kind, beyond the ones ogi-addon's helper handles. */
const SUFFIXES: Record<'rar' | 'zip' | '7z' | 'tar', readonly string[]> = {
  rar: ['.rar'],
  zip: ['.zip'],
  '7z': ['.7z', '.7z.001'],
  tar: ['.tar', '.tar.gz', '.tgz', '.tar.xz', '.txz', '.tar.bz2', '.tbz2'],
};

/** How long an aborted extractor gets to exit before it is SIGKILLed. */
const KILL_DEADLINE_MS = 5000;

type NativeCommand = { readonly args: string[]; readonly cwd?: string };

/** The system tar/7z command for `archive`, or null for zip and rar. */
const nativeExtractor = (
  archive: string
): ((into: string) => NativeCommand) | null => {
  const lower = archive.toLowerCase();
  // GNU tar reads `C:\...` as a remote host, so it gets a relative name.
  if (SUFFIXES.tar.some((suffix) => lower.endsWith(suffix)))
    return (into) => ({
      args: ['tar', '-xf', basename(archive), '-C', into],
      cwd: dirname(archive),
    });
  if (!SUFFIXES['7z'].some((suffix) => lower.endsWith(suffix))) return null;
  // The live PATH (Bun.which alone uses the one at startup). The app's tool
  // setup installs 7-Zip on Windows without adding it to PATH.
  const sevenZip =
    ['7z', '7zz', '7za']
      .map((name) => Bun.which(name, { PATH: process.env.PATH ?? '' }))
      .find(Boolean) ??
    (process.platform === 'win32'
      ? [
          join(
            process.env.ProgramFiles ?? 'C:\\Program Files',
            '7-Zip',
            '7z.exe'
          ),
        ].find(existsSync)
      : undefined);
  if (!sevenZip)
    throw new Error('No 7-Zip found in PATH. Install 7zip (7z, 7zz or 7za).');
  return (into) => ({ args: [sevenZip, 'x', '-y', `-o${into}`, archive] });
};

/**
 * Runs a tar/7z command into `into`. An abort kills the command (outright,
 * if it ignores the polite signal) and settles only once it has exited.
 */
const extractNative = async (
  command: (into: string) => NativeCommand,
  into: string,
  signal: AbortSignal
): Promise<void> => {
  signal.throwIfAborted();
  const { args, cwd } = command(into);
  const child = Bun.spawn(args, { cwd, stdout: 'ignore', stderr: 'pipe' });
  let deadline: Timer | undefined;
  const abort = () => {
    child.kill();
    deadline = setTimeout(() => child.kill('SIGKILL'), KILL_DEADLINE_MS);
  };
  signal.addEventListener('abort', abort, { once: true });
  // Read while it runs: a full pipe would block it forever.
  const stderr = new Response(child.stderr).text();
  const code = await child.exited.finally(() => {
    signal.removeEventListener('abort', abort);
    clearTimeout(deadline);
  });
  signal.throwIfAborted();
  if (code !== 0)
    throw new Error(`Extraction failed: ${(await stderr).trim()}`);
};

/**
 * Moves `source` into `target` entry by entry, so folders already there keep
 * what `source` lacks. Whatever is in the way of a folder, a link included, is
 * replaced rather than followed.
 */
const mergeInto = async (source: string, target: string): Promise<void> => {
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isDirectory())
    await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await mergeInto(from, to);
    else {
      await rm(to, { recursive: true, force: true });
      await rename(from, to);
    }
  }
};

/**
 * The renames (as relative paths) that merge `source` into `target`. Only a
 * folder both have is descended into, so an in-place update's saves, configs
 * and mods stay; a link in the way is replaced rather than followed.
 */
const planMerge = async (source: string, target: string): Promise<string[]> => {
  const moves: string[] = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (
      entry.isDirectory() &&
      (await exists(to)) &&
      (await lstat(to)).isDirectory()
    )
      for (const path of await planMerge(from, to))
        moves.push(join(entry.name, path));
    else moves.push(entry.name);
  }
  return moves;
};

/** Runs a planned merge from `work` into `output`, stopping on abort. */
const merge = async (
  work: string,
  output: string,
  moves: readonly string[],
  signal: AbortSignal
): Promise<void> => {
  for (const path of moves) {
    signal.throwIfAborted();
    const to = join(output, path);
    if (await exists(to)) {
      const backup = join(work, 'old', path);
      await mkdir(dirname(backup), { recursive: true });
      await rename(to, backup);
    }
    await rename(join(work, 'new', path), to);
  }
};

/**
 * Undoes `merge` from wherever it stopped. Only renames, each the inverse of
 * one of its own, so a crash in here can run it again.
 */
const undoMerge = async (
  work: string,
  output: string,
  moves: readonly string[]
): Promise<void> => {
  for (const path of moves) {
    const from = join(work, 'new', path);
    const to = join(output, path);
    const backup = join(work, 'old', path);
    if (!(await exists(from)) && (await exists(to))) await rename(to, from);
    if (await exists(backup)) await rename(backup, to);
  }
};

/** Guard against a pathological single-child folder chain. */
const MAX_CONTENT_ROOT_DEPTH = 10;

const fsTry = <A>(path: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new FileSystemError({ message: formatError(cause), path, cause }),
  });

/**
 * Like `fsTry` for work that spawns a process: an interrupt (a cancel)
 * aborts it and waits until it settles, so nothing writes into a folder the
 * cancel is about to delete.
 */
const abortable = <A>(path: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.async<A, FileSystemError>((resume) => {
    const controller = new AbortController();
    const settled = run(controller.signal).then(
      (value) => resume(Effect.succeed(value)),
      (cause) =>
        resume(
          Effect.fail(
            new FileSystemError({ message: formatError(cause), path, cause })
          )
        )
    );
    return Effect.promise(() => {
      controller.abort();
      return settled;
    });
  });

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (error: unknown) => (isMissing(error) ? false : Promise.reject(error))
  );

/** How many links resolving one may pass through, like the OS's own limit. */
const MAX_LINK_HOPS = 40;

/**
 * Removes symlinks the archive (extracted into `staging`, to be merged into
 * `output`) pointed outside the game, or at nothing: everything after setup
 * trusts that the game folder only refers to itself. Each is judged where it
 * will sit once merged, so a patch's `bin/lib.so -> ../lib/lib.so` whose
 * target only the installed game has stays. Targets are followed through
 * other links, the archive's or the game's, so a chain (`a -> .`,
 * `b -> a/a/../..`) can't sneak out, and never past the game folder.
 */
const dropEscapingLinks = async (
  staging: string,
  output: string
): Promise<string[]> => {
  const bases = [output, await realpath(output)];
  /** What is at merged path `path`: the archive's entry, else the game's. */
  const entryAt = async (path: string) => {
    for (const at of [join(staging, relative(output, path)), path]) {
      const found = await lstat(at).catch(() => null);
      if (found) return { at, link: found.isSymbolicLink() };
    }
    return null;
  };
  /**
   * Where `target` leads from folder `from`, or null outside the game (or
   * past `hops`, shared by the whole resolution so no chain blows up).
   */
  const follow = async (
    from: string,
    target: string,
    hops: { left: number }
  ): Promise<string | null> => {
    let current = from;
    let parts = target.split(/[/\\]/);
    if (isAbsolute(target)) {
      const base = bases.find((folder) => {
        const child = relative(folder, target);
        return !child.startsWith('..') && !isAbsolute(child);
      });
      if (base === undefined) return null;
      current = output;
      parts = relative(base, target).split(sep);
    }
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (current === output) return null;
        current = dirname(current);
        continue;
      }
      current = join(current, part);
      const found = await entryAt(current);
      if (!found) return null;
      if (!found.link) continue;
      if (--hops.left < 0) return null;
      const next = await follow(
        dirname(current),
        await readlink(found.at),
        hops
      );
      if (next === null) return null;
      current = next;
    }
    return current;
  };
  const dropped: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      if (!entry.isSymbolicLink()) continue;
      const merged = join(output, relative(staging, path));
      const target = await readlink(path).catch(() => null);
      if (
        target === null ||
        (await follow(dirname(merged), target, { left: MAX_LINK_HOPS })) ===
          null
      ) {
        await rm(path, { force: true });
        dropped.push(path);
      }
    }
  };
  await walk(staging);
  return dropped;
};

/**
 * Setup's filesystem steps and installer for the portable host. UMU and its
 * prefixes live under `dataDir`. Every path must sit strictly under one of
 * `roots` (read per step) with no symlink on the way (see `safePath`), so
 * nothing outside the download roots is moved, extracted into or deleted.
 */
export const nativeSetup = (
  roots: DownloadRoots,
  dataDir: string
): Layer.Layer<
  SetupFiles | Installer,
  never,
  Library | Downloads | Events | Settings | Prompts
> => {
  // Strict descendants only, so no step can ever act on a root itself.
  const guard = (path: string) =>
    fsTry(path, async () => safePath(await roots(), path));
  /** A guarded folder's `old_files`, which must not be a link either. */
  const oldFiles = (directory: string) =>
    Effect.flatMap(guard(directory), (folder) =>
      guard(join(folder, OLD_FILES))
    );

  /** The journal of the (guarded) `folder`. */
  const journalOf = (folder: string) =>
    join(
      dataDir,
      'setup-journal',
      `${createHash('sha256').update(folder).digest('hex')}.json`
    );
  /** Replaces a folder's journal, on disk before anything relies on it. */
  const writeJournal = async (folder: string, journal: Journal) => {
    const path = journalOf(folder);
    await mkdir(dirname(path), { recursive: true });
    const file = await open(`${path}.tmp`, 'w');
    try {
      await file.writeFile(JSON.stringify(journal));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(`${path}.tmp`, path);
    // Windows can't open a folder to sync it.
    if (process.platform === 'win32') return;
    const parent = await open(dirname(path), 'r');
    await parent.sync().finally(() => parent.close());
  };
  /**
   * Deletes `work`. The journal drops its moves first: a half-deleted `work`
   * must never be used to undo them.
   */
  const finish = async (folder: string, work: string) => {
    await writeJournal(folder, { work });
    await rm(work, { recursive: true, force: true });
    await rm(journalOf(folder), { force: true });
  };
  /** Undoes and cleans up what a failure or crash left in `folder`. */
  const recover = async (folder: string) => {
    // Kept while the folder is missing: its drive may only be unplugged.
    if (!(await exists(folder)) || !(await exists(journalOf(folder)))) return;
    const { work, moves } = await Schema.decodeUnknownPromise(Journal)(
      await readFile(journalOf(folder), 'utf8')
    );
    // Never let a damaged journal redirect cleanup outside this install.
    if (
      dirname(work) !== folder ||
      !/^\.ogi-(extract|discarded)-[a-f0-9-]+$/.test(basename(work)) ||
      moves?.some(
        (path) =>
          !path ||
          isAbsolute(path) ||
          path.split(sep).some((part) => part === '..' || part === '.')
      )
    )
      throw new Error(`Invalid recovery paths for ${folder}`);
    await safePath([folder], work);
    if (moves && (await exists(work))) await undoMerge(work, folder, moves);
    await finish(folder, work);
  };

  const files = Layer.effect(
    SetupFiles,
    Effect.map(Downloads, (downloads) => ({
      stageOldFiles: (directory, keep) =>
        Effect.gen(function* () {
          const folder = yield* guard(directory);
          yield* fsTry(folder, () => recover(folder));
          const kept = new Set([...keep, OLD_FILES]);
          const entries = (yield* fsTry(folder, () => readdir(folder))).filter(
            (entry) => !kept.has(entry)
          );
          if (entries.length === 0) return { staged: false, failed: 0 };
          const target = yield* oldFiles(folder);
          yield* fsTry(target, () => mkdir(target, { recursive: true }));
          // A failed move is counted, never fatal: the pipeline reverts a
          // partial stage rather than continuing on a half-moved folder.
          let failed = 0;
          for (const entry of entries)
            yield* fsTry(entry, () =>
              rename(join(folder, entry), join(target, entry))
            ).pipe(Effect.catchAll(() => Effect.sync(() => failed++)));
          return { staged: true, failed };
        }),
      revertOldFiles: (directory, replace) =>
        Effect.gen(function* () {
          const source = yield* oldFiles(directory);
          const folder = dirname(source);
          yield* fsTry(folder, () => recover(folder));
          if (!(yield* fsTry(source, () => exists(source)))) return true;
          let moved = true;
          for (const entry of yield* fsTry(source, () => readdir(source)))
            yield* fsTry(entry, async () => {
              const from = join(source, entry);
              const target = join(folder, entry);
              if (await exists(target)) {
                if (!replace) throw new Error(`Already exists: ${target}`);
                // Merged, not swapped: the addon may have moved saves out of
                // the backup into the new folder before it failed.
                if ((await lstat(from)).isDirectory())
                  return mergeInto(from, target);
                await rm(target, { recursive: true, force: true });
              }
              await rename(from, target);
            }).pipe(Effect.catchAll(() => Effect.sync(() => (moved = false))));
          if (moved)
            yield* fsTry(source, () => rm(source, { recursive: true }));
          return moved;
        }),
      discardOldFiles: (directory) =>
        oldFiles(directory).pipe(
          Effect.flatMap((source) =>
            fsTry(source, async () => {
              const folder = dirname(source);
              await recover(folder);
              if (!(await exists(source))) return;
              // Renamed first: a crash mid-delete must not leave half a
              // backup that a later revert would put over the new version.
              const work = join(folder, `.ogi-discarded-${randomUUID()}`);
              await writeJournal(folder, { work });
              await rename(source, work);
              await finish(folder, work);
            })
          )
        ),
      exists: (path) =>
        Effect.flatMap(guard(path), (target) =>
          fsTry(target, () => exists(target))
        ),
      contentRoot: (directory) =>
        Effect.gen(function* () {
          let current = (yield* guard(directory)).replace(/[/\\]+$/, '');
          for (let depth = 0; depth < MAX_CONTENT_ROOT_DEPTH; depth++) {
            const folder = current;
            const entries = yield* fsTry(folder, () =>
              readdir(folder, { withFileTypes: true })
            );
            // Dirents don't follow links, so a linked folder ends the descent.
            const [only] = entries;
            if (entries.length !== 1 || !only?.isDirectory()) break;
            current = join(current, only.name);
          }
          return current;
        }),
      findArchive: (path, kind) =>
        Effect.gen(function* () {
          const target = yield* guard(path);
          const suffixes = SUFFIXES[kind];
          const matches = (name: string) =>
            suffixes.some((suffix) => name.toLowerCase().endsWith(suffix));
          const stat = yield* fsTry(target, () =>
            lstat(target).catch((error: unknown) =>
              isMissing(error) ? null : Promise.reject(error)
            )
          );
          if (!stat) return null;
          if (stat.isFile()) return matches(target) ? target : null;
          if (!stat.isDirectory()) return null;
          // Sorted so a multi-part RAR or 7z starts from its first part.
          const match = (yield* fsTry(target, () =>
            readdir(target, { withFileTypes: true })
          ))
            .filter((entry) => entry.isFile() && matches(entry.name))
            .map((entry) => entry.name)
            .sort()[0];
          return match ? join(target, match) : null;
        }),
      extract: (id, archive, outputDir) =>
        Effect.gen(function* () {
          const source = yield* guard(archive);
          const output = yield* guard(outputDir);
          yield* abortable(output, () => recover(output));
          const stat = yield* fsTry(source, () => lstat(source));
          if (!stat.isFile())
            return yield* new FileSystemError({
              message: 'Archive is not a regular file',
              path: source,
            });
          yield* downloads.log(id, [`Extracting ${source}`]);
          const command = yield* fsTry(source, async () =>
            nativeExtractor(source)
          );
          // tar and 7z run here; ogi-addon picks the tool for zip and rar.
          // Either extracts into a staging folder inside `output`, which is
          // checked for escaping links and then merged in: only what this
          // archive brought is ever dropped, and folders already there keep
          // what it lacks. Failing or aborting undoes the merge.
          if (command)
            yield* downloads.report(id, {
              phase: 'Extracting archive',
              progress: null,
            });
          // Per-file callbacks fire thousands of times; stage changes and
          // completion always get through.
          let last = 0;
          let lastStage = '';
          const onProgress = (
            progress: number | null,
            stage: 'extracting' | 'moving'
          ) => {
            const now = Date.now();
            if (stage === lastStage && progress !== 1 && now - last < 100)
              return;
            last = now;
            lastStage = stage;
            Effect.runFork(
              downloads.report(id, {
                phase:
                  stage === 'moving' ? 'Moving files' : 'Extracting archive',
                progress,
              })
            );
          };
          const dropped = yield* abortable(output, async (signal) => {
            const work = join(output, `.ogi-extract-${randomUUID()}`);
            const staging = join(work, 'new');
            let dropped: string[] = [];
            await writeJournal(output, { work });
            try {
              await mkdir(staging, { recursive: true });
              if (command) await extractNative(command, staging, signal);
              else await extraction(source, staging, onProgress, signal);
              dropped = await dropEscapingLinks(staging, output);
              // Re-check: the extraction must not have swapped in a link.
              await safePath(await roots(), output);
              // A RAR extracts beside an update's backup, which a failed
              // setup still needs untouched.
              if (
                (await exists(join(output, OLD_FILES))) &&
                (await readdir(staging)).some(
                  (name) => name.toLowerCase() === OLD_FILES
                )
              )
                throw new Error(
                  `The archive has its own ${OLD_FILES}, which would overwrite the one in ${output}`
                );
              const moves = await planMerge(staging, output);
              // Not recursive: fails if the archive got something in there.
              await mkdir(join(work, 'old'));
              await writeJournal(output, { work, moves });
              await merge(work, output, moves, signal);
            } catch (error) {
              await recover(output);
              throw error;
            }
            await finish(output, work);
            return dropped.map((path) => join(output, relative(staging, path)));
          });
          if (dropped.length)
            yield* downloads.log(id, [
              `Removed ${dropped.length} link(s) pointing outside the game`,
            ]);
          yield* downloads.report(id, { phase: null });
          return output;
        }),
      // A paused direct download's part file (and its identity) goes with
      // its target.
      remove: (paths) =>
        Effect.forEach(
          paths.flatMap((path) => [path, partOf(path), identityOf(path)]),
          (path) =>
            guard(path).pipe(
              Effect.flatMap((target) =>
                fsTry(target, () =>
                  rm(target, { recursive: true, force: true })
                )
              ),
              // One bad path must not keep the rest on disk.
              Effect.ignore
            ),
          { discard: true }
        ),
    }))
  );

  /**
   * A setup result this host can launch: an existing regular file, which may
   * live outside the game's folder (an emulator addon pointing at its
   * emulator) and outside the download roots (an `empty` addon pointing at
   * an existing install). A Windows executable needs UMU, so only Linux and
   * Windows take one. On POSIX a native file inside the game's folder and
   * under the download roots gets its execute bits, since plain HTTP
   * downloads arrive without them; anything else is left as it is.
   */
  const launchable = (
    appID: number,
    setup: Pick<LibraryInfo, 'cwd' | 'launchExecutable'>
  ) =>
    Effect.gen(function* () {
      const reject = (message: string) =>
        new LibraryError({ gameId: appID, message });
      const windows = setup.launchExecutable.toLowerCase().endsWith('.exe');
      if (windows && process.platform === 'darwin')
        return yield* reject('Windows games are not supported on macOS');
      yield* Effect.tryPromise({
        try: async () => {
          if (!isAbsolute(setup.cwd))
            throw new Error(`Not an absolute folder: ${setup.cwd}`);
          const cwd = await realpath(setup.cwd);
          if (!(await stat(cwd)).isDirectory())
            throw new Error(`Not a folder: ${cwd}`);
          const executable = await realpath(
            resolve(setup.cwd, setup.launchExecutable)
          );
          const info = await stat(executable);
          if (!info.isFile()) throw new Error(`Not a file: ${executable}`);
          const child = relative(cwd, executable);
          const inGame =
            !!child && !isAbsolute(child) && child.split(sep)[0] !== '..';
          // Give execute to whoever can read it, as `chmod +x` would.
          if (
            inGame &&
            !windows &&
            process.platform !== 'win32' &&
            (info.mode & 0o100) === 0
          ) {
            const owned = await safePath(await roots(), executable).catch(
              () => null
            );
            if (owned)
              await chmod(owned, info.mode | ((info.mode & 0o444) >> 2));
          }
        },
        catch: (cause) => reject(`Cannot launch game: ${formatError(cause)}`),
      });
    });

  /** Adds UMU (and its prefix) for Windows games on Linux. */
  const configure = (appID: number, info: LibraryInfo) =>
    Effect.try({
      try: () => withUmuConfig(info),
      catch: (cause) =>
        new LibraryError({ gameId: appID, message: formatError(cause) }),
    });

  const installer = Layer.effect(
    Installer,
    Effect.gen(function* () {
      const library = yield* Library;
      const events = yield* Events;
      const downloads = yield* Downloads;
      const context = yield* Effect.context<
        Library | Events | Settings | Prompts
      >();
      const save = (info: LibraryInfo) =>
        library.save(info).pipe(
          Effect.mapError(
            (error) =>
              new LibraryError({
                gameId: info.appID,
                message: formatError(error),
              })
          )
        );
      /** On a Steam Deck, a UMU game gets its Steam shortcut in the background. */
      const addToDeck = (appID: number) =>
        Effect.forkDaemon(
          addDeckGameToSteam(appID).pipe(Effect.provide(context))
        ).pipe(Effect.asVoid);
      return {
        install: (setup) =>
          Effect.gen(function* () {
            yield* launchable(setup.appID, setup);
            const info = yield* configure(setup.appID, setup);
            yield* save(info);
            // Redistributables run in the UMU prefix or on Windows; a native
            // Linux or macOS game has nowhere to run them.
            const canInstall = info.umu || process.platform === 'win32';
            if (info.redistributables?.length && canInstall)
              return 'needs-redistributables' as const;
            if (info.umu) yield* addToDeck(info.appID);
            return 'installed' as const;
          }),
        update: (
          appID: number,
          setup: SetupEventResponse,
          addonSource: string
        ) =>
          Effect.gen(function* () {
            const existing = yield* library.get(appID).pipe(
              Effect.mapError(
                (error) =>
                  new LibraryError({
                    gameId: appID,
                    message: formatError(error),
                  })
              )
            );
            if (!existing)
              return yield* new LibraryError({
                gameId: appID,
                message: 'App not found in library',
              });
            const next: LibraryInfo = {
              ...existing,
              version: setup.version,
              cwd: setup.cwd,
              launchExecutable: setup.launchExecutable,
              addonsource: addonSource,
              ...(setup.launchArguments !== undefined && {
                launchArguments: setup.launchArguments,
              }),
              ...(setup.launchEnv !== undefined && {
                launchEnv: setup.launchEnv,
              }),
              // The addon's UMU settings layer over the user's (Proton,
              // DLL overrides, Steam shortcut ids); the prefix stays put.
              ...(setup.umu !== undefined && {
                umu: {
                  ...existing.umu,
                  ...setup.umu,
                  winePrefixPath: existing.umu?.winePrefixPath,
                },
              }),
            };
            yield* launchable(appID, next);
            const configured = yield* configure(appID, next);
            // A game turning Windows on Linux keeps any legacy Wine prefix
            // and Steam compatdata, and gets its Steam shortcut back.
            if (configured.umu && !existing.umu)
              return yield* ensureUmuGame(appID, dataDir, {
                updates: { ...next, umu: configured.umu },
              }).pipe(Effect.provide(context), Effect.asVoid);
            yield* save(configured);
          }),
        redistributables: (appID: number, downloadId: string) =>
          installRedistributables(appID, dataDir, (progress) =>
            downloads.report(downloadId, {
              progress: progress.overallProgress / 100,
              ...(progress.redistributableName && {
                phase: `Installing ${progress.redistributableName}`,
              }),
              ...(progress.kind === 'done' && { phase: null }),
            })
          ).pipe(
            Effect.provideService(Library, library),
            Effect.provideService(Events, events),
            Effect.flatMap((result) =>
              result === 'not-found'
                ? Effect.fail(
                    new LibraryError({
                      gameId: appID,
                      message: 'Game not found',
                    })
                  )
                : addToDeck(appID).pipe(Effect.as(result))
            ),
            Effect.mapError(
              (error) =>
                new LibraryError({ gameId: appID, message: error.message })
            )
          ),
      };
    })
  );

  return Layer.merge(files, installer);
};
