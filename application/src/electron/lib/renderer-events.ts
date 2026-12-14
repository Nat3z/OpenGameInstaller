import type { AppEvent } from '@ogi-sdk/protocol';
import { BrowserWindow } from 'electron';

/**
 * Shell-only app events (startup migrations, changelog, toasts) for the
 * window. Everything else reaches the renderer from the host's feeds. Events
 * sent before the renderer attaches its listener are queued until
 * `flushRendererEvents`.
 */
let ready = false;
const queued: AppEvent[] = [];

const send = (event: AppEvent): void => {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send('app-event', event);
};

export const publishShellEvent = (event: AppEvent): void => {
  if (ready) send(event);
  else queued.push(event);
};

export const notifyShell = (
  level: 'info' | 'success' | 'warning' | 'error',
  message: string
): void =>
  publishShellEvent({
    _tag: 'Notification',
    id: Math.random().toString(36).slice(2, 9),
    level,
    message,
  });

/** The renderer is listening; replays what startup queued for it. */
export const flushRendererEvents = (): void => {
  ready = true;
  for (const event of queued.splice(0)) send(event);
};
