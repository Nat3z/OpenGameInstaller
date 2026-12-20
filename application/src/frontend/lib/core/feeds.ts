import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import type { AppEvent, LibraryChange, Prompt } from '@ogi-sdk/protocol';
import { hostToken, keepWatching, ogi } from '@/frontend/lib/core/ogi';
import { addonUpdates, gamesLaunched } from '@/frontend/store.svelte';

/**
 * Host feeds (`events.watch`, `library.watch`, `prompts.watch`) turned into
 * the document events the views already listen for. Watches resubscribe on
 * reconnect (and `keepWatching` after a failed stream), so a restarted host
 * replays its open prompts and the ones it lost are closed. Events have no
 * replay, so sticky state (pending addon updates) is read again on every
 * connect.
 */

const logger = createLogger(LOGGER_PREFIXES.frontend);
const stopped = (feed: string) => (error: unknown) =>
  logger.sync.warn(`${feed} stopped updating; resubscribing`, error);

const emit = (name: string, detail?: unknown): void => {
  document.dispatchEvent(new CustomEvent(name, { detail }));
};

/** The document event (name and detail) each app event becomes. */
const toDocumentEvent = (event: AppEvent): [string, unknown?] => {
  switch (event._tag) {
    case 'Notification':
      return [
        'new-notification',
        { id: event.id, type: event.level, message: event.message },
      ];
    case 'AddonsStarted':
      return ['all-addons-started'];
    case 'AddonManifestsReady':
      return ['addon-manifests-ready'];
    case 'AddonUpdateAvailable':
      return ['addon:update-available', event.addon];
    case 'AddonUpdated':
      return ['addon:updated', event.addon];
    case 'GameLaunchRequested':
      return ['game:launch-requested', { id: event.appID }];
    case 'GameLaunchFailed':
      return ['game:launch-error', { id: event.appID }];
    case 'GameSessionEnded':
      return ['game:session-ended', { id: event.appID }];
    case 'Migration':
      return [`migration:event:${event.name}`, event.name];
    case 'ShowChangelog':
      return ['app:show-changelog', { version: event.version }];
    case 'OobeLog':
      return ['oobe:log', event.line];
  }
};

/** Games seen running whose `game:session-ended` has not come yet. */
const openSessions = new Set<number>();

const onAppEvent = (event: AppEvent): void => {
  if (event._tag === 'GameSessionEnded') openSessions.delete(event.appID);
  emit(...toDocumentEvent(event));
};

const onLibraryChange = (change: LibraryChange): void => {
  if (change._tag === 'Launched') {
    openSessions.add(change.appID);
    emit('game:launch', { id: change.appID, managed: change.managed });
  } else if (change._tag === 'Exited')
    emit('game:exit', { id: change.appID, managed: change.managed });
};

/** The host the last snapshot came from. */
let syncedHost: string | undefined;

/**
 * A (re)connect's snapshot: the host may have restarted, or games exited
 * while the feed was down, so `gamesLaunched` follows what really runs. A
 * game gone since gets the exit its lost events would have brought, so a
 * hidden shortcut window comes back. A session seen open is over when the
 * host restarted (a new host never learns the old one's sessions, and a
 * clean stop finished their post hooks first) or when this host no longer
 * has it (its `GameSessionEnded` was lost); one still in its hooks gets the
 * event live. A launch still being set up is left to its own events.
 */
const syncRunning = (): void => {
  Promise.all([ogi.library.running(), ogi.library.sessions()]).then(
    ([running, sessions]) => {
      const host = hostToken();
      const restarted = syncedHost !== undefined && syncedHost !== host;
      syncedHost = host;
      const live = new Set(running.map(String));
      const exited: number[] = [];
      gamesLaunched.update((games) => {
        for (const id of Object.keys(games))
          if (games[id] === 'launched' && !live.has(id)) {
            delete games[id];
            exited.push(Number(id));
          }
        for (const id of live) games[id] = 'launched';
        return games;
      });
      for (const id of exited) emit('game:exit', { id });
      const open = new Set(sessions);
      for (const id of [...openSessions])
        if (restarted || !open.has(id)) {
          openSessions.delete(id);
          emit('game:session-ended', { id });
        }
      for (const id of running) openSessions.add(id);
    },
    () => {}
  );
};

/** Prompts the host has open; a restarted host's snapshot drops dead ones. */
const openPrompts = new Set<string>();

const closePrompt = (id: string): void => {
  openPrompts.delete(id);
  emit('input-closed', { id });
};

// Not accepted: another client answered first (or the prompt is gone), so
// this window just closes it.
const reply = (
  id: string,
  answer: Parameters<typeof ogi.prompts.reply>[0]['answer']
) =>
  ogi.prompts.reply({ id, answer }).then(({ accepted }) => {
    if (!accepted) closePrompt(id);
  });

const onPrompt = (prompt: Prompt): void => {
  openPrompts.add(prompt.id);
  if (prompt._tag === 'Input') {
    emit('input-asked', {
      id: prompt.id,
      config: prompt.config,
      name: prompt.title,
      description: prompt.description,
      reply: (values: Record<string, string | number | boolean>) =>
        reply(prompt.id, { _tag: 'Input', values }),
    });
    return;
  }
  emit('confirm-asked', {
    ...prompt,
    reply: (confirmed: boolean) =>
      reply(prompt.id, { _tag: 'Confirm', confirmed }),
  });
};

/**
 * Subscribes once for the window's lifetime. Call before anything slow at
 * startup: what the host publishes before this is gone.
 */
export function watchHostFeeds(): void {
  keepWatching(
    ogi.events.watch,
    (event) => {
      if (event._tag === 'Update') onAppEvent(event.value);
    },
    stopped('Host events')
  );
  // The host found these before this window (or this connection) existed.
  ogi.connection.subscribe((status) => {
    if (status !== 'connected') return;
    ogi.addons.pendingUpdates().then(
      (links) => addonUpdates.set([...links]),
      () => {}
    );
  });
  keepWatching(
    ogi.library.watch,
    (event) => {
      if (event._tag === 'Update') onLibraryChange(event.value);
      else syncRunning();
    },
    stopped('Library changes')
  );
  keepWatching(
    ogi.prompts.watch,
    (event) => {
      if (event._tag === 'Snapshot') {
        // After a reconnect: what the old host had open and this one doesn't
        // will never be answered.
        const live = new Set(event.value.map((prompt) => prompt.id));
        for (const id of [...openPrompts]) if (!live.has(id)) closePrompt(id);
        event.value.forEach(onPrompt);
      } else if (event.value._tag === 'Opened') onPrompt(event.value.prompt);
      else closePrompt(event.value.id);
    },
    stopped('Prompts')
  );
}

/**
 * The desktop shell's own events (startup migrations, changelog). Main
 * queues them until this attaches, so call it once the views are mounted.
 */
export function watchShellEvents(): void {
  window.electronAPI.onAppEvent((event) => emit(...toDocumentEvent(event)));
}
