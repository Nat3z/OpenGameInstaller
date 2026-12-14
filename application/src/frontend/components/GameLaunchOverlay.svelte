<script lang="ts">
import { formatError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Effect } from 'effect';
import { onDestroy, onMount } from 'svelte';
import { derived } from 'svelte/store';
import { getApp } from '@/frontend/lib/core/library';
import { ogi } from '@/frontend/lib/core/ogi';
import { runDetached, runFrontendEffect } from '@/frontend/lib/core/runtime';
import { electronRpc } from '@/frontend/lib/electron-rpc';
import {
  gameFocused,
  gamesLaunched,
  launchGameTrigger,
  launchOverlayPlayPageReady,
  selectedView,
} from '@/frontend/store.svelte';

const logger = createLogger(LOGGER_PREFIXES.frontend);

interface Props {
  gameId: number;
  onComplete: () => void;
  onError: (error: string) => void;
}

let { gameId, onComplete, onError }: Props = $props();

let gameName = $state('Please wait');
let status = $state<'loading' | 'running' | 'success' | 'error'>('loading');
let errorMessage = $state('');
let hookType: 'pre' | 'post' | null = $state(null);
let isHookOnly = $state(false);
let wrapperCommand: string | null = $state(null);
let isWrapperLaunch = $state(false);
const timeouts: ReturnType<typeof setTimeout>[] = [];
let isMounted = false;
let unsubscribeLaunchState: (() => void) | null = null;
let unsubscribeReconnect: (() => void) | null = null;
let quitHeld = false;

// While held, a quit (e.g. Steam stopping the game) waits for the launch flow
// so post-launch hooks still run before the app exits.
function setQuitHold(active: boolean) {
  quitHeld = active;
  runDetached(electronRpc.app.setQuitHold(active), 'Failed to set quit hold');
}

// The host runs post hooks itself (and finishes them before it stops), so
// the hold ends with the game: on its exit, or, when it exited while the
// host was unreachable (no exit event), on the reconnect that finds it gone.
const onExit = (event: Event): void => {
  if ((event as CustomEvent<{ id: number }>).detail.id === gameId)
    setQuitHold(false);
};

function releaseHoldWithGame() {
  document.addEventListener('game:exit', onExit);
  let dropped = false;
  unsubscribeReconnect = ogi.connection.subscribe((status) => {
    if (status !== 'connected') {
      dropped = true;
      return;
    }
    if (!dropped) return;
    dropped = false;
    void runFrontendEffect(
      ogi.effect.library.running().pipe(Effect.either)
    ).then((running) => {
      if (running._tag === 'Right' && !running.right.includes(gameId))
        setQuitHold(false);
    });
  });
}

onMount(async () => {
  isMounted = true;
  // Parse query parameters
  const urlParams = new URLSearchParams(window.location.search);
  const hookTypeParam = urlParams.get('hookType');
  const noLaunchParam = urlParams.get('noLaunch');
  wrapperCommand = urlParams.get('wrapperCommand');
  isWrapperLaunch = !!wrapperCommand;

  hookType =
    hookTypeParam === 'pre' ? 'pre' : hookTypeParam === 'post' ? 'post' : null;
  isHookOnly = noLaunchParam === 'true' && hookType !== null;

  // wait 200 ms for the events to register
  await new Promise((r) => setTimeout(r, 200));

  try {
    const libraryInfo = await getApp(gameId);

    if (!libraryInfo) {
      status = 'error';
      errorMessage = 'Game not found in library';
      onError('Game not found');
      return;
    }

    gameName = libraryInfo.name;
    status = 'running';
    setQuitHold(true);
    releaseHoldWithGame();

    if (isHookOnly && hookType) {
      // Hook-only mode: the host runs one stage's addon hooks, no game.
      logger.sync.info(
        `[GameLaunchOverlay] Running ${hookType}-launch hooks for ${gameName}`
      );

      const hookResult = await runFrontendEffect(
        ogi.effect.library
          .hooks({ appID: gameId, stage: hookType })
          .pipe(Effect.either)
      );
      setQuitHold(false);
      if (hookResult._tag === 'Right') {
        status = 'success';
        const t = setTimeout(() => {
          if (isMounted) {
            onComplete();
            runFrontendEffect(electronRpc.app.quit());
          }
        }, 2000);
        timeouts.push(t);
      } else {
        logger.sync.error(
          `[GameLaunchOverlay] ${hookType}-launch hooks failed:`,
          hookResult.left
        );
        status = 'error';
        errorMessage = formatError(hookResult.left) || 'Hook execution failed';
        onError(errorMessage);
        const t = setTimeout(() => {
          if (isMounted) runFrontendEffect(electronRpc.app.quit());
        }, 5000);
        timeouts.push(t);
      }
    } else if (isWrapperLaunch && wrapperCommand) {
      // Wrapper mode: the host runs pre hooks, the Steam wrapper, then post
      // hooks once it exits; `GameSessionEnded` closes this window.
      logger.sync.info(
        `[GameLaunchOverlay] Running wrapped launch for ${gameName}: ${wrapperCommand}`
      );
      const launched = await runFrontendEffect(
        ogi.effect.library
          .launch({ appID: gameId, wrapper: wrapperCommand })
          .pipe(Effect.either)
      );
      if (launched._tag === 'Left') {
        setQuitHold(false);
        status = 'error';
        errorMessage = formatError(launched.left) || 'Wrapped launch failed';
        onError(errorMessage);
        const t = setTimeout(() => {
          if (isMounted) runFrontendEffect(electronRpc.app.quit());
        }, 5000);
        timeouts.push(t);
        return;
      }
      await runFrontendEffect(electronRpc.app.hideWindow());
      status = 'running';
    } else if (libraryInfo.umu) {
      // Open the play page in the background and trigger the play button
      // so that the full PlayPage launch flow (addon pre-launch, etc.) runs
      launchOverlayPlayPageReady.set(undefined);
      selectedView.set('library');
      gameFocused.set(gameId);

      const READINESS_TIMEOUT_MS = 5000;
      const ready = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => {
          unsub();
          resolve(false);
        }, READINESS_TIMEOUT_MS);
        const unsub = launchOverlayPlayPageReady.subscribe((readyGameId) => {
          if (readyGameId === gameId) {
            clearTimeout(timeout);
            unsub();
            resolve(true);
          }
        });
      });
      if (!ready) {
        setQuitHold(false);
        status = 'error';
        errorMessage =
          'Library view did not load in time. Please try launching again.';
        onError(errorMessage);
        return;
      }
      launchGameTrigger.set(gameId);

      // The launch flow is over once PlayPage has cleared the game (cancelled,
      // failed, or exited). The main process holds a quit for its post hooks.
      const launchActive = derived(
        gamesLaunched,
        (launched) => !!launched[gameId]
      );
      let launchSeen = false;
      unsubscribeLaunchState = launchActive.subscribe((active) => {
        if (active) {
          launchSeen = true;
        } else if (launchSeen) {
          setQuitHold(false);
          unsubscribeLaunchState?.();
          unsubscribeLaunchState = null;
        }
      });

      // Keep this overlay mounted for Steam shortcut launches.
      // The window will be hidden on game:launch and shown again on game:exit.
      status = 'running';
    } else {
      setQuitHold(false);
      status = 'error';
      errorMessage =
        'Game is not configured for Steam shortcut launching (UMU mode required)';
      onError(errorMessage);
    }
  } catch (error) {
    setQuitHold(false);
    logger.sync.error('[GameLaunchOverlay] Error launching game:', error);
    status = 'error';
    errorMessage =
      error instanceof Error ? error.message : 'Unknown error occurred';
    onError(errorMessage);
  }
});

