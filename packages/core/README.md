# @ogi-sdk/core

The OpenGameInstaller engine. Core serves `@ogi-sdk/protocol` to any client
and, over a series of passes, takes over everything that installs and runs
games: the library, download queue, setup pipeline, launch hooks, Steam and
umu. A **host** (Electron or Bun) supplies the few adapters that depend
on where OGI runs, then mounts core on a socket.

```
@ogi-sdk/protocol   the contract (schemas, envelope)
@ogi-sdk/core       the engine   (server + services + pipeline)   <- this package
application/        a host       (paths, sqlite driver, window, lifecycle)
@ogi-sdk/client-kit a frontend's handle on all of it
```

## The boundary rule

> If it would be the same no matter which app hosts OGI, it lives in core.
> If it depends on the shell or runtime, the host provides it.

Core may use `node:fs`, `node:child_process`, and so on directly. It does not
wrap the filesystem in its own storage abstraction, because game files must be
on a local disk to run. Adapters exist only where there really is more than
one implementation:

| Adapter (Context tag)    | Why it's swappable                         | Status            |
| ------------------------ | ------------------------------------------ | ----------------- |
| `LibraryStore`           | desktop SQLite or manifests (Bun)    | done              |
| `DownloadSource`         | direct, torrent, RD, AD, Torbox, Premiumize | todo (downloads)  |
| `TorrentClient`          | webtorrent vs qBittorrent                   | todo (downloads)  |
| `SleepLock`              | powerSaveBlocker vs systemd-inhibit         | todo (downloads)  |
| `Shell` (optional)       | native pickers / window show-hide           | todo (launch)     |

Use `@effect/platform`'s `FileSystem` and `CommandExecutor` for OS work in new
code, rather than mixing `fs`, `fs/promises`, and `original-fs`.

## What's in it now

```
lib/
  server/server.ts      OGIServer: handshake, routing, one fiber per call/sub
  server/router.ts      implement(group, handlers); missing methods -> MethodNotFound
  server/socket.ts      ServerSocket + fromWs() adapter
  library/library.ts    Library service + LibraryStore adapter + change feed
  library/handlers.ts   serves library.list / get / watch
  library/manifest.ts   .ogi-game.json mirror (moved from application)
  library/delete-guards.ts  path safety for deletes (moved from application)
  events/events.ts      Events service; serves events.watch
```

### Hosting core

```ts
const server = yield* OGIServer.make({
  token,
  implementations: [LibraryHandlers, EventsHandlers],
}); // requires Library | Events, inferred from the implementations

addonServer.routeUpgrade('/client', (ws) => server.serve(fromWs(ws)));
```

The host does this in `application/src/bun/main.ts`, adapting `Bun.serve`'s
socket to a `ServerSocket`, and provides `Library` with `LibraryLive` + the
`LibraryStore` from `application/src/bun/storage.ts`.

### Writing a handler

```ts
export const LibraryHandlers = implement<typeof LibraryGroup, Library>(
  LibraryGroup,
  {
    list: () => Effect.flatMap(Library, (library) => library.list),
    // A stream returns its snapshot and its updates separately. Subscribe to
    // the change feed BEFORE reading the snapshot so nothing falls between.
    watch: () => Effect.flatMap(Library, (library) => library.watch),
  }
);
```

## Passes

Each pass moves one slice out of `application/` and ships on its own. The
desktop app must behave the same after every pass.

### Done: protocol + library slice

- `OGIServer`, router, socket adapter, contract test (`server.test.ts`)
- `Library` service moved here; the app keeps only its `LibraryStore`
- manifests and delete guards moved here with their tests
- `Events` service; `sendNotification` publishes to it
- game launch/exit published as `library.watch` updates

### Done: events

Notices go through core `Events`; nothing in the host talks to a window.

- the host emits with `Events.publish`: notifications, addon
  started/updated/manifests, OOBE log. Electron's own startup notices
  (migrations, changelog, launch requested/failed) go to the window through
  `publishShellEvent` in `application/src/electron/lib/renderer-events.ts`
- game launch/exit are `Library.notifyLaunched/Exited`, delivered on
  `library.watch`
- the renderer subscribes over the protocol; `application/src/frontend/lib/core/feeds.ts`
  maps each event to the document event older views listen for
- events have no replay: a client sees only what is published after it
  subscribes. Sticky state has a call to read on connect instead, e.g.
  `addons.pendingUpdates` for `AddonUpdateAvailable`/`AddonUpdated`
- `library.launch` fails with `LaunchCancelled` or `GameAlreadyRunning`
  (`LaunchErrorTags` in protocol) so clients branch on the tag, not the text
- `checkForAddonUpdates` and `AddonManagerHandler` no longer take `mainWindow`

These IPC channels were **state**, so each moved with the pass that owned it,
onto that group's stream, not onto `Events`. Of these, only `splash-*` is
still IPC:

