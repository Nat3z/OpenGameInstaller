import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  applyForwardedEnvironment,
  createSingleInstanceData,
  getForwardedArgv,
  parseLaunchRequestFromArgv,
} from '../src/electron/lib/single-instance-launch.js';

describe('single-instance Steam launch handoff', () => {
  test('uses the Steam environment from the second instance', () => {
    const secondaryData = createSingleInstanceData({
      OGI_STEAM_ENV: 'second-instance',
    });
    const payload = parseLaunchRequestFromArgv(
      [
        '/opt/OpenGameInstaller.AppImage',
        '--game-id=42',
        '--',
        '/usr/lib/steam/steam-launch-wrapper',
      ],
      secondaryData,
      { OGI_STEAM_ENV: 'primary-instance' }
    );

    expect(payload?.launchEnv).toEqual({
      OGI_STEAM_ENV: 'second-instance',
    });
  });

  // What Electron passes as `commandLine`: switches first, some of its own.
  const commandLine = [
    '/opt/electron',
    '--game-id=42',
    '--allow-file-access-from-files',
    '/src/application',
    '--',
    'reaper',
  ];

  test.each([
    ['packaged', ['/opt/OpenGameInstaller']],
    ['dev', ['/opt/electron', '/src/application']],
  ])('keeps the %s arguments as Steam gave them', (_name, start) => {
    const argv = [
      ...start,
      '--game-id=42',
      '--',
      '/steam/reaper',
      'AppId=9',
      '--',
      '/games/日本 Game/proton',
      '--Flag=X',
    ];
    // Electron hands the data over as a structured clone.
    const data = structuredClone(createSingleInstanceData({}, argv));
    const forwarded = getForwardedArgv(commandLine, data);
    expect(forwarded).toEqual(argv);
    expect(parseLaunchRequestFromArgv(forwarded, data)?.wrapperCommand).toBe(
      "/steam/reaper AppId\\=9 -- '/games/日本 Game/proton' --Flag\\=X"
    );
  });

  test.each([
    undefined,
    { launchEnv: {} },
    { launch: 'not deflated' },
  ])('falls back to the command line without usable arguments: %p', (data) => {
    expect(getForwardedArgv(commandLine, data)).toEqual(commandLine);
  });

  test('reads the plain environment older versions send', () => {
    const data = { launchEnv: { OGI_STEAM_ENV: 'second-instance' } };
    expect(parseLaunchRequestFromArgv(commandLine, data)?.launchEnv).toEqual(
      data.launchEnv
    );
  });

  // Hex of random bytes, so it cannot be compressed below half its length.
  const noise = (length: number): string =>
    randomBytes(length / 2).toString('hex');

  test('leaves out only the largest variables when they cannot fit', () => {
    const argv = ['/opt/OpenGameInstaller', '--game-id=42', '日本 Game'];
    const env = { SteamAppId: '9', TITLE: '日本 Game', PATH: noise(8000) };
    const data = createSingleInstanceData(
      { HUGE: noise(100_000), ...env },
      argv
    );
    expect(data.launch?.length).toBeLessThan(27 * 1024);
    expect(getForwardedArgv(commandLine, data)).toEqual(argv);
    expect(parseLaunchRequestFromArgv(argv, data, {})?.launchEnv).toEqual(env);
  });

  test('sends nothing when the arguments leave no room for a copy', () => {
    const argv = ['/opt/OpenGameInstaller', '--game-id=42', noise(24_000)];
    expect(createSingleInstanceData({ SteamAppId: '9' }, argv)).toEqual({});
  });

  test('a relaunch gets the second environment but keeps its AppImage', () => {
    const second = { SteamAppId: 'B', APPIMAGE: '/opt/second.AppImage' };
    const environment = {
      SteamAppId: 'A',
      STEAM_COMPAT_DATA_PATH: '/compat/A',
      APPIMAGE: '/opt/first.AppImage',
    };
    applyForwardedEnvironment(createSingleInstanceData(second), environment);
    expect(environment as NodeJS.ProcessEnv).toEqual({
      SteamAppId: 'B',
      APPIMAGE: '/opt/first.AppImage',
    });
  });

  test('a relaunch keeps variables that may only have been left out', () => {
    const second = { SteamAppId: 'B', HUGE: noise(100_000) };
    const environment = { SteamAppId: 'A', HUGE: 'first' };
    applyForwardedEnvironment(createSingleInstanceData(second), environment);
    expect(environment).toEqual({ SteamAppId: 'B', HUGE: 'first' });
    applyForwardedEnvironment({}, environment);
    expect(environment).toEqual({ SteamAppId: 'B', HUGE: 'first' });
  });
});
