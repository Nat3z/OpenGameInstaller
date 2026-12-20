import type { OGIAddonSDKEventListener } from '@ogi-sdk/connect';
import { Effect } from 'effect';
import { ogi } from '@/frontend/lib/core/ogi';
import { supportsStorefront } from '@/lib/storefronts';
import { type AddonInfo, queryConnectedAddons } from './ipc';

/** Installs addons on the host, then lists what is running. */
export function installAddonsAndReconnect(links: string[]) {
  return ogi.effect.addons
    .install({ links })
    .pipe(Effect.zipRight(queryConnectedAddons()));
}

export function isAddonEventAvailable(
  addon: Pick<AddonInfo, 'eventsAvailable'> | undefined,
  event: OGIAddonSDKEventListener
): boolean {
  return addon?.eventsAvailable?.includes(event) === true;
}

export function getAddonIfEventAvailable(
  addonID: string,
  event: OGIAddonSDKEventListener
) {
  return queryConnectedAddons().pipe(
    Effect.map((addons) =>
      addons.find(
        (addon) => addon.id === addonID && isAddonEventAvailable(addon, event)
      )
    )
  );
}

export function findAddonsSupportingStorefront(
  storefront: string,
  event: OGIAddonSDKEventListener
) {
  return queryConnectedAddons().pipe(
    Effect.map((addons) =>
      addons.filter(
        (addon) =>
          supportsStorefront(addon.storefronts, storefront) &&
          isAddonEventAvailable(addon, event)
      )
    )
  );
}