| Channel                                   | Moved with | Became                  |
| ----------------------------------------- | ---------- | ----------------------- |
| `ddl:*`, `torrent:*`, `addon-downloads`   | downloads  | `downloads.watch`       |
| `setup:log`, `processing:progress`        | downloads  | `downloads.logs/watch`  |
| `app:redistributable-progress`            | downloads  | `downloads.watch`       |
| `game:removal-progress`                   | launch     | `library.removals`      |
| `input-asked`                             | prompts    | `prompts.watch`         |
| `splash-*`                                | stays      | shell-only (splash UI)  |

### Done: prompts

`Prompts.ask(request)` waits for a human; every client sees it and the first
`prompts.reply` wins. An interrupted ask closes the prompt for everyone.

- Steam close confirmation (`confirmSteamClose`) asks a `Confirm` prompt, so
  `runSteamMutationWithConfirmation`, `addUmuGameToSteam`,
  `addDeckGameToSteam`, `launchGameFromLibrary`, and the steam/library/redist
  routers no longer take `mainWindow`
- addon `input-asked` goes through `AddonServer({ askInput })` to an `Input`
  prompt; `sendAskForInput`, `currentScreens`, and `screenInputCallbacks` are gone
- the renderer shows them from `prompts.watch` (`feeds.ts`): `Input` on the
  existing modal, `Confirm` on `ConfirmPromptModal`.

Not moved: the root password prompt. `app.grantRootPassword` was never
implemented (it throws), so there is no flow to port yet. When one exists, add
a `Secret` prompt.

### Done: launch

`library.launch` works from any client, with no window:

```
Launcher.launch(appID)
  claimHooks(appID)        // this session is "managed"; taken → GameAlreadyRunning
  pre hooks ── fail? ── Prompts: "Launch anyway?" ── no → LaunchCancelled
  GameRunner.start(appID)  // host adapter: umu / legacy spawn
  ...game exits → Exited { managed: true } → post hooks
```

- adapters: `LaunchHooks` (run `launch-app` on every addon) and `GameRunner`
  (start the process). The host's are in `application/src/bun/addons.ts` and
  `application/src/bun/library.ts`.
- `Launched`/`Exited` carry `managed`. Core runs post hooks only for managed
  sessions, the ones its `Launcher` started.
- the Launcher is built inside the client server's scope, so its post-hook
  watcher stops with the protocol.

`PlayPage` and the Steam `--game-id` flow (`GameLaunchOverlay`) call
`library.launch`, passing the Steam wrapper command, and `library.hooks` for
hook-only launches. `GameManager` follows `library.watch` for launch state.

### Done: download state

Core owns what every client sees about downloads; engines no longer hold a
window.

```
engine (direct / torrent / setup / redist)    application/src/bun/*.ts
  └─ Downloads.report/log                     (core: downloads.watch, logs)
```

- `Downloads` merges partial reports, so each source sends only what it
  knows (engines: progress; the addon card: name/appID; setup: status).
