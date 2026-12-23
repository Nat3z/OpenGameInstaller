# @ogi-sdk/connect

`@ogi-sdk/connect` provides the typed WebSocket protocol primitives used by OpenGameInstaller addons and the addon server. It defines shared event names, argument/response types, message builders, and a request/response socket wrapper so integrations can communicate without hand-writing protocol envelopes.

## Installation

```sh
bun add @ogi-sdk/connect
```

## Usage

```ts
import { EventResponseSocket } from '@ogi-sdk/connect';
import { Effect } from 'effect';

// Wrap a WebSocket-like object to send messages and await correlated responses.
const program = Effect.gen(function* () {
  const transport = yield* EventResponseSocket.make(socket);
  return yield* transport.send({ event: 'ping', args: {} });
});
await Effect.runPromise(program);
```

## API overview

- `addonProtocol` is the registry the event and message types derive from.
- `EventResponseSocket` wraps standard WebSocket-like transports, parses JSON messages, dispatches event listeners, and correlates responses by message id.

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

See [lib/index.ts](./lib/index.ts) and the generated TypeScript declarations for fuller API details and integration examples used by the addon server and `ogi-addon`.
