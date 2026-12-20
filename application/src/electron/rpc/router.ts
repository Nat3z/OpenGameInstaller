import type { BrowserWindow } from 'electron';
import AppEventHandler from '@/electron/handlers/handler.app.js';
import FSEventHandler from '@/electron/handlers/handler.fs.js';
import ImageHandler from '@/electron/handlers/handler.image.js';
import { mergeRouters } from '@/electron/rpc/router-core.js';

/** The shell's procedures: windows, dialogs, updater and artwork. */
export function createElectronRouter(mainWindow: BrowserWindow | null) {
  return mergeRouters(
    AppEventHandler(mainWindow),
    FSEventHandler(),
    ImageHandler()
  );
}
