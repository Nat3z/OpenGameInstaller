<script lang="ts">
import type { GameRemoval } from '@ogi-sdk/client-kit';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { keepWatching, ogi } from '@/frontend/lib/core/ogi';
import { runDetached, runFrontendEffect } from '@/frontend/lib/core/runtime';
import { electronRpc } from '@/frontend/lib/electron-rpc';
import { gameRemovalTasks, gamesLaunched } from '@/frontend/store.svelte';

const launchParams = new URLSearchParams(window.location.search);
const shortcutLaunchGameId = (() => {
  const launchGameId = launchParams.get('launchGameId');
  if (!launchGameId) return null;
  const parsed = parseInt(launchGameId, 10);
  return Number.isNaN(parsed) ? null : parsed;
})();

const logger = createLogger(LOGGER_PREFIXES.frontend);

const isShortcutLaunchForGame = (appID: number) =>
  shortcutLaunchGameId !== null && shortcutLaunchGameId === appID;

document.addEventListener('game:launch-requested', (event: Event) => {
  const appID = (event as CustomEvent).detail.id;
  gamesLaunched.update((games) => {
    // Events and launch changes arrive on separate feeds; a request that lands
    // after its own `game:launch` must not mark the running game as waiting.
    if (games[appID] !== 'launched') games[appID] = 'launching';
    return games;
  });
});

document.addEventListener('game:launch', (event: Event) => {
  const appID = (event as CustomEvent).detail.id;
  gamesLaunched.update((games) => {
    games[appID] = 'launched';
    return games;
  });

  if (isShortcutLaunchForGame(appID)) {
    runFrontendEffect(electronRpc.app.hideWindow());
  }
});

document.addEventListener('game:launch-error', (event: Event) => {
  const appID = (event as CustomEvent).detail.id;
  gamesLaunched.update((games) => {
    // A forwarded launch of a game already running fails too; it still runs.
    if (games[appID] !== 'launched') delete games[appID];
    return games;
  });
});

// Background deletions live on the host; the list arrives on subscribe, after
// each change and after a reconnect. Finished tasks stay until dismissed, and
// the host sends the completion notification itself.
keepWatching(
  ogi.removals.subscribe,
  (removals: readonly GameRemoval[]) => {
    gameRemovalTasks.update((tasks) =>
      removals.map((removal) => ({
        ...removal,
        timestamp:
          tasks.find((task) => task.id === removal.id)?.timestamp ?? Date.now(),
      }))
    );
  },
  (error) =>
    logger.sync.warn('Game removals stopped updating; resubscribing', error)
);

// The host runs every session's post hooks and frees the game (the window
// may be gone by then), so the window only clears its state. A quit
// waits for those hooks.
document.addEventListener('game:exit', (event: Event) => {
  const appID = (event as CustomEvent).detail.id as number;
  gamesLaunched.update((games) => {
    delete games[appID];
    return games;
  });
  // Unhidden so a post hook's form has somewhere to show.
  if (isShortcutLaunchForGame(appID))
    runDetached(electronRpc.app.showWindow(), 'Failed to show the window');
});

// A shortcut window hidden while its game runs comes back for any prompt.
for (const prompt of ['input-asked', 'confirm-asked'])
  document.addEventListener(prompt, () => {
    if (shortcutLaunchGameId !== null)
      runDetached(electronRpc.app.showWindow(), 'Failed to show the window');
  });

// A Steam shortcut's window is done once its session's post hooks are.
document.addEventListener('game:session-ended', (event: Event) => {
  const appID = (event as CustomEvent).detail.id as number;
  if (isShortcutLaunchForGame(appID))
    runDetached(electronRpc.app.close(), 'Failed to close the window');
});
</script>
