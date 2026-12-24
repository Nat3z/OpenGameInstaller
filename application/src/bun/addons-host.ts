import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import type { AddonConnection } from '@ogi-sdk/addon-server';
import type { ConfigurationFile, LibraryInfo } from '@ogi-sdk/connect';
import { AddonHost, Downloads, Events, Launcher, Library } from '@ogi-sdk/core';
import { AddonError, formatError } from '@ogi-sdk/errors';
import { Addon } from '@ogi-sdk/executor';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Effect, Layer, Option, Schedule } from 'effect';
import {
  normalizeAddonLink,
  type ParsedAddonLink,
  parseAddonLink,
  replaceAddonLink,
} from '../lib/addon-links';
import { addonDeadline, REPLY_TIMEOUT } from '../lib/addon-prompts';
import { AddonMarketplace } from '../lib/marketplace';
import { notify } from '../lib/umu';
import { AddonRuntime, runAddonSetup } from './addons';
import { Database, Settings } from './storage';

const logger = createLogger(LOGGER_PREFIXES.core);

const addonError = (message: string, addonName?: string) =>
  new AddonError({ message, addonName });

const isGitRepository = (path: string): boolean => {
  const git = join(path, '.git');
  if (!existsSync(git)) return false;
  if (statSync(git).isDirectory())
    return existsSync(join(git, 'HEAD')) && existsSync(join(git, 'config'));
  // A worktree or submodule: `.git` is a file pointing at the real one.
  const match = readFileSync(git, 'utf8')
    .trim()
    .match(/^gitdir:\s*(.+)$/i);
  if (!match) return false;
  const gitDir = isAbsolute(match[1]!)
    ? match[1]!
    : resolve(dirname(git), match[1]!);
  return existsSync(join(gitDir, 'HEAD'));
};

/** Download statuses that may still need an addon (resolve, setup, files). */
const ADDON_BUSY: ReadonlySet<string> = new Set([
  'resolving',
  'queued',
  'downloading',
  'merging',
  'extracting',
  'setting-up',
  'installing-redistributables',
]);

const ICON_MAX_BYTES = 512 * 1024;
const ICON_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
};

/** An addon's icon as a data URL; null if missing, too big or outside it. */
const readIcon = async (addonPath: string): Promise<string | null> => {
  const { icon } = JSON.parse(
    await readFile(join(addonPath, 'addon.json'), 'utf8')
  ) as { icon?: string };
  const mime = icon ? ICON_TYPES[extname(icon).toLowerCase()] : undefined;
  if (!icon || !mime) return null;
  // Real paths, so `"icon": "../../x"` or a symlink can't escape the addon.
  const [root, file] = await Promise.all([
    realpath(addonPath),
    realpath(join(addonPath, icon)),
  ]);
  const inside = relative(root, file);
  if (inside.startsWith('..') || isAbsolute(inside)) return null;
  if ((await stat(file)).size > ICON_MAX_BYTES) return null;
  return `data:${mime};base64,${(await readFile(file)).toString('base64')}`;
};

/**
 * Installing, updating and configuring addons for the `addons` group. Addons
 * live in `<profile>/addons`, one git checkout each; settings list their links.
 */
