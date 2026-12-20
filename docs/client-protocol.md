# Client protocol architecture

One backend, one protocol, any frontend. The backend owns every decision;
frontends render the state it sends and send commands back.

```
frontends   Svelte (Electron) · terminal example · third-party
               │
            @ogi-sdk/client-kit   (TS)      ogi-client (Rust, later)
               │  WS 127.0.0.1:<port>/client · URL and token from client.json
            @ogi-sdk/protocol     schemas + envelope (the contract)
               │
            @ogi-sdk/core         server · library · events · prompts · pipeline
               │  adapters: LibraryStore, Engines, Debrid, Installer, DownloadStore …
            application/          Electron or standalone Bun host
               │
            addon-server ─ ws /   bun addons (each host starts its own,
                                  application/src/bun/addons.ts)
```

## Choosing a host

There is one host, `application/src/bun/main.ts`. Frontends discover the
endpoint through `client.json` and use the SDK. Loading a library, rendering
changes and invoking commands work independently of the host's storage
implementation.

| Run it with | Use it for |
| --- | --- |
| Electron, with a window or `--headless` | The desktop app; it starts the Bun host on its data directory and restarts it if it crashes |
| `bun run host /path/to/games` | Addons, search, downloads, setup and launching without Electron |

The Bun host scans trusted roots for `.ogi-game.json` at startup. Launches
execute the manifest's command as the current user. Only select folders you
trust. Without a path it scans only the download location (`downloads` in the
profile by default). Its profile is `$OGI_DIRECTORY`, else the desktop app's
data directory (`~/.local/share/OpenGameInstaller` on Linux, see
`application/src/bun/paths.ts`), so it shares the desktop library and settings.
One host holds a profile at a time through a lock on `host.lock`, which the OS
releases when the host dies, even after a forced kill. A second host on the
same profile fails to start. Stop with Ctrl+C to remove `client.json`. After a
forced kill it stays until the next host replaces it, and clients retry until
then.

Library, launch order and settings, including torrent and debrid keys, live in
`ogi.sqlite`. Restart to rescan the folders. Addons run from `addons` in the
profile. Through qBittorrent, the host only manages torrents tagged `ogi`.
UMU launches, redistributables and game configuration run in the host itself.
An unsupported method reports `MethodNotFound`. The [reference frontend](../examples/frontend)
shows how to keep the library usable when download subscriptions are unavailable.

## Packages

| Package              | Is                                   | README                          |
| -------------------- | ------------------------------------ | ------------------------------- |
| `@ogi-sdk/protocol`  | the contract, no runtime logic        | `packages/protocol/README.md`   |
| `@ogi-sdk/core`      | the engine plus adapters              | `packages/core/README.md`       |
| `@ogi-sdk/client-kit` | the client: `OGIClient` + addon `Connection` | `packages/client-kit/README.md` |

## Request lifecycle

```
OGIClient                     WS /client                       OGIServer (core)
connect          ── hello { token, protocol: 1 } ─────────▶   check token, version
                 ◀── welcome { groups: [library, events] } ──
library.list()   ── call  { id: 1, method: library.list } ─▶   Library.list
                 ◀── result { id: 1, result: [...] } ────────
library.watch()  ── subscribe { id: 2, ... } ───────────────▶   subscribe feed, read list
                 ◀── snapshot { id: 2, snapshot: [...] } ────
                 ◀── update   { id: 2, update: Saved } ──────   Library.save published
stop()           ── unsubscribe { id: 2 } ──────────────────▶   interrupt the fiber
```

## Status

| Step                                   | PR   | State |
| -------------------------------------- | ---- | ----- |
| protocol + core + `OGIClient` + library | #269 | done  |
| events: notices through core `Events`  | #270 | done  |
| prompts: first-answer-wins human input | #271 | done  |
| launch: `library.launch`, managed hooks | #272 | done  |
| download state: `downloads.watch`, controls | #273 | done |
| addons: proxied through core           | #274 | done  |
| headless: `electron . --headless`      | #275 | done  |
| `ogi dev`: `/client` under `--no-server` | #277 | done  |
| pipeline: `downloads.enqueue`, sources + setup | #278 | done  |
| renderer downloads on `OGIClient`       | #278 | done  |
| client-kit: `OGIClient.live`, list reducers, `/local` | — | done |
| renderer launch on `OGIClient`; delete bridges | — | done |
| library reads and collection subscriptions | — | done |
| standalone Bun manifest host and terminal client | — | done |
| Rust `ogi-client` and GPUI Deck | — | later |

## Maintaining it

See `docs/maintaining-core.md` for recipes: adding a method, a group, an
event, an adapter; where tests go; and the rules that keep the boundary clean.
