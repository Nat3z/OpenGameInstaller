<script lang="ts">
import type { FoundGame } from '@ogi-sdk/client-kit';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { onDestroy, onMount, tick } from 'svelte';
import FoundGamesModal from '@/frontend/components/built/FoundGamesModal.svelte';
import MissingGamesModal from '@/frontend/components/built/MissingGamesModal.svelte';
import Image from '@/frontend/components/Image.svelte';
import PlayPage from '@/frontend/components/PlayPage.svelte';
import MigrateIcon from '@/frontend/Icons/MigrateIcon.svelte';
import UpdateIcon from '@/frontend/Icons/UpdateIcon.svelte';
import {
  filterLibrary,
  findGamesOnDisk,
  findMissingGames,
  getApp,
  getRecentlyPlayed,
  keepMissingGames,
  skipFoundGames,
} from '@/frontend/lib/core/library';
import { keepWatching, ogi } from '@/frontend/lib/core/ogi';
import { runFrontendEffect } from '@/frontend/lib/core/runtime';
import { electronRpc } from '@/frontend/lib/electron-rpc';
import { updatesManager } from '@/frontend/states.svelte';
import {
  createNotification,
  gameFocused,
  launchGameTrigger,
} from '@/frontend/store.svelte';

const logger = createLogger(LOGGER_PREFIXES.frontend);
const connection = ogi.connection;

let library = $state.raw<readonly LibraryInfo[]>([]);
let recentlyPlayed = $derived(getRecentlyPlayed(library));
let selectedApp = $state.raw<LibraryInfo>();
let removeBusy = $state(false);
let loading = $state(true);
let libraryError = $state(false);
let searchQuery = $state('');
let filteredGames = $derived(filterLibrary(library, searchQuery));
let isSearching = $derived(searchQuery.trim().length > 0);
let os: string | undefined = $state(undefined);
let osLoading = $state(true);
let revealLibraryEntries = $state(false);
let revealLibraryDelayActive = $state(false);
let revealLibraryTimer: ReturnType<typeof setTimeout> | undefined;
let missingGames: LibraryInfo[] = $state([]);
let foundGames: FoundGame[] = $state([]);
let scanningFolder = $state(false);
// Bumped per check and on close so a stale result never reopens a modal.
let missingGamesCheck = 0;
let foundGamesCheck = 0;
// Bumped per focus request, so a slow lookup never replaces a newer pick.
let focusRequest = 0;

let { exitPlayPage = $bindable() } = $props();

onMount(() => {
  exitPlayPage = () => {
    selectedApp = undefined;
    removeBusy = false;
    void checkMissingGames();
  };

  void checkMissingGames();
  void runFrontendEffect(electronRpc.app.getOS()).then((platform) => {
    os = platform;
    osLoading = false;
  });

  return keepWatching(
    ogi.library.subscribe,
    (games: readonly LibraryInfo[]) => {
      library = games;
      loading = false;
      libraryError = false;
      // Removal is published before the dialog finishes showing file deletion.
      if (selectedApp) {
        const updated = games.find((game) => game.appID === selectedApp?.appID);
        if (updated || !removeBusy) selectedApp = updated;
      }
    },
    (error) => {
      loading = false;
      libraryError = true;
      logger.sync.error('Library stopped updating:', error);
      createNotification({
        id: 'library-watch',
        type: 'error',
        message: 'Library stopped updating. Retrying…',
      });
    }
  );
});

// Run disk scans separately so they never delay the grid.
// Waits on the disk scan (bounded per drive) so a game that moved folders is
// offered back with its setup intact instead of offered for removal; found
// games show first and are left out of the missing ones.
async function checkMissingGames() {
  const check = ++missingGamesCheck;
  const foundCheck = ++foundGamesCheck;
  try {
    const [missing, found] = await Promise.all([
      findMissingGames(),
      findGamesOnDisk().catch((err) => {
        logger.sync.error('Failed to look for games on disk:', err);
        return [];
      }),
    ]);
    const moved = new Set(found.map((entry) => entry.game.appID));
    if (foundCheck === foundGamesCheck) foundGames = found;
    if (check === missingGamesCheck) {
      missingGames = missing.filter((game) => !moved.has(game.appID));
    }
  } catch (err) {
    logger.sync.error('Failed to check for missing games:', err);
  }
}

