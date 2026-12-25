import { randomUUID } from 'node:crypto';
import type { AppEvent } from '@ogi-sdk/protocol';
import { contextBridge, ipcRenderer } from 'electron';
import {
  ELECTRON_RPC_CHANNEL,
  type ElectronRpcTransport,
} from '@/lib/electron-rpc.js';

// Filesystem access is deliberately absent: the renderer reaches the shell
// through the RPC layer and everything else through the Bun host.
const rpcSessionId = randomUUID();
const electronRpcTransport: ElectronRpcTransport = {
  invoke: (message) =>
    ipcRenderer.invoke(ELECTRON_RPC_CHANNEL, {
      sessionId: rpcSessionId,
      message,
    }),
};

const electronApi = {
  getVersion: (): string => ipcRenderer.sendSync('get-version'),
  getTheme: (): string => ipcRenderer.sendSync('get-initial-theme'),
  isDev: (): boolean => ipcRenderer.sendSync('is-dev'),
  /** Shell-only app events (startup migrations, changelog, toasts). Main
   * holds startup's events until this listener is attached. */
  onAppEvent: (listener: (event: AppEvent) => void): void => {
    ipcRenderer.on('app-event', (_, event: AppEvent) => listener(event));
    ipcRenderer.send('app-events-ready');
  },
};

export type ElectronApi = typeof electronApi;

contextBridge.exposeInMainWorld('electronAPI', electronApi);
contextBridge.exposeInMainWorld('electronRpcTransport', electronRpcTransport);

const dispatch = (name: string, detail: unknown): void => {
  document.dispatchEvent(new CustomEvent(name, { detail }));
};

// Single-window / Steam Deck: the main window shows splash.html first.
ipcRenderer.on('splash-status', (_, text: string, subtext?: string) =>
  dispatch('splash-status', { text, subtext })
);
ipcRenderer.on(
  'splash-progress',
  (_, current: number, total: number, speed?: string) =>
    dispatch('splash-progress', { current, total, speed })
);
