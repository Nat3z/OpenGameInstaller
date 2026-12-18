<script lang="ts">
import { formatError, UpdateError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Effect } from 'effect';
import { hostToken, ogi } from '@/frontend/lib/core/ogi';
import { runFrontendEffect } from '@/frontend/lib/core/runtime';
import { updatesManager } from '@/frontend/states.svelte';
import {
  type AddonInfo,
  isAddonEventAvailable,
  queryConnectedAddons,
} from '@/frontend/utils';
import { supportsStorefront } from '@/lib/storefronts';

const logger = createLogger(LOGGER_PREFIXES.frontend);

let updateCheckRunId = 0;
/**
 * The host last swept to the end; a reconnect to the same one keeps its
 * badges. One cut short by a dropped connection runs again.
 */
let sweptHost: string | undefined;
/** Connection drops so far, so a sweep can tell it was cut short. */
let drops: number = 0;
/** A sweep is still listing addons, which waits for their startup. */
let listing: boolean = false;

// The host may have started its addons before this window connected, so a
// new host is checked on connect; the event covers a startup still in
// progress (addons being set up) and restarts after that, unless a sweep's
// list is still waiting on that same startup.
ogi.connection.subscribe((status) => {
  if (status !== 'connected') drops++;
  else if (hostToken() !== sweptHost) void onAddonManifestsReady();
});
document.addEventListener('addon-manifests-ready', () => {
  if (!listing) void onAddonManifestsReady();
});

async function onAddonManifestsReady() {
  const host = hostToken();
  const dropped = drops;
  listing = true;
  await runFrontendEffect(
    Effect.gen(function* () {
      // bounded so this handler can't hang while the host is unreachable
      const connectedAddons = yield* queryConnectedAddons().pipe(
        Effect.timeoutFail({
          duration: '30 seconds',
          onTimeout: () =>
            new UpdateError({
              message: 'Timed out listing addons for update checks',
            }),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            listing = false;
          })
        )
      );
      yield* checkForAppUpdates(connectedAddons);
      if (drops === dropped) sweptHost = host;
    }).pipe(
      Effect.catchAll((error) =>
        logger.error(
          'Failed to refresh addon runtime for update checks:',
          error
        )
      )
    )
  );
}

function checkForAppUpdates(connectedAddons: AddonInfo[]) {
  const runId = ++updateCheckRunId;
  updatesManager.clearAppUpdates();
  // mark the sweep as resolving immediately so checkable games don't briefly
  // show as playable while the library is still being loaded
  updatesManager.beginAppUpdateSweep();
  logger.sync.info('checking for app updates');

  const workflow = Effect.gen(function* () {
    const library = yield* ogi.effect.library.list().pipe(
      Effect.timeout('15 seconds'),
      Effect.mapError(
        (cause) =>
          new UpdateError({
            message: `Failed to load library: ${formatError(cause)}`,
          })
      )
    );
    // narrow the spinner to games with an update-capable addon before touching
    // the addon server, so everything else returns to PLAY immediately
    const checkableApps = library
      .map((app) => ({
        app,
        addons: connectedAddons.filter(
          (addon) =>
            supportsStorefront(addon.storefronts, app.storefront) &&
            isAddonEventAvailable(addon, 'check-for-updates')
        ),
      }))
      .filter(({ addons }) => addons.length > 0);
    if (runId === updateCheckRunId) {
      updatesManager.setCheckingAppUpdates(
        checkableApps.map(({ app }) => app.appID)
      );
    }
    if (checkableApps.length === 0) return;
    yield* Effect.forEach(
      checkableApps,
      ({ app, addons }) =>
        Effect.gen(function* () {
          // One addon failing must not hide updates served by the others.
          for (const addon of addons) {
            const update = yield* ogi.effect.addons
              .checkForUpdates({
                addonId: addon.id,
                appID: app.appID,
                storefront: app.storefront,
                currentVersion: app.version,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new UpdateError({
                      message: `Failed to check for updates: ${formatError(cause)}`,
                    })
                ),
                Effect.catchAll((error) =>
                  logger
                    .error(
                      'Error checking for updates for app',
                      app.name,
                      'via',
                      addon.name,
                      error
                    )
                    .pipe(Effect.as(undefined))
                )
              );
            if (update?.available && runId === updateCheckRunId) {
              updatesManager.addAppUpdate({
                appID: app.appID,
                name: addon.name,
                updateAvailable: true,
                updateVersion: update.version,
              });
              // The store holds one version per app; keep the first addon's
              // answer instead of letting later addons silently overwrite it.
              break;
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (runId === updateCheckRunId) {
                updatesManager.finishAppUpdateCheck(app.appID);
              }
            })
          )
        ),
      { concurrency: 4 }
    );
  });

  return workflow.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        // if the whole run dies early (e.g. addon server unavailable),
        // never leave games stuck on the checking spinner
        if (runId === updateCheckRunId) {
          updatesManager.setCheckingAppUpdates([]);
        }
      })
    )
  );
}
</script>
