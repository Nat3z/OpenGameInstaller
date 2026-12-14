import { AddonError } from '@ogi-sdk/errors';
import { AddonsGroup, type ConnectedAddon } from '@ogi-sdk/protocol';
import { Context, Effect } from 'effect';
import {
  delegate,
  type HostShape,
  type Implementation,
  implement,
} from '../server/router';

/**
 * Adapter: the running addons. The desktop's Bun host backs it with its
 * private addon server; core never opens a socket to itself.
 */
export type AddonsShape = {
  readonly list: Effect.Effect<ConnectedAddon[]>;
  /**
   * One addon, made ready to take calls first (the host may need to send it
   * its settings). Waits on that addon only, never on the others.
   */
  readonly describe: (addonId: string) => Effect.Effect<ConnectedAddon | null>;
  /**
   * Sends one addon event and returns its reply. `event` is the addon
   * protocol name (`search`, `game-details`, `catalog`).
   */
  readonly call: (
    addonId: string,
    event: 'search' | 'game-details' | 'catalog',
    args: unknown
  ) => Effect.Effect<unknown, AddonError>;
};

export class Addons extends Context.Tag('@ogi-sdk/core/Addons')<
  Addons,
  AddonsShape
>() {}

/** Fails clearly instead of hanging when the addon can't handle an event. */
const requireEvent = (addonId: string, event: string) =>
  Effect.flatMap(Addons, (addons) => addons.describe(addonId)).pipe(
    Effect.flatMap((addon) => {
      if (!addon)
        return Effect.fail(
          new AddonError({ message: `Addon ${addonId} is not running` })
        );
      if (!addon.events.includes(event))
        return Effect.fail(
          new AddonError({
            message: `Addon ${addon.name} does not support ${event}`,
            addonName: addon.name,
          })
        );
      return Effect.void;
    })
  );

const forward = (
  addonId: string,
  event: 'search' | 'game-details' | 'catalog',
  args: unknown
) =>
  requireEvent(addonId, event).pipe(
    Effect.andThen(
      Effect.flatMap(Addons, (addons) => addons.call(addonId, event, args))
    )
  );

export const AddonsHandlers: Implementation<Addons> = implement<
  typeof AddonsGroup,
  Addons
>(AddonsGroup, {
  list: () => Effect.flatMap(Addons, (addons) => addons.list),
  search: ({ addonId, appID, storefront, for: intent, libraryInfo }) =>
    forward(addonId, 'search', {
      appID,
      storefront,
      for: intent ?? 'game',
      libraryInfo,
    }).pipe(Effect.map((results) => (Array.isArray(results) ? results : []))),
  gameDetails: ({ addonId, appID, storefront }) =>
    forward(addonId, 'game-details', { appID, storefront }).pipe(
      Effect.map((details) => details ?? null)
    ),
  catalog: ({ addonId }) => forward(addonId, 'catalog', undefined),
});

const hostMethods = [
  'librarySearch',
  'checkForUpdates',
  'icon',
  'config',
  'configure',
  'runTask',
  'securityCheck',
  'tasks',
  'install',
  'update',
  'pendingUpdates',
  'clean',
  'remove',
  'restart',
] as const;

/**
 * Adapter: addon calls and management that core does not shape itself
 * (installing, saved config, deferred tasks). Hosts serve it next to
 * `Addons`; the two are separate so `Addons` stays a thin event forwarder.
 */
export type AddonHostShape = HostShape<
  typeof AddonsGroup,
  (typeof hostMethods)[number]
>;

export class AddonHost extends Context.Tag('@ogi-sdk/core/AddonHost')<
  AddonHost,
  AddonHostShape
>() {}

export const AddonHostHandlers = delegate(AddonsGroup, AddonHost, hostMethods);
