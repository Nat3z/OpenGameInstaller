import { createInterface } from 'node:readline';
import type {
  ConnectionStatus,
  Download,
  LibraryEntry,
  ProtocolError,
} from '@ogi-sdk/client-kit';
import { connectLocal } from '@ogi-sdk/client-kit/local';

const ogi = connectLocal();
const terminal = createInterface({
  input: process.stdin,
  output: process.stdout,
});
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const help = 'find [name]    launch <appID>    quit';

let status: ConnectionStatus = 'connecting';
let games: ReadonlyArray<LibraryEntry> | undefined;
let downloads: ReadonlyArray<Download> = [];
let query = '';
let message = '';

function render(): void {
  if (status === 'closed') return;
  if (interactive) console.clear();
  console.log(`OpenGameInstaller   ${status}\n`);
  const matches = games?.filter((game) =>
    game.name.toLowerCase().includes(query.toLowerCase())
  );
  if (!matches) console.log('Waiting for the library…');
  else if (!matches.length) console.log(query ? 'No matches' : 'Library empty');
  else {
    for (const game of matches)
      console.log(`  ${game.appID}  ${text(game.name)}`);
  }
  if (downloads.length) console.log('\nDownloads');
  for (const item of downloads) {
    const percent = Math.round(item.progress * 100);
    console.log(`  ${percent}%  ${item.status}  ${text(item.name ?? item.id)}`);
  }
  if (message) console.log(`\n${text(message)}`);
  console.log(`\n${help}`);
  if (interactive) terminal.prompt(true);
}

// Game names and host errors can contain terminal control characters.
const text = (value: string): string => value.replace(/\p{Cc}/gu, ' ');
const report = (error: ProtocolError): void => {
  message = `${error.tag} · ${error.message}`;
  render();
};

const stopStatus = ogi.connection.subscribe((next) => {
  status = next;
  if (status !== 'connected') {
    message = '';
    games = undefined;
    downloads = [];
  }
  render();
});
const stopLibrary = ogi.library.subscribe((entries) => {
  games = entries;
  render();
}, report);
const stopDownloads = ogi.downloads.subscribe(
  (entries) => {
    downloads = entries;
    render();
  },
  (error) => {
    // Hosts without a download engine can still serve a library.
    if (error.tag !== 'MethodNotFound') report(error);
  }
);

terminal.on('line', async (line: string) => {
  const [command, ...args] = line.trim().split(/\s+/);
  if (command === 'quit') return terminal.close();
  message = '';
  if (command === 'find') query = args.join(' ');
  else if (command === 'launch' && /^\d+$/.test(args.join(' '))) {
    const appID = Number(args[0]);
    const game = games?.find((entry) => entry.appID === appID);
    if (!game) message = 'Choose an app ID from the connected library.';
    else {
      message = `Launching ${game.name}…`;
      render();
      try {
        await ogi.library.launch({ appID });
        message = `Launched ${game.name}`;
      } catch (error) {
        message = String(error);
      }
    }
  } else if (command) message = 'Unknown command or invalid app ID.';
  render();
});

terminal.on('SIGINT', () => terminal.close());
process.once('SIGTERM', () => terminal.close());
terminal.once('close', async () => {
  status = 'closed';
  stopStatus();
  stopLibrary();
  stopDownloads();
  await ogi.close();
});
