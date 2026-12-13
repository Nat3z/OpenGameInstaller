import { createInterface } from 'node:readline';
import type {
  ConnectionStatus,
  Download,
  LibraryEntry,
  ProtocolError,
} from '@ogi-sdk/client-kit';
import { connectLocal } from '@ogi-sdk/client-kit/local';
import type { FailedSetup, Prompt, PromptAnswer } from '@ogi-sdk/protocol';

const ogi = connectLocal();
const terminal = createInterface({
  input: process.stdin,
  output: process.stdout,
});
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const help = `find [name]    launch <appID>    addons    search <appID> [storefront]
install <number>    pause/resume/cancel/retry/dismiss <id>    quit`;

type Choice = {
  appID: number;
  addonSource: string;
  result: { name: string; downloadType: string; storefront: string };
};

let status: ConnectionStatus = 'connecting';
let games: ReadonlyArray<LibraryEntry> | undefined;
let downloads: ReadonlyArray<Download> = [];
let failures: ReadonlyArray<FailedSetup> = [];
let prompts: ReadonlyArray<Prompt> = [];
let choices: Choice[] = [];
let searchVersion = 0;
let query = '';
let message = '';

// Game names and host errors can contain terminal control characters.
const text = (value: string): string => value.replace(/\p{Cc}/gu, ' ');

function render(): void {
  if (status === 'closed') return;
  if (interactive) console.clear();
  console.log(`OpenGameInstaller   ${status}\n`);
  const matches = games?.filter((game) =>
    game.name.toLowerCase().includes(query.toLowerCase())
  );
  if (!matches) console.log('Waiting for the library…');
  else if (!matches.length) console.log(query ? 'No matches' : 'Library empty');
  else
    for (const game of matches)
      console.log(`  ${game.appID}  ${text(game.name)}`);

  if (choices.length) console.log('\nInstall options');
  choices.forEach(({ result, addonSource }, index) =>
    console.log(
      text(
        `  ${index + 1}. ${result.name} · ${addonSource} · ${result.downloadType}`
      )
    )
  );
  if (downloads.length || failures.length) console.log('\nDownloads');
  for (const item of downloads) {
    const percent = Math.round(item.progress * 100);
    console.log(
      text(
        `  ${item.id}  ${percent}%  ${item.status}  ${item.name ?? ''}  ${item.error ?? ''}`
      )
    );
  }
  // A failed setup can survive a restart without a download card.
  for (const failure of failures)
    if (!downloads.some((d) => d.id === failure.id))
      console.log(text(`  ${failure.id}  ${failure.name}  ${failure.error}`));

  if (message) console.log(`\n${text(message)}`);
  const prompt = prompts[0];
  if (prompt) {
    console.log(`\n${text(prompt.title)}`);
    if (prompt._tag === 'Confirm') {
      console.log(text(`${prompt.message} ${prompt.detail ?? ''}`));
      console.log(
        text(
          `yes (${prompt.confirmLabel}) / no (${prompt.cancelLabel}) / dismiss`
        )
      );
    } else {
      console.log(text(prompt.description));
      const fields = Object.keys(prompt.config ?? {});
      console.log(
        text(`Fields: ${fields.join(', ')} · answer <json> / dismiss`)
      );
    }
  }
  console.log(`\n${help}`);
  if (interactive) terminal.prompt(true);
}

const report = (error: ProtocolError): void => {
  message = `${error.tag} · ${error.message}`;
  render();
};

const optional = (error: ProtocolError): void => {
  if (error.tag !== 'MethodNotFound') report(error);
};

const stopStatus = ogi.connection.subscribe((next) => {
  status = next;
  if (status !== 'connected') {
    searchVersion++;
    message = '';
    games = undefined;
    downloads = [];
    failures = [];
    choices = [];
    prompts = [];
  }
  render();
});
const stopLibrary = ogi.library.subscribe((entries) => {
  games = entries;
  render();
}, report);
const stopDownloads = ogi.downloads.subscribe((entries) => {
  downloads = entries;
  render();
}, optional);
const stopFailures = ogi.downloads.failedSetups(({ value }) => {
  failures = value;
  render();
}, optional);
const stopPrompts = ogi.prompts.watch((event) => {
  if (event._tag === 'Snapshot') prompts = event.value;
  else if (event.value._tag === 'Opened')
    prompts = [...prompts, event.value.prompt];
  else {
    const { id } = event.value;
    prompts = prompts.filter((prompt) => prompt.id !== id);
  }
  render();
}, optional);

