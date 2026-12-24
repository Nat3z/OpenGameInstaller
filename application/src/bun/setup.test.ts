import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  DownloadsLive,
  EventsLive,
  Installer,
  LibraryLive,
  LibraryStore,
  PromptsLive,
  SetupFiles,
} from '@ogi-sdk/core';
import { Effect, Fiber, Layer } from 'effect';
import { Settings } from '../lib/settings-service';
import { nativeSetup } from './setup';

let root: string;
let outside: string;
let saved: Map<number, LibraryInfo>;
/** The download roots as the host reads them per step; `root` by default. */
let roots: () => string[];

const setupLayer = () =>
  nativeSetup(async () => roots(), root).pipe(
    Layer.provide(EventsLive),
    Layer.provide(DownloadsLive),
    Layer.provide(PromptsLive),
    // Only a Steam lookup reads settings; these tests never reach one.
    Layer.provide(Layer.succeed(Settings, {} as Settings['Type'])),
    Layer.provide(
      LibraryLive.pipe(
        Layer.provide(
          Layer.succeed(LibraryStore, {
            get: (id) => Effect.sync(() => saved.get(id) ?? null),
            list: Effect.sync(() => [...saved.values()]),
            save: (info) => Effect.sync(() => void saved.set(info.appID, info)),
            markLaunched: () => Effect.void,
            stageRemoval: () => Effect.die('unused'),
          })
        )
      )
    )
  );

const run = <A, E>(effect: Effect.Effect<A, E, SetupFiles | Installer>) =>
  Effect.runPromise(effect.pipe(Effect.provide(setupLayer())));
const files = Effect.flatMap(SetupFiles, Effect.succeed);
const installer = Effect.flatMap(Installer, Effect.succeed);

const game = (cwd: string, launchExecutable: string): LibraryInfo => ({
  name: 'Game',
  version: '1',
  cwd,
  appID: 7,
  launchExecutable,
  capsuleImage: '',
  coverImage: '',
  storefront: 'steam',
  addonsource: 'addon',
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-setup-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-outside-')));
  writeFileSync(join(outside, 'keep'), 'x');
  saved = new Map();
  roots = () => [root];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('path guard', () => {
  test('refuses the root, escapes and symlinked parents', async () => {
    symlinkSync(outside, join(root, 'link'));
    for (const path of [
      root,
      join(root, '..'),
      outside,
      join(root, 'link', 'keep'),
    ])
      await expect(
        run(Effect.flatMap(files, (f) => f.discardOldFiles(path)))
      ).rejects.toThrow();
    await run(
      Effect.flatMap(files, (f) => f.remove([join(root, 'link', 'keep'), root]))
    );
    expect(existsSync(join(outside, 'keep'))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });
});

describe('download roots', () => {
  test('are read per step and include earlier locations', async () => {
    const before = join(outside, 'Old');
    mkdirSync(before);
    writeFileSync(join(before, 'old.bin'), 'old');
    await expect(
      run(Effect.flatMap(files, (f) => f.stageOldFiles(before, [])))
    ).rejects.toThrow();
    // A record started under `outside`, then the location moved to `root`.
    roots = () => [root, outside];
    expect(
      await run(Effect.flatMap(files, (f) => f.stageOldFiles(before, [])))
    ).toEqual({ staged: true, failed: 0 });
  });

  test('a symlinked root (a game folder on another drive) works', async () => {
    const linked = join(outside, 'Games');
    symlinkSync(root, linked);
    roots = () => [linked];
    const folder = join(linked, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'old.bin'), 'old');
    expect(
      await run(Effect.flatMap(files, (f) => f.stageOldFiles(folder, [])))
    ).toEqual({ staged: true, failed: 0 });
    // Links below the root are still refused.
    symlinkSync(outside, join(linked, 'escape'));
    await expect(
      run(
        Effect.flatMap(files, (f) =>
          f.discardOldFiles(join(linked, 'escape', 'x'))
        )
      )
    ).rejects.toThrow();
  });
});

describe('staging', () => {
  test('stages, reverts and discards old files', async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'old.bin'), 'old');
    writeFileSync(join(folder, 'new.zip'), 'new');
    const staged = await run(
      Effect.flatMap(files, (f) => f.stageOldFiles(folder, ['new.zip']))
    );
    expect(staged).toEqual({ staged: true, failed: 0 });
    expect(readdirSync(folder).sort()).toEqual(['new.zip', 'old_files']);

    expect(
      await run(Effect.flatMap(files, (f) => f.revertOldFiles(folder, false)))
    ).toBe(true);
    expect(readdirSync(folder).sort()).toEqual(['new.zip', 'old.bin']);

    await run(
      Effect.flatMap(files, (f) => f.stageOldFiles(folder, ['new.zip']))
    );
    // Only the backup goes, not a folder that merely looks like ours.
    mkdirSync(join(folder, '.ogi-discarded'));
    await run(Effect.flatMap(files, (f) => f.discardOldFiles(folder)));
    expect(readdirSync(folder).sort()).toEqual(['.ogi-discarded', 'new.zip']);
  });

  test('a revert merges over what an update wrote, keeping moved saves', async () => {
    const folder = join(root, 'Game');
    mkdirSync(join(folder, 'old_files', 'data'), { recursive: true });
    writeFileSync(join(folder, 'old_files', 'data', 'a.pak'), 'old');
    mkdirSync(join(folder, 'data'));
    writeFileSync(join(folder, 'data', 'a.pak'), 'new');
    writeFileSync(join(folder, 'data', 'slot1.sav'), 'progress');
    const pak = () => Bun.file(join(folder, 'data', 'a.pak')).text();
    const revert = (replace: boolean) =>
      run(Effect.flatMap(files, (f) => f.revertOldFiles(folder, replace)));
    expect(await revert(false)).toBe(false);
    expect(await pak()).toBe('new');
    expect(await revert(true)).toBe(true);
    expect(readdirSync(folder)).toEqual(['data']);
    expect(await pak()).toBe('old');
    expect(existsSync(join(folder, 'data', 'slot1.sav'))).toBe(true);
  });

  test('a linked old_files never moves the game out of the root', async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'old.bin'), 'old');
    symlinkSync(outside, join(folder, 'old_files'));
    for (const step of [
      (f: SetupFiles['Type']) => f.stageOldFiles(folder, []),
      (f: SetupFiles['Type']) => f.revertOldFiles(folder, true),
      (f: SetupFiles['Type']) => f.discardOldFiles(folder),
    ])
      await expect(run(Effect.flatMap(files, step))).rejects.toThrow();
    expect(existsSync(join(folder, 'old.bin'))).toBe(true);
    expect(readdirSync(outside)).toEqual(['keep']);
  });
});