function closeMissingGames(kept: number[]) {
  keepMissingGames(kept);
  missingGamesCheck++;
  missingGames = [];
}

function closeFoundGames(skipped: string[], importedAny: boolean) {
  skipFoundGames(skipped);
  foundGamesCheck++;
  foundGames = [];
  if (importedAny) {
    // Entries that were moved are no longer missing.
    void checkMissingGames();
  }
}

async function scanFolderForGames() {
  try {
    const folder = await runFrontendEffect(
      electronRpc.fs.dialog.showOpenDialog({ properties: ['openDirectory'] })
    );
    if (!folder) return;
    scanningFolder = true;
    const found = await findGamesOnDisk(folder);
    if (found.length === 0) {
      createNotification({
        id: Math.random().toString(36).substring(7),
        message: 'No games to add were found in that folder',
        type: 'info',
      });
    }
    foundGamesCheck++;
    foundGames = found;
  } catch (err) {
    logger.sync.error('Failed to scan folder for games:', err);
  } finally {
    scanningFolder = false;
  }
}

async function runInitialLibraryReveal() {
  revealLibraryEntries = false;
  revealLibraryDelayActive = false;
  if (revealLibraryTimer) {
    clearTimeout(revealLibraryTimer);
    revealLibraryTimer = undefined;
  }

  await tick();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
  revealLibraryDelayActive = true;
  revealLibraryEntries = true;
  revealLibraryTimer = setTimeout(() => {
    revealLibraryDelayActive = false;
  }, 1400);
}

function getLibraryEntryDelay(index: number): string {
  const delay = revealLibraryDelayActive ? Math.min(index * 45, 900) : 0;
  return `--library-entry-delay: ${delay}ms;`;
}

function needsUmuMigration(app: LibraryInfo): boolean {
  return (
    os === 'linux' &&
    app.launchExecutable.toLowerCase().endsWith('.exe') &&
    !app.umu
  );
}

function hasVisibleAppUpdate(app: LibraryInfo): boolean {
  const update = updatesManager.getAppUpdate(app.appID);
  if (!update?.updateAvailable || !update.updateVersion) return false;
  return !updatesManager.isAppUpdateDismissed(app.appID, update.updateVersion);
}

// A Steam shortcut or store page can ask for a game before the first
// snapshot has it (or after the watch failed): the host is asked directly.
$effect(() => {
  const appID: number | undefined = $gameFocused;
  if (appID === undefined || loading) return;
  gameFocused.set(undefined);
  removeBusy = false;
  const request = ++focusRequest;
  const listed = library.find((app) => app.appID === appID);
  if (listed) {
    selectedApp = listed;
    return;
  }
  void getApp(appID)
    .catch(() => null)
    .then((app) => {
      if (request !== focusRequest) return;
      selectedApp = app ?? undefined;
      // No play page opens for it, so nothing would take its launch.
      if (!app)
        launchGameTrigger.update((id) => (id === appID ? undefined : id));
    });
});

$effect(() => {
  if (!selectedApp && !osLoading && !loading) void runInitialLibraryReveal();
});

onDestroy(() => {
  if (revealLibraryTimer) clearTimeout(revealLibraryTimer);
});
</script>

