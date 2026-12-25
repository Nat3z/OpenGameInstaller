import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddonConnection } from '@ogi-sdk/addon-server';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { EventsLive, PromptsLive } from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import {
  AddonRuntime,
  addonRuntime,
  devAddonServer,
  installedFolders,
  runAddonSetup,
  runLaunchHooks,
} from './addons';
import { storage } from './storage';

let directory: string | undefined;
const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/** A port nothing is listening on right now. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test('only a full ogi dev pair is used', () => {
  expect(devAddonServer({ OGI_ADDON_SERVER_PORT: '9000' })).toBeUndefined();
  expect(
    devAddonServer({ OGI_ADDON_SERVER_PORT: 'x', OGI_ADDON_SERVER_SECRET: 's' })
  ).toBeUndefined();
  expect(
    devAddonServer({
      OGI_ADDON_SERVER_PORT: '9000',
      OGI_ADDON_SERVER_SECRET: 's',
    })
  ).toEqual({ port: 9000, secret: 's', addons: [] });
  expect(
    devAddonServer({
      OGI_ADDON_SERVER_PORT: '9000',
      OGI_ADDON_SERVER_SECRET: 's',
      OGI_DEV_ADDONS: JSON.stringify([{ secret: 'a', path: '/addon' }]),
    })?.addons
  ).toEqual([{ secret: 'a', path: '/addon' }]);
});

test("under ogi dev the host serves addons on the CLI's port and secret", async () => {
  const profile = mkdtempSync(join(tmpdir(), 'ogi-dev-'));
  directory = profile;
  const port = await freePort();
  process.env.OGI_ADDON_SERVER_PORT = String(port);
  process.env.OGI_ADDON_SERVER_SECRET = 'dev-secret';
  process.env.OGI_DEV_ADDONS = JSON.stringify([
    { secret: 'addon-secret', path: '/addon' },
  ]);
  const accepts = await Effect.runPromise(
    Effect.flatMap(AddonRuntime, ({ server }) =>
      Effect.promise(async () => {
        const health = await fetch(`http://127.0.0.1:${port}/health`);
        return (
          health.ok &&
          server.acceptsSecret('dev-secret') &&
          server.acceptsSecret('addon-secret')
        );
      })
    ).pipe(
      Effect.provide(
        addonRuntime(profile).pipe(
          Layer.provide(Layer.mergeAll(EventsLive, PromptsLive)),
          Layer.provide(storage(profile))
        )
      ),
      Effect.scoped
    )
  );
  expect(accepts).toBe(true);
});

test('linked addons start; a restored one without its log sets up first', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'ogi-addons-'));
  directory = profile;
  const root = join(profile, 'addons');
  const addon = (path: string, installed: boolean) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'addon.json'),
      JSON.stringify({
        author: 'me',
        scripts: { setup: 'echo set up', run: 'true' },
      })
    );
    if (installed) writeFileSync(join(path, 'installation.log'), '');
  };
  addon(join(root, 'linked'), true);
  addon(join(root, 'restored'), false);
  addon(join(root, 'unlinked'), true);
  addon(join(profile, 'checkout'), true);
  const folders = await Effect.runPromise(
    installedFolders(root, [
      'git@https://example.com/me/linked',
      'git@https://example.com/me/restored',
      `local@${join(profile, 'checkout')}`,
    ]).pipe(Effect.provide(EventsLive))
  );
  expect(
    folders
      .map(({ path, needsSetup }) => [path, needsSetup])
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  ).toEqual(
    [
      [join(root, 'linked'), false],
      [join(root, 'restored'), true],
      [join(profile, 'checkout'), false],
    ].sort(([a], [b]) => String(a).localeCompare(String(b)))
  );
  await Effect.runPromise(
    runAddonSetup(join(root, 'restored'), 'restored').pipe(
      Effect.provide(EventsLive)
    )
  );
  expect(
    readFileSync(join(root, 'restored', 'installation.log'), 'utf8')
  ).toContain('set up');
});

test('every launch hook runs and their errors come back together', async () => {
  const ran: string[] = [];
  const addon = (
    id: string,
    events: string[],
    statusError?: string
  ): AddonConnection =>
    ({
      addonInfo: { id, name: id },
      eventsAvailable: events,
      events: {
        launchApp: () =>
          Effect.sync(() => {
            ran.push(id);
            return { statusError };
          }),
      },
    }) as unknown as AddonConnection;
  // Announces its events only once configured, like a real addon.
  const late = addon('late', []);
  const result = await Effect.runPromise(
    Effect.either(
      runLaunchHooks(
        [
          addon('silent', []),
          addon('broken', ['launch-app'], 'no saves'),
          addon('other', ['launch-app'], 'offline'),
          addon('fine', ['launch-app']),
          late,
        ],
        { appID: 1 } as LibraryInfo,
        'pre',
        (connection) =>
          Effect.sync(() => {
            if (connection === late) late.eventsAvailable.push('launch-app');
          })
      )
    )
  );
  expect(ran.sort()).toEqual(['broken', 'fine', 'late', 'other']);
  expect(result._tag).toBe('Left');
  if (result._tag === 'Left')
    expect(result.left.message).toBe('broken: no saves\nother: offline');
});