describe('extraction', () => {
  test('extracts a zip and finds its content root', async () => {
    const folder = join(root, 'Game');
    mkdirSync(join(folder, 'src', 'Inner'), { recursive: true });
    writeFileSync(join(folder, 'src', 'Inner', 'run.sh'), '#!/bin/sh\n');
    Bun.spawnSync(
      [
        'python3',
        '-I',
        '-m',
        'zipfile',
        '-c',
        join(folder, 'game.zip'),
        'Inner',
      ],
      {
        cwd: join(folder, 'src'),
      }
    );
    rmSync(join(folder, 'src'), { recursive: true });

    const archive = await run(
      Effect.flatMap(files, (f) => f.findArchive(folder, 'zip'))
    );
    expect(archive).toBe(join(folder, 'game.zip'));
    const output = await run(
      Effect.flatMap(files, (f) =>
        f.extract('dl', join(folder, 'game.zip'), join(folder, 'game'))
      )
    );
    const content = await run(
      Effect.flatMap(files, (f) => f.contentRoot(output))
    );
    expect(content).toBe(join(folder, 'game', 'Inner'));
    expect(existsSync(join(content, 'run.sh'))).toBe(true);
  });
});

const extractWith = async (kind: '7z' | 'tar', name: string) => {
  const folder = join(root, 'Game');
  const output = await run(
    Effect.flatMap(files, (f) =>
      f
        .findArchive(folder, kind)
        .pipe(
          Effect.flatMap((archive) =>
            f.extract('dl', archive ?? '', join(folder, name))
          )
        )
    )
  );
  expect(readdirSync(output)).toEqual(['Inner']);
  expect(existsSync(join(output, 'Inner', 'run.sh'))).toBe(true);
};

