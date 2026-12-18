import type { LibraryInfo } from '@ogi-sdk/connect';
import { type DatabaseError, GameNotFound } from '@ogi-sdk/errors';
import type { LibraryChange } from '@ogi-sdk/protocol';
import { Context, Effect, Layer, PubSub, type Scope, Stream } from 'effect';
import { writeManifests } from './manifest';

/** Removal staged in storage: hidden until committed, restored on rollback. */
export type StagedRemoval = {
  readonly commit: () => void;
  readonly rollback: () => void;
};

/**
 * Adapter: where library rows live. The desktop's Bun host backs it with
 * bun:sqlite (ogi.sqlite). This is the only part of the library a host
 * implements.
 */
export type LibraryStoreShape = {
  readonly get: (
    appID: number
  ) => Effect.Effect<LibraryInfo | null, DatabaseError>;
  readonly list: Effect.Effect<LibraryInfo[], DatabaseError>;
  readonly save: (info: LibraryInfo) => Effect.Effect<void, DatabaseError>;
  readonly markLaunched: (appID: number) => Effect.Effect<void, DatabaseError>;
  readonly stageRemoval: (
    appID: number
  ) => Effect.Effect<StagedRemoval, DatabaseError>;
};

export class LibraryStore extends Context.Tag('@ogi-sdk/core/LibraryStore')<
  LibraryStore,
  LibraryStoreShape
>() {}

/** The game library, most recently launched first. */
export type LibraryShape = {
  readonly get: (
    appID: number
  ) => Effect.Effect<LibraryInfo | null, DatabaseError>;
  /** Fails with `GameNotFound` instead of returning null. */
  readonly require: (
    appID: number
  ) => Effect.Effect<LibraryInfo, DatabaseError | GameNotFound>;
  readonly list: Effect.Effect<LibraryInfo[], DatabaseError>;
  /** Also mirrors the entry into the game folder's manifest, in the background. */
  readonly save: (info: LibraryInfo) => Effect.Effect<void, DatabaseError>;
  readonly markLaunched: (appID: number) => Effect.Effect<void, DatabaseError>;
  /** Hides the game until `commit`; fails when it is not in the library. */
  readonly stageRemoval: (
    appID: number
  ) => Effect.Effect<StagedRemoval, DatabaseError>;
  /** Report a running game's lifecycle to subscribers. */
  readonly notifyLaunched: (appID: number) => Effect.Effect<void>;
  readonly notifyExited: (appID: number) => Effect.Effect<void>;
  /**
   * One owner per game at a time: a core launch (`claimHooks`) or an
   * unmanaged one (`reserve`: desktop, Steam wrapper). Both are a single
   * check-and-set and refuse while anything else holds the game, so a claim
   * only ever sees its own session's `Launched` and `Exited`.
   *
   * A claim is managed: core runs its hooks, and its changes say so. It ends
   * with that session's exit, or `releaseHooks` if it never started; a
   * reservation ends with `unreserve`, which its holder calls once the session
   * is over (after the exit is reported).
   */
  readonly claimHooks: (appID: number) => Effect.Effect<boolean>;
  readonly releaseHooks: (appID: number) => Effect.Effect<void>;
  /**
   * A token for the reservation, or null when something else holds the game.
   * Only that token frees it, so a late or duplicate release can't free a
   * newer launch's hold.
   */
  readonly reserve: (appID: number) => Effect.Effect<string | null>;
  readonly unreserve: (appID: number, token: string) => Effect.Effect<void>;
  /**
   * A managed session stays owned past its exit while its post hooks run (a
   * save backup must not overlap the next launch's restore). The launcher
   * calls this once they finish.
   */
  readonly endHooks: (appID: number) => Effect.Effect<void>;
  /** Whether a session of `appID` is running right now. */
  readonly isRunning: (appID: number) => Effect.Effect<boolean>;
  /** Every game with a session running right now. */
  readonly running: Effect.Effect<number[]>;
  /** Every game owned (launching, in its hooks) or running right now. */
  readonly sessions: Effect.Effect<number[]>;
  /**
   * Whether any game is owned (a launch still in its pre hooks, a session,
   * its post hooks) or running right now.
   */
  readonly busy: Effect.Effect<boolean>;
  /** Live changes only, from now on. Needs no database read. */
  readonly changes: Effect.Effect<
    Stream.Stream<LibraryChange>,
    never,
    Scope.Scope
  >;
  /**
   * Snapshot then live changes. Subscribes before reading, so nothing that
   * happens between the read and the first update is lost.
   */
  readonly watch: Effect.Effect<
    { snapshot: LibraryInfo[]; updates: Stream.Stream<LibraryChange> },
    DatabaseError,
    Scope.Scope
  >;
};