{#key selectedApp?.appID}
  <div class="relative w-full h-full overflow-x-hidden">
    {#if selectedApp}
      <PlayPage libraryInfo={selectedApp} {exitPlayPage} bind:removeBusy />
    {:else if osLoading}
      <div class="flex justify-center items-center w-full h-full">
        <div
          class="animate-spin rounded-full h-8 w-8 border-b-2 border-accent-dark"
        ></div>
      </div>
    {:else if os === 'win32' || os === 'darwin' || os === 'linux'}
      <div
        class="flex flex-col w-full h-full overflow-y-auto overflow-x-hidden gap-4 pb-8"
      >
        {#if $connection !== 'connected'}
          <p role="status" class="px-4 text-sm text-text-secondary">
            {#if $connection === 'closed'}
              Library connection closed
            {:else if $connection === 'reconnecting'}
              Reconnecting to the library…
            {:else}
              Connecting to the library…
            {/if}
          </p>
        {/if}

        <!-- Recently Played Section -->
        {#if !isSearching && recentlyPlayed.length > 0}
          <div class="space-y-6">
            <div class="bg-accent-lighter px-4 py-2 rounded-lg">
              <h2 class="text-xl font-semibold text-accent-dark">
                Recently Played
              </h2>
            </div>
            <div
              class="flex gap-4 flex-row flex-nowrap overflow-x-hidden pt-8 -mt-8 pb-6 -mb-6 overflow-y-hidden px-4"
            >
              {#each recentlyPlayed as app, index (app.appID)}
                <div class="library-entry-shell w-3/12 shrink-0">
                  <button
                    data-library-item
                    class="library-entry w-full border-none relative transition-all shadow-lg hover:shadow-xl rounded-lg overflow-hidden bg-surface"
                    class:library-entry-visible={revealLibraryEntries}
                    class:library-entry-revealing={revealLibraryDelayActive}
                    style={getLibraryEntryDelay(index)}
                    onclick={() => (selectedApp = app)}
                  >
                    {#if hasVisibleAppUpdate(app) || needsUmuMigration(app)}
                      <div
                        class="absolute top-2 right-2 z-2 flex flex-col items-end gap-1"
                      >
                        {#if hasVisibleAppUpdate(app)}
                          <div
                            class="shadow-md h-6 flex items-center bg-yellow-500 rounded-lg flex-row justify-end gap-1 px-2"
                          >
                            <UpdateIcon
                              fill="#ffffff"
                              width="16px"
                              height="16px"
                            />
                            <p
                              class="text-white text-sm font-open-sans font-semibold"
                            >
                              Update
                            </p>
                          </div>
                        {/if}
                        {#if needsUmuMigration(app)}
                          <div
                            class="shadow-md h-6 flex items-center bg-blue-500 rounded-lg flex-row justify-end gap-1 px-2"
                          >
                            <MigrateIcon
                              fill="#ffffff"
                              width="16px"
                              height="16px"
                            />
                            <p
                              class="text-white text-sm font-open-sans font-semibold"
                            >
                              Migrate
                            </p>
                          </div>
                        {/if}
                      </div>
                    {/if}
                    <Image
                      src={app.capsuleImage}
                      alt={app.name}
                      fallbackTitle
                      class="w-full aspect-2/3 object-cover"
                    />

                  </button>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        <!-- All Games Section -->
        <div class="space-y-6">
          <div
            class="bg-accent-lighter px-4 py-2 rounded-lg flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <h2 class="text-xl font-semibold text-accent-dark">All Games</h2>
            <div class="flex flex-row gap-2 items-center w-full sm:w-auto">
            <button
              class="shrink-0 px-3 py-2 border border-accent rounded-md text-sm text-accent-dark bg-surface hover:bg-accent-lighter transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              disabled={scanningFolder}
              title="Look for installed games in a folder, like a reconnected drive or SD card"
              onclick={() => void scanFolderForGames()}
            >
              {scanningFolder ? 'Scanning…' : 'Find Games'}
            </button>
            <div class="relative w-full sm:w-auto">
              <div
                class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none"
              >
                <svg
                  class="h-4 w-4 text-accent"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                  ></path>
                </svg>
              </div>
              <input
                type="text"
                bind:value={searchQuery}
                placeholder="Search games..."
                class="block w-full sm:w-64 pl-9 pr-3 py-2 border border-accent rounded-md text-sm bg-surface text-text-primary placeholder-accent caret-accent-dark focus:outline-none focus:ring-1 focus:ring-accent-dark focus:border-accent-dark transition-colors"
              />
            </div>
            </div>
          </div>

          {#if filteredGames.length === 0 && !loading}
            <div
              class="flex flex-col gap-4 w-full justify-center items-center py-16"
            >
              <img
                src="./favicon.png"
                alt="content"
                class="w-24 h-24 opacity-50"
              />
              <div class="text-center">
                <h1 class="text-xl text-text-secondary mb-2">
                  {libraryError ? 'Library unavailable' : searchQuery ? 'No games found' : 'No games in library'}
                </h1>
                {#if searchQuery && !libraryError}
                  <p class="text-text-muted">Try adjusting your search terms</p>
                {/if}
              </div>
            </div>
          {:else}
            <div class="grid grid-cols-5 gap-4 overflow-hidden w-full">
              {#each filteredGames as app, appIndex (app.appID)}
                <div class="library-entry-shell">
                  <button
                    data-library-item
                    class="library-entry w-full border-none relative transition-all shadow-lg hover:shadow-xl rounded-lg overflow-hidden bg-white"
                    class:library-entry-visible={revealLibraryEntries}
                    class:library-entry-revealing={revealLibraryDelayActive}
                    style={getLibraryEntryDelay(
                      (isSearching ? 0 : recentlyPlayed.length) + appIndex
                    )}
                    onclick={() => (selectedApp = app)}
                  >
                    {#if hasVisibleAppUpdate(app) || needsUmuMigration(app)}
                      <div
                        class="absolute top-2 right-2 z-2 flex flex-col items-end gap-1"
                      >
                        {#if hasVisibleAppUpdate(app)}
                          <div
                            class="shadow-md h-6 flex items-center bg-yellow-500 rounded-lg flex-row justify-end gap-1 px-2"
                          >
                            <UpdateIcon
                              fill="#ffffff"
                              width="16px"
                              height="16px"
                            />
                          </div>
                        {/if}
                        {#if needsUmuMigration(app)}
                          <div
                            class="shadow-md h-6 flex items-center bg-blue-500 rounded-lg flex-row justify-end gap-1 px-2"
                          >
                            <MigrateIcon
                              fill="#ffffff"
                              width="16px"
                              height="16px"
                            />
                          </div>
                        {/if}
                      </div>
                    {/if}
                    <Image
                      src={app.capsuleImage}
                      alt={app.name}
                      fallbackTitle
                      class="w-full aspect-2/3 object-cover"
                    />

                  </button>
                </div>
              {/each}
            </div>
          {/if}
        </div>

        {#if loading}
          <div class="flex justify-center items-center py-16">
            <div
              class="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"
            ></div>
          </div>
        {/if}
      </div>
    {:else}
      <div
        class="flex flex-col gap-4 w-full justify-center items-center h-full bg-background-color"
      >
        <img src="./favicon.png" alt="content" class="w-32 h-32 opacity-50" />
        <div class="text-center">
          <h1 class="text-2xl font-semibold text-accent-dark mb-2">
            Library Unsupported
          </h1>
          <p class="text-accent max-w-md">
            We're sorry, but library is currently unsupported for {os}. Use
            Steam + Proton to launch games, we already configure it for you!
          </p>
        </div>
      </div>
    {/if}
  </div>
{/key}

{#if foundGames.length > 0 && !selectedApp}
  <FoundGamesModal games={foundGames} onClose={closeFoundGames} />
{:else if missingGames.length > 0 && !selectedApp}
  <MissingGamesModal games={missingGames} onClose={closeMissingGames} />
{/if}

<style>
  .library-entry-shell {
    position: relative;
    padding: 20px 10px 18px;
    margin: -20px -10px -18px;
    isolation: isolate;
  }

  .library-entry-shell:hover,
  .library-entry-shell:focus-within {
    z-index: 12;
  }

  .library-entry-shell [data-library-item].library-entry {
    transform-origin: center top;
  }

  [data-library-item].library-entry {
    opacity: 0;
    transform: translateY(20px);
    transition:
      opacity 420ms cubic-bezier(0.22, 1, 0.36, 1),
      transform 420ms cubic-bezier(0.22, 1, 0.36, 1);
    transition-delay: 0ms;
    will-change: transform, opacity;
  }

  [data-library-item].library-entry.library-entry-visible {
    opacity: 1;
    transform: translateY(0);
  }

  [data-library-item].library-entry.library-entry-visible.library-entry-revealing {
    transition-delay: var(--library-entry-delay, 0ms);
  }

  [data-library-item].library-entry:hover {
    opacity: 1;
    transform: perspective(1000px) rotateX(5deg) scale(1.1) translateY(-12px)
      translateZ(44px);
    z-index: 8;
  }

  [data-library-item].library-entry:focus-visible {
    opacity: 1;
    transform: perspective(1000px) rotateX(3deg) scale(1.05) translateY(-8px)
      translateZ(28px);
    z-index: 8;
  }

  @media (prefers-reduced-motion: reduce) {
    [data-library-item].library-entry {
      opacity: 1;
      transform: none;
      transition: none;
    }
  }
</style>