describe('cancelled extraction', () => {
  test('a damaged journal cannot discard an unrelated folder', async () => {
    const folder = join(root, 'Game');
    const key = createHash('sha256').update(folder).digest('hex');
    mkdirSync(folder);
    mkdirSync(join(root, 'setup-journal'));
    writeFileSync(
      join(root, 'setup-journal', `${key}.json`),
      JSON.stringify({ work: outside })
    );
    await expect(
      run(Effect.flatMap(files, (f) => f.discardOldFiles(folder)))
    ).rejects.toThrow('Invalid recovery paths');
    expect(existsSync(outside)).toBe(true);
  });

  test('undoes a crashed merge, touching only its own files', async () => {
    const folder = join(root, 'Game');
    const work = join(folder, '.ogi-extract-1');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    // `added` and `data/a.pak` were moved in, `data/b.pak` only parked and
    // `data/c.pak` not reached yet.
    write(join(folder, 'added', 'x'), 'new');
    write(join(folder, 'data', 'a.pak'), 'new');
    write(join(folder, 'data', 'c.pak'), 'old');
    write(join(folder, 'data', 'slot1.sav'), 'progress');
    write(join(folder, '.ogi-extract', 'old', 'data', 'a.pak'), 'kept');
    write(join(work, 'new', 'data', 'b.pak'), 'new');
    write(join(work, 'new', 'data', 'c.pak'), 'new');
    write(join(work, 'old', 'data', 'a.pak'), 'old');
    write(join(work, 'old', 'data', 'b.pak'), 'old');
    const key = createHash('sha256').update(folder).digest('hex');
    write(
      join(root, 'setup-journal', `${key}.json`),
      JSON.stringify({
        work,
        moves: ['added', 'data/a.pak', 'data/b.pak', 'data/c.pak'],
      })
    );
    write(join(folder, 'bad.tar'), 'not a tar');
    await expect(
      run(
        Effect.flatMap(files, (f) =>
          f.extract('dl', join(folder, 'bad.tar'), folder)
        )
      )
    ).rejects.toThrow();
    expect(readdirSync(folder).sort()).toEqual([
      '.ogi-extract',
      'bad.tar',
      'data',
    ]);
    for (const name of ['a.pak', 'b.pak', 'c.pak'])
      expect(await Bun.file(join(folder, 'data', name)).text()).toBe('old');
    expect(existsSync(join(folder, 'data', 'slot1.sav'))).toBe(true);
    expect(existsSync(join(folder, '.ogi-extract', 'old', 'data'))).toBe(true);
    expect(readdirSync(join(root, 'setup-journal'))).toEqual([]);
  });

  test("an archive's own old_files never reaches the backup", async () => {
    const folder = join(root, 'Game');
    mkdirSync(join(folder, 'old_files'), { recursive: true });
    writeFileSync(join(folder, 'old_files', 'a.pak'), 'new');
    Bun.spawnSync(['tar', '-cf', 'game.tar', 'old_files'], { cwd: folder });
    writeFileSync(join(folder, 'old_files', 'a.pak'), 'old');
    await expect(
      run(
        Effect.flatMap(files, (f) =>
          f.extract('dl', join(folder, 'game.tar'), folder)
        )
      )
    ).rejects.toThrow('old_files');
    expect(readdirSync(folder).sort()).toEqual(['game.tar', 'old_files']);
    expect(await Bun.file(join(folder, 'old_files', 'a.pak')).text()).toBe(
      'old'
    );
  });

  test('kills the extractor before the folder can be removed', async () => {
    // A fake 7z that would keep writing: only a kill stops it.
    const bin = join(outside, 'bin');
    mkdirSync(bin);
    const marker = join(outside, 'started');
    writeFileSync(
      join(bin, '7z'),
      `#!/bin/sh\ntouch "${marker}"\nwhile :; do sleep 0.05; done\n`,
      { mode: 0o755 }
    );
    const folder = join(root, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'game.7z'), '');
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const fiber = Effect.runFork(
        Effect.flatMap(files, (f) =>
          f.extract('dl', join(folder, 'game.7z'), join(folder, 'game'))
        ).pipe(Effect.provide(setupLayer()))
      );
      while (!existsSync(marker)) await Bun.sleep(10);
      await Effect.runPromise(Fiber.interrupt(fiber));
      const running = Bun.spawnSync(['pgrep', '-f', `${bin}/7z`]);
      expect(running.stdout.toString().trim()).toBe('');
      // Its staging folder is gone too, so nothing is left writing into it.
      expect(readdirSync(join(folder, 'game'))).toEqual([]);
    } finally {
      process.env.PATH = path;
    }
  });
});

