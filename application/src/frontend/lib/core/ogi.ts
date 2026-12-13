import { OGIClient } from '@ogi-sdk/client-kit';
import { Effect } from 'effect';
import { electronRpc } from '@/frontend/lib/electron-rpc';

/**
 * The renderer's connection to core: the same live `OGIClient` any other
 * frontend uses. It reconnects by itself and its watches resubscribe, so
 * nothing here tracks the connection. Credentials are asked for on every
 * attempt; null means the server is still starting (it waits on addons).
 */
export const ogi: OGIClient = OGIClient.live({
  credentials: electronRpc.app
    .clientConnection()
    .pipe(
      Effect.flatMap((info) =>
        info ? Effect.succeed(info) : Effect.fail('not ready')
      )
    ),
  retryDelay: '500 millis',
});
