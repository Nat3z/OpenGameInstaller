import { OGIClient, type ProtocolError } from '@ogi-sdk/client-kit';
import { Effect } from 'effect';
import { electronRpc } from '@/frontend/lib/electron-rpc';

let token: string | undefined;
/** The token of the host last connected to; each host start makes a new one. */
export const hostToken = (): string | undefined => token;

/**
 * The renderer's connection to core: the same live `OGIClient` any other
 * frontend uses. It reconnects by itself and its watches resubscribe, so
 * nothing here tracks the connection. Credentials are asked for on every
 * attempt; null means the server is still starting (it waits on addons).
 */
export const ogi: OGIClient = OGIClient.live({
  credentials: electronRpc.app.clientConnection().pipe(
    Effect.flatMap((info) => {
      if (!info) return Effect.fail('not ready');
      token = info.token;
      return Effect.succeed(info);
    })
  ),
  retryDelay: '500 millis',
});

/**
 * Keeps a watch alive. The client already resubscribes after a drop; any
 * other failure (the host ending the stream with an error) resubscribes
 * after `retryMs`. `onError` hears the first failure only, until an event
 * arrives again. `Disconnected` here means the client closed: no retry.
 */
export const keepWatching = <A>(
  watch: (
    onEvent: (event: A) => void,
    onError: (error: ProtocolError) => void
  ) => () => void,
  onEvent: (event: A) => void,
  onError: (error: ProtocolError) => void,
  retryMs: number = 3000
): (() => void) => {
  let stop: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failing = false;
  let stopped = false;
  const start = (): void => {
    stop = watch(
      (event) => {
        failing = false;
        onEvent(event);
      },
      (error) => {
        if (!failing) onError(error);
        failing = true;
        if (stopped || error.tag === 'Disconnected') return;
        timer = setTimeout(start, retryMs);
      }
    );
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stop();
  };
};
