import { LibraryGroup } from '@ogi-sdk/protocol';
import { Context } from 'effect';
import { delegate, type HostShape } from '../server/router';

const methods = [
  'add',
  'configure',
  'remove',
  'removals',
  'clearRemovals',
  'missing',
  'scan',
  'import',
  'dlls',
  'installRedistributables',
  'addToSteam',
  'migrateToUmu',
] as const;

/**
 * Adapter: library work that touches the platform (prefixes, Steam, files
 * on disk). Core serves the rest of the `library` group itself.
 */
export type GamesShape = HostShape<
  typeof LibraryGroup,
  (typeof methods)[number]
>;

export class Games extends Context.Tag('@ogi-sdk/core/Games')<
  Games,
  GamesShape
>() {}

export const GamesHandlers = delegate(LibraryGroup, Games, methods);