- `downloads.pause/resume/cancel` go through the `DownloadControl` adapter,
  which finds the engine that owns the id (or the queue, if it hasn't started).
- engines live in `application/src/bun/engines.ts` and `torrents.ts`.

### Done: pipeline

`downloads.enqueue` runs the whole thing in core. The renderer only calls
`enqueue` and renders `downloads.watch`; there is no download, debrid, or
setup code left in it.

```
enqueue(result) ─▶ record saved (step: download)
  resolve      request → AddonCalls.requestDownload; torrent → Debrid.resolve
  download     Engines.direct / Engines.torrent; engine id aliased onto ours
  extract      SetupFiles.extract (debrid rar/zip), content root found
  setup        stage old_files (updates) → AddonCalls.setup (prompts → Prompts)
  install      Installer.install (UMU, Steam)
               updates: apply (Installer.update) → dispose (delete the backup)
  redist       Installer.redistributables (Linux prefixes)
  ─▶ record removed, card `completed`
```

- one fiber per download (`FiberMap`), every step saved to `DownloadStore`
  before it runs. A crash mid-transfer comes back `paused` (`downloads.resume`
  restarts the engine); a crash after it resumes on its own.
- a failure once files are on disk keeps the record with an `error`: it shows
  on `downloads.failedSetups` and `downloads.retrySetup` picks it up from the
  step it failed on, without downloading again.
- an update never destroys the installed files before it is applied. A direct
  one keeps each file it replaces as `.ogi-old-<id>-<n>` beside it; a staged
  local torrent saves into its own `update-<id>` folder. Giving up puts the
  old files back until the library has the new version (`dispose`), after
  which the backup is only ever deleted. An in-place torrent update
  (`clearOldFilesBeforeUpdate: false`) writes over the installed files as it
  downloads, so it can't be undone.
- `Downloads.alias(engineId, id)` makes engine progress land on the pipeline's
  card, so one download is one card while engines come and go underneath.
- the sleep lock watches `downloads.watch` itself: awake while anything is
  resolving, downloading, extracting, or setting up.
- `Pipeline.enqueueFiles` is `addon.download()`: an addon's raw files wait in
  the same one-transfer lane and show as a card, but have no setup and no
  record. The host bridges the addon server's `download-request` into it
  (`addonDownloads` in `application/src/bun/addons.ts`) and reports status
  back to the addon; a disconnect cancels that addon's downloads.

Adapters (all in `lib/pipeline/adapters.ts`; the host's are wired in
`application/src/bun/runtime.ts`):

| Adapter         | Host implementation                                          |
| --------------- | ------------------------------------------------------------ |
| `Engines`       | HTTP in `bun/engines.ts`, webtorrent/qBittorrent in `bun/torrents.ts` |
| `Debrid`        | Real-Debrid / AllDebrid / TorBox / Premiumize in `lib/debrid.ts` |
| `PipelineConfig`| settings: download root, torrent client (`bun/runtime.ts`)   |
| `SetupFiles`    | guarded fs helpers in `bun/setup.ts`                         |
| `AddonCalls`    | `AddonConnection.deferred` (`lib/addon-adapter.ts`)          |
| `Installer`     | library save / update / redistributables in `bun/setup.ts`   |
| `DownloadStore` | the `downloads` table (`download_info.pipeline`), `bun/storage.ts` |
| `SleepLock`     | `systemd-inhibit` / `caffeinate` in `bun/runtime.ts`         |

### Done: `ogi dev`

`ogi dev` (ogi-kit) launches the app with `OGI_DIRECTORY=~/.ogi/dev` and
`OGI_ADDON_SERVER_PORT`/`OGI_ADDON_SERVER_SECRET`, then starts the addon once
that port answers. The app's host serves `/client` on that profile as usual
(`client.json` has the url) and its addon server
(`application/src/bun/addons.ts`) listens on that port and accepts that
secret, so the dev addon is one of the host's own; its `input-asked` goes to
core `Prompts`, so any client can answer. `OGI_DEV_ADDONS` lists each dev
addon's own secret and folder, so the host maps its connection to its
`addon.json` (the icon). `ogi dev` requires a build with the Bun host.
It rejects releases before 5.0 and checks the installed host executable.
On Linux it extracts just the host from the AppImage for this check,
falling back to the tag if extraction fails. Until stable ships the host,
use `ogi dev --from <file>` with a compatible local build.

### Done: Bun host

`application/src/bun` is the only host. Electron (`application/src/electron/host.ts`)
starts it on the desktop data directory and restarts it if it crashes;
`bun run host` runs it alone. See the [host guide](../../docs/client-protocol.md)
for supported operations and the [terminal example](../../examples/frontend)
to try it.

## Migration map

Where each file in `application/src/electron` ends up. "host" means it stays
in `application/` as an adapter or Electron glue.

| File / folder                         | Goes to                          | Pass       |
| ------------------------------------- | -------------------------------- | ---------- |
| `lib/library-manifest.ts`             | `core/library/manifest.ts`       | done       |
| `lib/delete-guards.ts`                | `core/library/delete-guards.ts`  | done       |
| `services/library.ts`                 | core `Library` (host: store)     | done       |
| `main.ts` `sendIPCMessage` sites      | core `Events`                    | done       |
| `handlers/handler.steam.ts`           | `core/steam/`                    | prompts    |
| `lib/steam-{vdf,shortcuts,installation,process,grid-db}.ts` | `core/steam/` | launch |
| `handlers/handler.library.ts` launch  | core `Launcher` + host `GameRunner` | done    |
| `handlers/handler.library.ts` rest    | `core/library/`                  | library    |
| `handlers/handler.umu.ts`, `lib/umu-prefix-migration.ts` | `core/launch/umu/` | launch |
| `lib/{launch-command,spawn-shell,gamescope}.ts` | `core/launch/`         | launch     |
| `frontend/lib/downloads/*`, `lib/setup/*`, `lib/recovery/*`, `DownloadManager` | `core/pipeline/` | done |
| `handlers/handler.{ddl,torrent}.ts`   | host `Engines` (engines stay)    | done       |
| debrid (renderer services + `handler.{realdebrid,alldebrid}.ts`) | host `Debrid` | done |
| `handlers/handler.{setup,redists}.ts` | host `SetupFiles` / `Installer`  | done       |
| `manager/manager.{queue,webtorrent}.ts` | host (engine internals)        | stays      |
| `server/addon-{server,downloads,lifecycle}.ts` | host `bun/addons.ts` behind core `Addons` | done |
| `manager/manager.addon*.ts`, `lib/addon-links.ts`, `lib/marketplace*.ts` | `core/addons/` | addons |
| `startup.ts` (`checkForAddonUpdates`, `reinstallAddonDependencies`) | `core/addons/` | addons |
| `database/`                           | `core/storage/` (host passes driver) | headless |
| `migrations.ts`                       | `core/storage/`                  | headless   |
| `handlers/handler.{state,setup}.ts` settings bits | core `Settings`      | headless   |
| `main.ts`, `startup-runner.ts`, `preload*.mts`, `rpc/`, `updater.ts`, `system-updater.ts` | host | stays |
| `handlers/handler.{fs,app,oobe,power-save}.ts` | host (`Shell`, `SleepLock`) | stays |

## Development

```sh
bun run build
bun run typecheck
bun test          # includes the client <-> server contract test
```
