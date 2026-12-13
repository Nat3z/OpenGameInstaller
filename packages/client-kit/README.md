# @ogi-sdk/client-kit

The client SDK for OpenGameInstaller. Frontends use it to talk to an OGI
backend (`@ogi-sdk/core`) over `@ogi-sdk/protocol`. It is the client half
only: it sends commands and renders state, and never runs the pipeline itself.

It has two clients:

| Client                         | Talks to                         | Use it for                    |
| ------------------------------ | -------------------------------- | ----------------------------- |
| `OGIClient` / `EffectOGIClient` | core at `ws://127.0.0.1:7654/client` | library, downloads, prompts, events |
| `Connection` (existing)         | the addon server at `/sdk`       | calling addons directly       |

## Installation

```sh
bun add @ogi-sdk/client-kit
```

## OGIClient

### Quick start (Bun / Node)

```ts
import { latest, libraryReducer } from '@ogi-sdk/client-kit';
import { connectLocal } from '@ogi-sdk/client-kit/local';

const ogi = connectLocal(); // finds client.json; reconnects on its own

ogi.library.watch(
  latest(libraryReducer, (games) => console.log(games.map((g) => g.name))),
  (error) => console.error('library watch failed:', error.tag)
);

await ogi.library.launch({ appID: 7 });
```

`connectLocal` reads `client.json` (URL plus a per-launch token) from
`$OGI_DIRECTORY`, else `~/.local/share/OpenGameInstaller` on Linux. Windows
and macOS keep it next to the app; pass `connectLocal({ directory })`. The
main entry never touches the disk, so it is safe in a browser.

### Live vs. one connection

```ts
// Stays connected until close(); credentials are re-read on every attempt.
const ogi = OGIClient.live({ credentials: Effect.succeed({ url, token }) });

// Exactly one socket; after a drop every call fails with `Disconnected`.
const once = await OGIClient.connect({ url, token });
```

With `live`:

- calls wait for a connection, then are sent **once**. A call in flight when
  the socket drops fails with `Disconnected` and is never replayed.
- watches resubscribe after a drop and start over with a fresh `Snapshot`.
- any other stream failure (the server ending it with an error) goes to the
  watch's `onError` (logged if you pass none) and is not retried.

### Watching lists

Every watch yields a `Snapshot` first, then updates. For the library and the
download list, `latest(reducer, onList)` keeps the current list for you, so a
resubscribe just replaces it:

```ts
ogi.downloads.watch(latest(downloadsReducer, (downloads) => render(downloads)));
```

`libraryReducer` / `downloadsReducer` are plain `(list, event) => list`
functions, if you'd rather fold the events yourself (or with `Stream.scan`).

### Effect API

```ts
import { EffectOGIClient, reconnect } from '@ogi-sdk/client-kit';

const program = Effect.gen(function* () {
  const ogi = yield* EffectOGIClient.connect({ url, token }); // or reconnect({ credentials })
  const games = yield* ogi.library.list();
  yield* ogi.events.watch().pipe(
    Stream.runForEach((event) => Effect.log(event))
  );
});
Effect.runPromise(Effect.scoped(program));
```

Both close with the scope and share the `EffectClient` shape.

### Errors

Every failure is a `ProtocolError` with a `tag`: the server's error name
(`GameNotFound`) or a protocol one (`Unauthorized`, `MethodNotFound`,
`InvalidParams`, `Disconnected`). All groups are on the client, but a server
only implements some of them; check `ogi.serverGroups`, or expect
`MethodNotFound`.

## What to build next

1. **Svelte adapter.** A `readable` per list on top of `latest`.
2. **Electron transport (optional).** If the renderer should skip the socket,
   add an IPC transport behind the same `EffectClient` shape.

## Addon Connection (existing)

```ts
import { Connection } from '@ogi-sdk/client-kit';

const connection = new Connection({ url: 'ws://localhost:7654' });
const addon = connection.addon('my-addon-id');
```

## Development

```sh
bun install
bun run build
bun run typecheck
```

## Release

```sh
bun run release
# or publish a future/beta tag
bun run release-beta
```
