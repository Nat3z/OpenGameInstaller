import { expect, test } from 'bun:test';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { gameProcessSpec } from '../src/lib/umu.js';

const game = (overrides: Partial<LibraryInfo>): LibraryInfo =>
  ({
    appID: 7,
    name: 'Game',
    version: '1',
    cwd: '/games/game',
    launchExecutable: 'Game.exe',
    ...overrides,
  }) as LibraryInfo;

test('UMU launches merge DLL overrides and drop managed env from arguments', () => {
  const spec = gameProcessSpec(
    game({
      launchArguments:
        'WINEDLLOVERRIDES="dinput8=n,b" WINEPREFIX=/old %command% -windowed',
      launchEnv: { PROTONPATH: 'umu-proton', CUSTOM: 'kept' },
      umu: {
        umuId: 'steam:42',
        dllOverrides: ['dxgi.dll'],
        winePrefixPath: '/prefixes/umu-42',
      },
    }),
    '/bin/umu-run'
  );
  expect(spec.command).toBe('/bin/umu-run');
  expect(spec.args).toEqual(['/games/game/Game.exe', '-windowed']);
  expect(spec.env).toMatchObject({
    GAMEID: 'umu-42',
    WINEPREFIX: '/prefixes/umu-42',
    WINEDLLOVERRIDES: 'dxgi=n,b;dinput8=n,b',
    PROTON_USE_XALIA: '0',
    CUSTOM: 'kept',
  });
  // `umu-proton` means UMU's default Proton.
  expect(spec.env.PROTONPATH).toBeUndefined();
});

test('native games run their own executable', () => {
  const spec = gameProcessSpec(
    game({ launchExecutable: 'run.sh', launchArguments: '--fast' }),
    '/bin/umu-run'
  );
  expect(spec.env.GAMEID).toBeUndefined();
  expect(spec.cwd).toBe('/games/game');
});

test('native launches resolve paths but keep bare commands', () => {
  const command = (launchExecutable: string) =>
    gameProcessSpec(game({ launchExecutable })).command;
  expect(command('bin/game')).toBe('/games/game/bin/game');
  expect(command('java')).toBe('java');
});
