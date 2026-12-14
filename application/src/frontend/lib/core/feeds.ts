import type { AppEvent, LibraryChange, Prompt } from '@ogi-sdk/protocol';
import { ogi } from '@/frontend/lib/core/ogi';

/**
 * Host feeds (`events.watch`, `library.watch`, `prompts.watch`) turned into
 * the document events the views already listen for. Watches resubscribe on
 * reconnect, so a restarted host just replays its open prompts.
 */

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

const onLibraryChange = (change: LibraryChange): void => {
  if (change._tag === 'Launched')
    emit('game:launch', { id: change.appID, managed: change.managed });
  else if (change._tag === 'Exited')
    emit('game:exit', { id: change.appID, managed: change.managed });
};

const reply = (
  id: string,
  answer: Parameters<typeof ogi.prompts.reply>[0]['answer']
) => ogi.prompts.reply({ id, answer }).then(() => undefined);

const onPrompt = (prompt: Prompt): void => {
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

/** Subscribes once for the window's lifetime. */
export function watchHostFeeds(): void {
  ogi.events.watch((event) => {
    if (event._tag === 'Update') emit(...toDocumentEvent(event.value));
  });
  // The desktop shell's own events (startup migrations, changelog).
  window.electronAPI.onAppEvent((event) => emit(...toDocumentEvent(event)));
  ogi.library.watch((event) => {
    if (event._tag === 'Update') onLibraryChange(event.value);
  });
  ogi.prompts.watch((event) => {
    if (event._tag === 'Snapshot') event.value.forEach(onPrompt);
    else if (event.value._tag === 'Opened') onPrompt(event.value.prompt);
    else emit('input-closed', { id: event.value.id });
  });
}
