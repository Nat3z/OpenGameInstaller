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
import { connectLocal } from '@ogi-sdk/client-kit/local';

const ogi = connectLocal(); // finds client.json; reconnects on its own

const stopStatus = ogi.connection.subscribe((status) => console.log(status));
const stopLibrary = ogi.library.subscribe(
  (games) => console.table(games.map((game) => game.name)),
  (error) => console.error(error.tag)
);

// When the view closes, call stopLibrary() and stopStatus().
// At application shutdown, await ogi.close().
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
  the socket drops fails with `Disconnected` and is never replayed. A call
  that finds no connection within `connectTimeout` (default 15 seconds)
  fails with `Disconnected` too.
- watches resubscribe after a drop and start over with a fresh `Snapshot`.
- any other stream failure (the server ending it with an error) goes to the
  watch's `onError` (logged if you pass none) and is not retried.

### Watching lists

`library.subscribe` and `downloads.subscribe` send a complete, readonly list on
the initial snapshot, on changes and after a reconnect. The library keeps the
most recently launched game first. Each subscription returns a stop function.

```ts
const stop = ogi.downloads.subscribe(renderDownloads, showError);
```

Use `.watch(onEvent, onError?)` for raw snapshots and changes, including
individual launch and exit events. The reducers behind `.subscribe` are
exported as `libraryReducer` and `downloadsReducer` for custom folds.

### Connection status

`ogi.connection.subscribe(onStatus)` immediately reports the current
`ConnectionStatus`. A live client stays `connecting` until its first handshake.
It reports `connected` on each successful handshake and `reconnecting` after
each drop. `closed` is final, including a dropped one-shot client.
`ogi.disconnected` settles only on that final transition.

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