onDestroy(() => {
  isMounted = false;
  if (quitHeld) setQuitHold(false);
  document.removeEventListener('game:exit', onExit);
  unsubscribeReconnect?.();
  unsubscribeLaunchState?.();
  for (const id of timeouts) clearTimeout(id);
  timeouts.length = 0;
});
</script>

<div
  class="fixed inset-0 z-10 flex flex-col items-center justify-center bg-[#1a1a1a] text-white"
>
  <div class="flex flex-col items-center gap-6 p-8">
    {#if status === 'loading' || status === 'running'}
      <!-- Spinner -->
      <div class="relative">
        <div
          class="w-16 h-16 border-4 border-[#333] border-t-[#4CAF50] rounded-full custom-animate-spin"
        ></div>
      </div>
    {:else if status === 'success'}
      <!-- Success checkmark -->
      <div class="w-16 h-16 flex items-center justify-center">
        <svg
          class="w-12 h-12 text-[#4CAF50]"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="3"
            d="M5 13l4 4L19 7"
          ></path>
        </svg>
      </div>
    {:else if status === 'error'}
      <!-- Error icon -->
      <div class="w-16 h-16 flex items-center justify-center">
        <svg
          class="w-12 h-12 text-red-500"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="3"
            d="M6 18L18 6M6 6l12 12"
          ></path>
        </svg>
      </div>
    {/if}

    <div class="text-center">
      <h2 class="text-2xl font-semibold mb-2">
        {#if status === 'loading'}
          Loading game info...
        {:else if status === 'running'}
          {#if isHookOnly}
            Running {hookType}-launch hooks...
          {:else if isWrapperLaunch}
            Running wrapped launch...
          {:else}
            Launching game...
          {/if}
        {:else if status === 'success'}
          {#if isHookOnly}
            {hookType === 'pre' ? 'Pre-launch' : 'Post-launch'} hooks complete!
          {:else if isWrapperLaunch}
            Wrapped launch complete!
          {:else}
            Game launched!
          {/if}
        {:else if status === 'error'}
          {#if isHookOnly}
            {hookType === 'pre' ? 'Pre-launch' : 'Post-launch'} hooks failed
          {:else if isWrapperLaunch}
            Wrapped launch failed
          {:else}
            Launch failed
          {/if}
        {/if}
      </h2>

      <p class="text-lg opacity-80">{gameName}</p>

      {#if status === 'error'}
        <p class="text-sm text-red-400 mt-4 max-w-md opacity-70">
          {errorMessage}
        </p>
      {/if}

      {#if isHookOnly || isWrapperLaunch}
        <p class="text-sm text-gray-400 mt-4">Closing application...</p>
      {/if}
    </div>
  </div>

  <!-- Progress bar for visual feedback -->
  {#if status === 'running'}
    <div class="absolute bottom-0 left-0 w-full h-1 bg-[#333]">
      <div class="h-full bg-[#4CAF50] animate-pulse" style="width: 100%"></div>
    </div>
  {/if}
</div>

<style>
  @keyframes custom-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .custom-animate-spin {
    animation: custom-spin 1s linear infinite;
  }
</style>
