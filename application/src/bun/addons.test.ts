import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventsLive, PromptsLive } from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { AddonRuntime, addonRuntime, devAddonServer } from './addons';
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