describe('native extraction', () => {
  beforeEach(() => {
    mkdirSync(join(root, 'Game', 'src', 'Inner'), { recursive: true });
    writeFileSync(join(root, 'Game', 'src', 'Inner', 'run.sh'), '#!/bin/sh\n');
  });

  test('extracts a tar.gz', async () => {
    const folder = join(root, 'Game');
    Bun.spawnSync(['tar', '-czf', join(folder, 'game.tar.gz'), 'Inner'], {
      cwd: join(folder, 'src'),
    });
    await extractWith('tar', 'game');
  });

  test('keeps links inside the game and drops ones that escape it', async () => {
    const folder = join(root, 'Game');
    const inner = join(folder, 'src', 'Inner');
    mkdirSync(join(inner, 'lib'));
    mkdirSync(join(inner, 'bin'));
    writeFileSync(join(inner, 'lib', 'libfoo.so'), '');
    symlinkSync('../lib/libfoo.so', join(inner, 'bin', 'libfoo.so'));
    symlinkSync(join(outside, 'keep'), join(inner, 'bin', 'escape'));
    // Textually `game` itself, really its parent: `self` is `bin`.
    symlinkSync('.', join(inner, 'bin', 'self'));
    symlinkSync('self/../../..', join(inner, 'bin', 'chain'));
    symlinkSync('missing', join(inner, 'bin', 'broken'));
    Bun.spawnSync(['tar', '-cf', join(folder, 'game.tar'), 'Inner'], {
      cwd: join(folder, 'src'),
    });
    const output = await run(
      Effect.flatMap(files, (f) =>
        f.extract('dl', join(folder, 'game.tar'), join(folder, 'game'))
      )
    );
    expect(readdirSync(join(output, 'Inner', 'bin')).sort()).toEqual([
      'libfoo.so',
      'self',
    ]);
  });

  test("keeps a patch's links to files only the installed game has", async () => {
    const folder = join(root, 'Game');
    const inner = join(folder, 'src', 'Inner');
    mkdirSync(join(inner, 'bin'));
    symlinkSync('../lib/libfoo.so', join(inner, 'bin', 'libfoo.so'));
    // Through the user's own link out of the game: still an escape.
    symlinkSync('../mods/keep', join(inner, 'bin', 'mod'));
    Bun.spawnSync(['tar', '-cf', join(folder, 'patch.tar'), 'Inner'], {
      cwd: join(folder, 'src'),
    });
    const installed = join(folder, 'game', 'Inner');
    mkdirSync(join(installed, 'lib'), { recursive: true });
    writeFileSync(join(installed, 'lib', 'libfoo.so'), '');
    symlinkSync(outside, join(installed, 'mods'));
    await run(
      Effect.flatMap(files, (f) =>
        f.extract('dl', join(folder, 'patch.tar'), join(folder, 'game'))
      )
    );
    expect(readdirSync(join(installed, 'bin'))).toEqual(['libfoo.so']);
  });

  test('merges into a folder already there, leaving its own links alone', async () => {
    const folder = join(root, 'Game');
    const inner = join(folder, 'src', 'Inner');
    mkdirSync(join(inner, 'saves'));
    writeFileSync(join(inner, 'saves', 'default.cfg'), 'new');
    Bun.spawnSync(['tar', '-cf', join(folder, 'game.tar'), 'Inner'], {
      cwd: join(folder, 'src'),
    });
    // An in-place update: the install already has saves, a mod and a link
    // out of the game the user made.
    const installed = join(folder, 'game', 'Inner');
    mkdirSync(join(installed, 'saves'), { recursive: true });
    writeFileSync(join(installed, 'saves', 'slot1.sav'), 'progress');
    writeFileSync(join(installed, 'saves', 'default.cfg'), 'old');
    symlinkSync(join(outside, 'keep'), join(installed, 'mods'));
    await run(
      Effect.flatMap(files, (f) =>
        f.extract('dl', join(folder, 'game.tar'), join(folder, 'game'))
      )
    );
    expect(readdirSync(join(installed, 'saves')).sort()).toEqual([
      'default.cfg',
      'slot1.sav',
    ]);
    expect(Bun.file(join(installed, 'saves', 'default.cfg')).size).toBe(3);
    expect(existsSync(join(installed, 'mods'))).toBe(true);
    expect(existsSync(join(installed, 'run.sh'))).toBe(true);
  });

  const sevenZip = ['7z', '7zz', '7za'].find((name) => Bun.which(name));
  test.skipIf(!sevenZip)(
    'extracts a multipart 7z from its first part',
    async () => {
      const folder = join(root, 'Game');
      Bun.spawnSync(
        [sevenZip ?? '7z', 'a', '-v1k', join(folder, 'game.7z'), 'Inner'],
        {
          cwd: join(folder, 'src'),
        }
      );
      await extractWith('7z', 'game');
    }
  );
});