export const addonHost = Layer.scoped(
  AddonHost,
  Effect.gen(function* () {
    const {
      server,
      root,
      securityCheck,
      started,
      restart,
      whileStopped,
      whileStoppedIf,
      cleaned,
    } = yield* AddonRuntime;
    const database = yield* Database;
    const settings = yield* Settings;
    const events = yield* Events;
    const downloads = yield* Downloads;
    const library = yield* Library;
    const launcher = yield* Launcher;
    const context = yield* Effect.context<Events>();
    const toast = (
      level: 'info' | 'success' | 'warning' | 'error',
      message: string
    ) => notify(level, message).pipe(Effect.provide(context));

    const marketplaces = new Map<string, AddonMarketplace>();
    const marketplace = (url: string, refresh = false) =>
      Effect.gen(function* () {
        const cached = marketplaces.get(url);
        if (cached && !refresh) return cached;
        const loaded = cached ?? new AddonMarketplace(url);
        if (yield* loaded.fetch()) marketplaces.set(url, loaded);
        return loaded;
      });

    const pathOf = (link: ParsedAddonLink) =>
      link.kind === 'local' ? link.path : join(root, link.addonName);
    /** The addon's connection; during startup it may still be on its way. */
    const connection = (
      addonId: string
    ): Effect.Effect<AddonConnection, AddonError> => {
      const found = Effect.suspend(() => {
        const found = server.getClient(addonId);
        return found
          ? Effect.succeed(found)
          : Effect.fail(addonError(`Addon ${addonId} is not running`));
      });
      return Effect.orElse(found, () => Effect.zipRight(started, found));
    };
    /** One addon event with a deadline, failing on the addon's own error. */
    const ask = <A>(
      addonId: string,
      send: (
        c: AddonConnection
      ) => Effect.Effect<{ args?: unknown; statusError?: string }, unknown>
    ) =>
      connection(addonId).pipe(
        Effect.flatMap((c) =>
          send(c).pipe(
            Effect.mapError((cause) => addonError(formatError(cause), addonId)),
            Effect.raceFirst(
              addonDeadline(addonId, REPLY_TIMEOUT.search, () =>
                addonError(`${addonId} did not answer`, addonId)
              )
            )
          )
        ),
        Effect.flatMap((reply) =>
          reply.statusError
            ? Effect.fail(addonError(reply.statusError, addonId))
            : Effect.succeed(reply.args as A)
        )
      );
    const settingsLinks = database.settings.get.pipe(
      Effect.map(({ addons }) => addons),
      Effect.mapError((cause) => addonError(cause.message))
    );
    const saveLinks = (addons: string[]) =>
      settings
        .setAddons(addons)
        .pipe(Effect.mapError((cause) => addonError(cause.message)));

    const runSetup = (path: string, name: string) =>
      runAddonSetup(path, name).pipe(Effect.provide(context));

    /** The commit a marketplace link pins, or `latest`. */
    const pinnedCommit = (
      link: Extract<ParsedAddonLink, { kind: 'marketplace' }>,
      git: InstanceType<typeof Addon.Git>,
      refresh: boolean
    ) =>
      Effect.gen(function* () {
        if (link.explicitRef)
          return yield* git.resolveRemoteRef('origin', link.explicitRef);
        const listed = (yield* marketplace(
          link.marketplaceUrl,
          refresh
        )).getAddon(link.gitUrl);
        if (!listed)
          return yield* addonError(
            `Could not find ${link.addonName} in marketplace.`,
            link.addonName
          );
        const pin = listed.pinnedCommit ?? 'latest';
        // A full hash, so a short pin compares equal to the checkout's HEAD.
        // One not fetched yet stays short: it differs, so it gets fetched.
        return pin === 'latest'
          ? pin
          : yield* git.resolveRef(pin).pipe(Effect.orElseSucceed(() => pin));
      });

    /**
     * Puts a checkout back where it was, only if it moved: onto its branch at
     * `hash` (a pull moved it), or detached at `hash`. Never detaches a branch
     * checkout, so its upstream still answers the next update check, and
     * keeps the addon's local edits (`reset --keep`).
     */
    const rollBack = (
      git: InstanceType<typeof Addon.Git>,
      branch: string | undefined,
      hash: string
    ) =>
      Effect.gen(function* () {
        const on = yield* git.getCurrentBranch();
        if (!branch) {
          if (on || (yield* git.getCurrentHash()) !== hash)
            yield* git.checkoutCommit(hash);
          return;
        }
        if (on !== branch) yield* git.switchBranch(branch);
        if ((yield* git.getCurrentHash()) !== hash) yield* git.resetKeep(hash);
      }).pipe(
        Effect.catchAll((error) =>
          logger.warn(`[addons] Could not roll back to ${hash}`, error)
        )
      );

    /** Clones (or re-checks-out) one addon and runs its setup. */
    const installOne = (link: ParsedAddonLink) =>
      Effect.gen(function* () {
        const path = pathOf(link);
        const git = new Addon.Git({ path });
        const installed = existsSync(join(path, 'installation.log'));
        if (link.kind !== 'local' && !existsSync(join(path, 'addon.json'))) {
          if (!/^(https?:\/\/|git@|ssh:\/\/)\S+$/.test(link.gitUrl))
            return yield* addonError(
              `Invalid git URL format for addon ${link.addonName}`,
              link.addonName
            );
          yield* git.clone(link.gitUrl);
          // A failed install must not leave an unpinned checkout behind.
          yield* Effect.addFinalizer((exit) =>
            exit._tag === 'Failure'
              ? Effect.promise(() => rm(path, { recursive: true, force: true }))
              : Effect.void
          );
          if (link.kind === 'marketplace') {
            const commit = yield* pinnedCommit(link, git, false);
            if (commit !== 'latest') yield* git.checkoutCommit(commit);
          }
        } else if (
          installed &&
          link.kind === 'marketplace' &&
          isGitRepository(path)
        ) {
          const commit = yield* pinnedCommit(link, git, false);
          const current = yield* git.getCurrentHash();
          if (commit === 'latest' || commit === current) return false;
          const branch = yield* git.getCurrentBranch();
          yield* git.fetch();
          yield* git.checkoutCommit(commit);
          // Back to the old commit if the new one fails to set up.
          yield* Effect.addFinalizer((exit) =>
            exit._tag === 'Failure'
              ? rollBack(git, branch, current)
              : Effect.void
          );
        } else if (installed) return false;
        yield* runSetup(path, link.addonName);
        return true;
      }).pipe(Effect.scoped);

    /** Pulls one addon to its pinned commit (or latest) and sets it up again. */
    const updateOne = (link: ParsedAddonLink) =>
      Effect.gen(function* () {
        const path = pathOf(link);
        if (link.kind === 'local' || !isGitRepository(path)) return;
        const git = new Addon.Git({ path });
        const fetched = yield* git.fetch();
        const current = yield* git.getCurrentHash();
        const branch = yield* git.getCurrentBranch();
        const log = join(path, 'installation.log');
        const previousLog = existsSync(log) ? readFileSync(log) : undefined;
        const commit =
          link.kind === 'marketplace'
            ? yield* pinnedCommit(link, git, true)
            : 'latest';
        // Registered before anything moves: a failure puts the checkout and
        // its log back.
        yield* Effect.addFinalizer((exit) =>
          exit._tag === 'Failure'
            ? Effect.all([
                rollBack(git, branch, current),
                Effect.promise(() =>
                  previousLog
                    ? writeFile(log, previousLog)
                    : rm(log, { force: true })
                ),
              ])
            : Effect.void
        );
        let upToDate: boolean;
        if (commit !== 'latest') upToDate = current === commit;
        else if (fetched.status === 'no-upstream' && !branch)
          // Detached (an old pin): `latest` is the default branch's tip.
          upToDate =
            (yield* git.switchToRemoteDefaultBranch('origin')) === current;
        else upToDate = fetched.status !== 'behind';
        if (upToDate && previousLog) {
          yield* events.publish({
            _tag: 'AddonUpdated',
            addon: link.normalized,
          });
          return;
        }
        if (commit !== 'latest') yield* git.checkoutCommit(commit);
        else if (fetched.status === 'behind') yield* git.pull();
        yield* Effect.promise(() => rm(log, { force: true }));
        yield* runSetup(path, link.addonName);
        yield* toast('info', `Addon ${link.addonName} updated successfully.`);
        yield* events.publish({ _tag: 'AddonUpdated', addon: link.normalized });
      }).pipe(Effect.scoped);

    /** Addons whose checkout is behind their pin (or the remote, for `latest`). */
    const outdated = Effect.gen(function* () {
      const links = (yield* settingsLinks)
        .map(normalizeAddonLink)
        .map(parseAddonLink);
      return yield* Effect.filter(
        links,
        (link) =>
          Effect.gen(function* () {
            if (link.kind === 'local' || !isGitRepository(pathOf(link)))
              return false;
            const git = new Addon.Git({ path: pathOf(link) });
            const commit =
              link.kind === 'marketplace'
                ? yield* pinnedCommit(link, git, false)
                : 'latest';
            if (commit !== 'latest')
              return (yield* git.getCurrentHash()) !== commit;
            // Detached with nothing to track: the default branch is ahead.
            const { status } = yield* git.fetch();
            return (
              status === 'behind' ||
              (status === 'no-upstream' && !(yield* git.getCurrentBranch()))
            );
          }).pipe(
            Effect.catchAll((error) =>
              logger
                .warn(
                  `[addons] Could not check ${link.addonName} for updates`,
                  error
                )
                .pipe(Effect.as(false))
            )
          ),
        // Sequential, so duplicate paths can't race through FETCH_HEAD.
        { concurrency: 1 }
      );
    });

    // git and setup scripts rewrite the checkout, so addons are stopped (and
    // restarted after) for it. The lane also queues it behind the startup
    // update. With `onlyIf`, it is skipped (false) when that no longer holds
    // once the lane is free.
    const update = (onlyIf?: Effect.Effect<boolean>) =>
      Effect.gen(function* () {
        const links = (yield* settingsLinks)
          .map(normalizeAddonLink)
          .map(parseAddonLink);
        const each = Effect.forEach(
          links,
          (link) => Effect.either(updateOne(link)),
          { concurrency: 1 }
        );
        const results = onlyIf
          ? yield* whileStoppedIf(onlyIf, each)
          : Option.some(yield* whileStopped(each));
        if (Option.isNone(results)) return false;
        const failed = results.value.flatMap((result, index) => {
          if (result._tag === 'Right') return [];
          logger.sync.error(
            `[addons] Updating ${links[index]!.addonName} failed`,
            result.left
          );
          return [links[index]!.addonName];
        });
        if (failed.length === 0)
          yield* toast('info', 'Successfully updated addons.');
        else if (failed.length === links.length)
          yield* toast('error', 'All addons failed to update.');
        else
          yield* toast(
            'warning',
            `Updated addons with ${failed.length} failure${failed.length === 1 ? '' : 's'}.`
          );
        return true;
      });

    // Events have no replay, so `pendingUpdates` keeps what is still behind
    // for clients that connect later. Subscribed before the check publishes.
    const pending = new Set<string>();
    const published = yield* events.subscribe;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.map(published.take, (event) => {
          if (event._tag === 'AddonUpdateAvailable') pending.add(event.addon);
          else if (event._tag === 'AddonUpdated') pending.delete(event.addon);
        })
      )
    );

    /**
     * No game is launching, runs or runs hooks, no addon task runs and no download still
     * needs an addon: updating stops every addon, which would cut those off.
     */
    const unused = Effect.gen(function* () {
      if (Option.isNone(yield* Effect.timeoutOption(launcher.idle, 0)))
        return false;
      if (yield* library.busy) return false;
      const tasks = Object.values(server.getDeferredTasksManager().getTasks());
      if (tasks.some((task) => !task.finished)) return false;
      const { snapshot } = yield* Effect.scoped(downloads.watch);
      return !snapshot.some((download) => ADDON_BUSY.has(download.status));
    });
    const quiet = Effect.zipRight(launcher.idle, unused).pipe(
      Effect.repeat({
        while: (idle) => !idle,
        schedule: Schedule.spaced('10 seconds'),
      })
    );

    // Like the desktop's startup check: tell clients what is behind, then
    // update those addons in the background once nothing needs them.
    // Offline just skips it.
    yield* Effect.forkScoped(
      outdated.pipe(
        Effect.tap((addons) =>
          Effect.forEach(
            addons,
            (link) =>
              events.publish({
                _tag: 'AddonUpdateAvailable',
                addon: link.normalized,
              }),
            { discard: true }
          )
        ),
        // Checked again once the lane is free: startup may still hold it,
        // and a launch or download that began meanwhile defers the update.
        Effect.flatMap((addons) =>
          addons.length
            ? Effect.zipRight(
                quiet,
                update(Effect.orElseSucceed(unused, () => false))
              ).pipe(Effect.repeat({ until: (done) => done }))
            : Effect.void
        ),
        Effect.catchAll((error) =>
          logger.warn('[addons] Startup update check failed', error)
        )
      )
    );

    return {
      librarySearch: ({ addonId, query }) =>
        ask<unknown[]>(addonId, (c) => c.events.librarySearch(query)).pipe(
          Effect.map((results) => results ?? [])
        ),

      checkForUpdates: ({ addonId, appID, storefront, currentVersion }) =>
        ask<{ available: boolean; version?: string }>(addonId, (c) =>
          c.events.checkForUpdates({ appID, storefront, currentVersion })
        ).pipe(
          Effect.map((reply) => ({
            available: reply?.available === true,
            version: reply?.version ?? currentVersion,
          }))
        ),

      icon: ({ addonId }) =>
        Effect.suspend(() => {
          const path = server.getClient(addonId)?.filePath;
          return path
            ? Effect.promise(() => readIcon(path).catch(() => null))
            : Effect.succeed(null);
        }),

      config: ({ addonId }) =>
        database.addonConfig
          .get(addonId)
          .pipe(Effect.mapError((cause) => addonError(cause.message))),

      configure: ({ addonId, values }) =>
        Effect.gen(function* () {
          // A rejecting addon names its field errors `error`.
          const reply = yield* ask<{
            success?: boolean;
            error?: Record<string, string>;
          }>(addonId, (c) =>
            c.events.configUpdate(values as unknown as ConfigurationFile)
          );
          if (reply?.success === false)
            return { ok: false, errors: reply.error ?? {} };
          yield* database.addonConfig
            .set(addonId, { ...values })
            .pipe(Effect.mapError((cause) => addonError(cause.message)));
          server.rememberConfig(
            addonId,
            values as unknown as ConfigurationFile
          );
          return { ok: true, errors: {} };
        }),

      // A tracked deferred task, so `tasks` reports its progress and logs.
      runTask: ({
        addonId,
        taskName,
        manifest,
        downloadPath,
        name,
        libraryInfo,
      }) =>
        connection(addonId).pipe(
          Effect.flatMap((c) =>
            c.deferred('task-run', [
              {
                taskName,
                manifest: { ...manifest, __taskName: taskName },
                downloadPath,
                name,
                libraryInfo: libraryInfo as LibraryInfo | undefined,
              },
            ])
          ),
          // No deadline: a task (a big copy, say) takes as long as it takes.
          Effect.mapError((cause) =>
            addonError(`Task failed: ${formatError(cause)}`, addonId)
          ),
          Effect.asVoid
        ),

      securityCheck: () => securityCheck,

      tasks: () =>
        Effect.sync(() =>
          Object.values(server.getDeferredTasksManager().getTasks()).map(
            (task) => ({
              id: task.id,
              addonOwner: task.addonOwner,
              finished: task.finished,
              progress: task.progress,
              logs: [...task.logs],
              failed: task.failed,
              resolved: false,
            })
          )
        ),

      // In the lane, stopped: git and setup rewrite checkouts, and the
      // settings read-modify-write can't interleave with another install.
      // Leaving the lane starts the addons again.
      install: ({ links }) =>
        whileStopped(
          Effect.gen(function* () {
            let addons = yield* settingsLinks;
            for (const raw of links
              .map((link) => link.trim())
              .filter(Boolean)) {
              const link = yield* Effect.try({
                try: () => parseAddonLink(raw),
                catch: (cause) =>
                  addonError(`Invalid addon link ${raw}: ${String(cause)}`),
              });
              const result = yield* Effect.either(installOne(link));
              if (result._tag === 'Left') {
                logger.sync.error(
                  `[addons] Installing ${link.addonName} failed`,
                  result.left
                );
                yield* toast(
                  'error',
                  `An error occurred when installing ${link.addonName}`
                );
                continue;
              }
              yield* toast(
                result.right ? 'success' : 'info',
                result.right
                  ? `Addon ${link.addonName} installed successfully.`
                  : `Addon ${link.addonName} already installed and setup.`
              );
              addons = replaceAddonLink(addons, link.normalized);
            }
            yield* saveLinks(addons);
            return addons;
          })
        ),

      update: () => Effect.asVoid(update()),

      pendingUpdates: () => Effect.sync(() => [...pending]),

      clean: ({ links }) =>
        Effect.gen(function* () {
          // Stopped first, like `remove`: a running addon would outlive its folder.
          yield* whileStopped(
            Effect.forEach(
              links,
              (raw) =>
                Effect.tryPromise({
                  try: async () => {
                    const link = parseAddonLink(raw);
                    // A `local:` link is the user's own folder (a dev
                    // checkout), never ours to delete.
                    if (link.kind === 'local') return;
                    // Only ever a folder inside `root`, whatever the link names.
                    const inside = relative(root, resolve(pathOf(link)));
                    if (
                      !inside ||
                      isAbsolute(inside) ||
                      inside.split(/[/\\]/).includes('..')
                    )
                      throw new Error(
                        'Addon folder is outside the addons folder'
                      );
                    await rm(pathOf(link), {
                      recursive: true,
                      force: true,
                      maxRetries: 5,
                    });
                    // Still linked for a reinstall; no "does not exist".
                    cleaned.add(resolve(pathOf(link)));
                  },
                  catch: (cause) =>
                    addonError(
                      `Failed to clean addon ${raw}: ${String(cause)}`
                    ),
                }),
              { discard: true }
            )
          );
          yield* toast('info', 'Successfully cleaned addons.');
        }),

      // The settings read-modify-write and the delete share the lane (like
      // `install`), stopped: a running addon would outlive its folder, and
      // one started before the delete would come back.
      remove: ({ addonId }) =>
        Effect.gen(function* () {
          const path = server.getClient(addonId)?.filePath;
          const removed = yield* whileStopped(
            Effect.gen(function* () {
              const links = yield* settingsLinks;
              const link = links.find((raw) => {
                const parsed = parseAddonLink(raw);
                return (
                  parsed.kind !== 'local' &&
                  path !== undefined &&
                  resolve(pathOf(parsed)) === resolve(path)
                );
              });
              if (!path || !link)
                return yield* addonError(
                  'Only addons installed by OpenGameInstaller can be removed',
                  addonId
                );
              const config = yield* database.addonConfig
                .get(addonId)
                .pipe(Effect.orElseSucceed(() => null));
              yield* saveLinks(links.filter((entry) => entry !== link));
              yield* database.addonConfig.delete(addonId).pipe(Effect.ignore);
              server.forgetConfig(addonId);
              const deleted = yield* Effect.either(
                Effect.tryPromise(() =>
                  rm(path, { recursive: true, force: true, maxRetries: 5 })
                )
              );
              if (deleted._tag === 'Right') return true;
              // The folder is still there, so keep it linked and configured.
              yield* saveLinks(links);
              if (config)
                yield* database.addonConfig
                  .set(addonId, config)
                  .pipe(Effect.ignore);
              return false;
            })
          );
          if (!removed)
            return yield* addonError('Failed to remove addon', addonId);
        }),

      restart: () =>
        restart.pipe(
          Effect.zipRight(
            toast('success', 'Addon server restarted successfully.')
          )
        ),
    };
  })
);
