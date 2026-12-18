import type { LibraryInfo, OGIAddonSDKEventListener } from '@ogi-sdk/connect';
import { AddonError } from '@ogi-sdk/errors';
import type { ConnectedAddon } from '@ogi-sdk/protocol';
import { Effect } from 'effect';
import { ogi } from '@/frontend/lib/core/ogi';

/** A running addon as the renderer sees it; the host configures addons itself. */
export type AddonInfo = ConnectedAddon & {
  readonly eventsAvailable: readonly OGIAddonSDKEventListener[];
};

const toAddonError = (cause: { message: string }) =>
  new AddonError({ message: cause.message });

/** Every running addon, from the host's `addons.list`. */
export function queryConnectedAddons(): Effect.Effect<AddonInfo[], AddonError> {
  return ogi.effect.addons.list().pipe(
    Effect.map((addons) =>
      addons.map((addon) => ({
        ...addon,
        eventsAvailable: addon.events as OGIAddonSDKEventListener[],
      }))
    ),
    Effect.mapError(toAddonError)
  );
}

// not cached, so a reloaded addon's new icon shows up the next time it's drawn
export function getAddonDataUrl(addonId: string) {
  return ogi.effect.addons
    .icon({ addonId })
    .pipe(Effect.orElseSucceed(() => null));
}

/** Calls one addon through the host; payloads are the addon SDK's shapes. */
export const addonCall = {
  search: (
    addonId: string,
    appID: number,
    storefront: string,
    intent: 'game' | 'task' | 'all' | 'update' = 'game',
    libraryInfo?: LibraryInfo
  ) =>
    ogi.effect.addons
      .search({
        addonId,
        appID,
        storefront,
        for: intent,
        // a plain copy, so svelte state proxies serialize
        libraryInfo: libraryInfo && JSON.parse(JSON.stringify(libraryInfo)),
      })
      .pipe(Effect.mapError(toAddonError)),
  gameDetails: (addonId: string, appID: number, storefront: string) =>
    ogi.effect.addons
      .gameDetails({ addonId, appID, storefront })
      .pipe(Effect.mapError(toAddonError)),
  catalog: (addonId: string) =>
    ogi.effect.addons.catalog({ addonId }).pipe(Effect.mapError(toAddonError)),
  librarySearch: (addonId: string, query: string) =>
    ogi.effect.addons
      .librarySearch({ addonId, query })
      .pipe(Effect.mapError(toAddonError)),
};