describe('installer', () => {
  test('saves a native game and makes its executable runnable', async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'run.sh'), '#!/bin/sh\n', { mode: 0o644 });
    expect(
      await run(
        Effect.flatMap(installer, (i) => i.install(game(folder, 'run.sh')))
      )
    ).toBe('installed');
    expect(saved.get(7)?.cwd).toBe(folder);
    if (process.platform !== 'win32')
      expect(statSync(join(folder, 'run.sh')).mode & 0o111).toBe(0o111);

    writeFileSync(join(folder, 'run2.sh'), '#!/bin/sh\n');
    await run(
      Effect.flatMap(installer, (i) =>
        i.update(
          7,
          { version: '2', cwd: folder, launchExecutable: 'run2.sh' },
          'addon'
        )
      )
    );
    expect(saved.get(7)).toMatchObject({
      version: '2',
      launchExecutable: 'run2.sh',
      name: 'Game',
    });
  });

  test("an update keeps the user's UMU settings and prefix", async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    writeFileSync(join(folder, 'Game.exe'), '');
    const umu = {
      umuId: 'umu:7',
      protonVersion: 'GE-Proton9-20',
      dllOverrides: ['dinput8'],
      steamShortcutId: 42,
      winePrefixPath: join(outside, 'prefix'),
    };
    saved.set(7, { ...game(folder, 'Game.exe'), umu });
    await run(
      Effect.flatMap(installer, (i) =>
        i.update(
          7,
          {
            version: '2',
            cwd: folder,
            launchExecutable: 'Game.exe',
            umu: { umuId: 'umu:7', store: 'egs', winePrefixPath: '/elsewhere' },
          },
          'addon'
        )
      )
    );
    expect(saved.get(7)?.umu).toEqual({ ...umu, store: 'egs' });
  });

  test('accepts a linked executable inside the game and games outside the roots', async () => {
    const folder = join(outside, 'Installed');
    mkdirSync(join(folder, 'bin'), { recursive: true });
    writeFileSync(join(folder, 'bin', 'game.x86_64'), '', { mode: 0o755 });
    symlinkSync('bin/game.x86_64', join(folder, 'game'));
    expect(
      await run(
        Effect.flatMap(installer, (i) => i.install(game(folder, 'game')))
      )
    ).toBe('installed');
  });

  test('an emulator outside the game folder launches but keeps its mode', async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    const emulator = join(root, 'emulator');
    writeFileSync(emulator, '', { mode: 0o644 });
    expect(
      await run(
        Effect.flatMap(installer, (i) => i.install(game(folder, emulator)))
      )
    ).toBe('installed');
    expect(statSync(emulator).mode & 0o111).toBe(0);
  });

  test('rejects what this host cannot run', async () => {
    const folder = join(root, 'Game');
    mkdirSync(folder);
    mkdirSync(join(folder, 'data'));
    writeFileSync(join(folder, 'run.sh'), '');
    const rejected = [
      game(folder, 'data'),
      game(folder, 'missing'),
      ...(process.platform === 'darwin' ? [game(folder, 'Game.exe')] : []),
    ];
    for (const info of rejected)
      await expect(
        run(Effect.flatMap(installer, (i) => i.install(info)))
      ).rejects.toThrow();
    expect(saved.size).toBe(0);
  });

  test.if(process.platform === 'linux')(
    'gives Windows games a UMU prefix and defers redistributables',
    async () => {
      const home = process.env.HOME;
      process.env.HOME = outside;
      try {
        const folder = join(root, 'Game');
        mkdirSync(folder);
        writeFileSync(join(folder, 'Game.exe'), '');
        const outcome = await run(
          Effect.flatMap(installer, (i) =>
            i.install({
              ...game(folder, 'Game.exe'),
              redistributables: [{ name: 'vcrun2022', path: 'winetricks' }],
            })
          )
        );
        expect(outcome).toBe('needs-redistributables');
        const prefix = join(outside, '.ogi-wine-prefixes', 'umu-7');
        expect(saved.get(7)?.umu).toEqual({
          umuId: 'umu:7',
          winePrefixPath: prefix,
        });
        expect(statSync(prefix).isDirectory()).toBe(true);
      } finally {
        process.env.HOME = home;
      }
    }
  );
});