export class Library extends Context.Tag('@ogi-sdk/core/Library')<
  Library,
  LibraryShape
>() {}

export const LibraryLive: Layer.Layer<Library, never, LibraryStore> =
  Layer.effect(
    Library,
    Effect.gen(function* () {
      const store = yield* LibraryStore;
      const changes = yield* PubSub.unbounded<LibraryChange>();
      // Who owns each game: a core claim (`pending` until its `Launched`,
      // then `active`), an unmanaged launch, or finished-but-hooking.
      const owner = new Map<
        number,
        'pending' | 'active' | 'unmanaged' | 'post-hooks'
      >();
      // The token of each game's current unmanaged reservation.
      const tokens = new Map<number, string>();
      let nextToken = 0;
      const running = new Set<number>();
      const publish = (change: LibraryChange) =>
        PubSub.publish(changes, change).pipe(Effect.asVoid);

      return {
        get: store.get,
        require: (appID) =>
          store
            .get(appID)
            .pipe(
              Effect.flatMap((info) =>
                info
                  ? Effect.succeed(info)
                  : Effect.fail(new GameNotFound({ gameId: appID }))
              )
            ),
        list: store.list,
        save: (info) =>
          store.save(info).pipe(
            Effect.tap(() => publish({ _tag: 'Saved', entry: info })),
            // Forked so callers running synchronously never wait on the disk.
            Effect.tap(() =>
              Effect.forkDaemon(writeManifests(store.list, info.appID))
            )
          ),
        markLaunched: store.markLaunched,
        // The change is published on commit, not on staging, so a rolled-back
        // removal never flickers out of a subscriber's list. A watch opened
        // while staged doesn't see the game, so rollback re-announces it.
        stageRemoval: (appID) =>
          Effect.gen(function* () {
            const game = yield* store.get(appID);
            const removal = yield* store.stageRemoval(appID);
            let settled = false;
            return {
              commit: () => {
                if (settled) return;
                settled = true;
                removal.commit();
                Effect.runSync(publish({ _tag: 'Removed', appID }));
              },
              rollback: () => {
                if (settled) return;
                settled = true;
                removal.rollback();
                if (game)
                  Effect.runSync(publish({ _tag: 'Saved', entry: game }));
              },
            };
          }),
        notifyLaunched: (appID) =>
          Effect.suspend(() => {
            running.add(appID);
            const claimed = owner.get(appID) === 'pending';
            if (claimed) owner.set(appID, 'active');
            return publish({ _tag: 'Launched', appID, managed: claimed });
          }),
        // Only the session a claim launched gives it up. Its owner moves to
        // `post-hooks` until the launcher's `endHooks`.
        notifyExited: (appID) =>
          Effect.suspend(() => {
            running.delete(appID);
            const managed = owner.get(appID) === 'active';
            if (managed) owner.set(appID, 'post-hooks');
            return publish({ _tag: 'Exited', appID, managed });
          }),
        claimHooks: (appID) =>
          Effect.sync(() => {
            if (owner.has(appID) || running.has(appID)) return false;
            owner.set(appID, 'pending');
            return true;
          }),
        releaseHooks: (appID) =>
          Effect.sync(() => {
            if (owner.get(appID) === 'pending') owner.delete(appID);
          }),
        reserve: (appID) =>
          Effect.sync(() => {
            if (owner.has(appID) || running.has(appID)) return null;
            const token = `${appID}:${++nextToken}`;
            owner.set(appID, 'unmanaged');
            tokens.set(appID, token);
            return token;
          }),
        unreserve: (appID, token) =>
          Effect.sync(() => {
            if (tokens.get(appID) !== token) return;
            tokens.delete(appID);
            owner.delete(appID);
          }),
        endHooks: (appID) =>
          Effect.sync(() => {
            if (owner.get(appID) === 'post-hooks') owner.delete(appID);
          }),
        isRunning: (appID) => Effect.sync(() => running.has(appID)),
        running: Effect.sync(() => [...running]),
        sessions: Effect.sync(() => [
          ...new Set([...owner.keys(), ...running]),
        ]),
        busy: Effect.sync(() => owner.size > 0 || running.size > 0),
        changes: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromQueue)),
        watch: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* store.list;
          return { snapshot, updates: Stream.fromQueue(subscription) };
        }),
      };
    })
  );
