import type { LibraryInfo } from '@ogi-sdk/connect';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { LibraryEntry, LibraryGroup } from '@ogi-sdk/protocol';
import { Effect, Schema, Stream } from 'effect';
import { type Implementation, implement } from '../server/router';
import { Library } from './library';

const logger = createLogger(LOGGER_PREFIXES.core);
const isEntry = Schema.is(LibraryEntry);

/** A stored game the wire can't carry is dropped, not the whole list. */
const sendable = (game: LibraryInfo): boolean => {
  const { appID } = game;
  if (isEntry(game)) return true;
  logger.sync.warn(`[library] Skipping ${appID}: its entry is invalid`);
  return false;
};

/** Serves the `library` group from the core `Library` service. */
export const LibraryHandlers: Implementation<Library> = implement<
  typeof LibraryGroup,
  Library
>(LibraryGroup, {
  list: () =>
    Effect.flatMap(Library, (library) => library.list).pipe(
      Effect.map((games) => games.filter(sendable))
    ),
  get: ({ appID }) => Effect.flatMap(Library, (library) => library.get(appID)),
  running: () => Effect.flatMap(Library, (library) => library.running),
  sessions: () => Effect.flatMap(Library, (library) => library.sessions),
  watch: () =>
    Effect.flatMap(Library, (library) => library.watch).pipe(
      Effect.map(({ snapshot, updates }) => ({
        snapshot: snapshot.filter(sendable),
        updates: Stream.filter(
          updates,
          (change) => change._tag !== 'Saved' || sendable(change.entry)
        ),
      }))
    ),
  // Hosts that support launching also register LaunchHandlers.
});