async function search(appID: number, storefront = 'steam'): Promise<void> {
  const version = ++searchVersion;
  choices = [];
  message = `Searching ${storefront} for ${appID}…`;
  render();
  const addons = (await ogi.addons.list()).filter(
    ({ storefronts, events }) =>
      events.includes('search') &&
      (storefronts.includes('*') || storefronts.includes(storefront))
  );
  const replies = await Promise.allSettled(
    addons.map(({ id }) =>
      ogi.addons.search({ addonId: id, appID, storefront })
    )
  );
  if (version !== searchVersion) return;
  const errors: string[] = [];
  for (const [index, reply] of replies.entries()) {
    const addonSource = addons[index]!.id;
    if (reply.status === 'rejected') {
      errors.push(`${addonSource}: ${reply.reason}`);
      continue;
    }
    for (const result of reply.value) {
      // Search results are opaque on the wire. Preserve addon-specific fields.
      if (
        !result ||
        typeof result !== 'object' ||
        !('name' in result) ||
        typeof result.name !== 'string' ||
        !('downloadType' in result) ||
        typeof result.downloadType !== 'string' ||
        result.downloadType === 'task'
      )
        continue;
      choices.push({
        appID,
        addonSource,
        result: {
          ...result,
          name: result.name,
          downloadType: result.downloadType,
          storefront,
        },
      });
    }
  }
  message =
    errors.join(' · ') ||
    (choices.length ? '' : 'No install options for this game.');
}

async function reply(command: string, raw: string): Promise<void> {
  const prompt = prompts[0];
  if (!prompt) throw new Error('No pending prompt.');
  let answer: PromptAnswer;
  if (command === 'dismiss') answer = { _tag: 'Dismiss' };
  else if (prompt._tag === 'Confirm' && (command === 'yes' || command === 'no'))
    answer = { _tag: 'Confirm', confirmed: command === 'yes' };
  else if (prompt._tag === 'Input' && command === 'answer')
    answer = { _tag: 'Input', values: JSON.parse(raw) };
  else throw new Error('Use the answer format shown above.');
  const { accepted } = await ogi.prompts.reply({ id: prompt.id, answer });
  if (!accepted) message = 'Prompt already closed.';
}

// A search or launch can be blocked on a prompt. Keep processing input while it waits.
terminal.on('line', async (line: string) => {
  const [command = '', arg, storefront] = line.trim().split(/\s+/);
  const rest = line.trim().slice(command.length).trim();
  if (command === 'quit') return terminal.close();
  message = '';
  try {
    if (command === 'find') query = rest;
    else if (status !== 'connected') message = 'Waiting for a connection.';
    else if (command === 'addons') {
      const addons = await ogi.addons.list();
      message =
        addons
          .map((a) => `${a.name} (${a.id}) [${a.storefronts.join(', ')}]`)
          .join(' · ') || 'No connected addons.';
    } else if (command === 'search' && arg && /^\d+$/.test(arg)) {
      await search(Number(arg), storefront);
    } else if (command === 'install' && /^\d+$/.test(rest)) {
      const choice = choices[Number(rest) - 1];
      if (!choice) throw new Error('Choose a numbered search result.');
      const { id } = await ogi.downloads.enqueue(choice);
      message = `Queued ${id}`;
    } else if (command === 'launch' && /^\d+$/.test(rest)) {
      const appID = Number(rest);
      const game = games?.find((entry) => entry.appID === appID);
      if (!game)
        throw new Error('Choose an app ID from the connected library.');
      message = `Launching ${game.name}…`;
      render();
      await ogi.library.launch({ appID });
      message = `Launched ${game.name}`;
    } else if (
      arg &&
      (command === 'pause' || command === 'resume' || command === 'cancel')
    )
      await ogi.downloads[command]({ id: arg });
    else if (arg && command === 'retry')
      await ogi.downloads.retrySetup({ id: arg });
    else if (arg && command === 'dismiss')
      await ogi.downloads.dismissSetup({ id: arg });
    else if (['yes', 'no', 'answer', 'dismiss'].includes(command))
      await reply(command, rest);
    else if (command) message = 'Unknown command or invalid argument.';
  } catch (error) {
    message = String(error);
  }
  render();
});

terminal.on('SIGINT', () => terminal.close());
process.once('SIGTERM', () => terminal.close());
terminal.once('close', async () => {
  status = 'closed';
  stopStatus();
  stopLibrary();
  stopDownloads();
  stopFailures();
  stopPrompts();
  await ogi.close();
});
