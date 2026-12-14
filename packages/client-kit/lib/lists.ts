import type {
  Download,
  GameRemoval,
  Groups,
  LibraryEntry,
  MethodDef,
} from '@ogi-sdk/protocol';
import type { WatchEvent } from './ogi-client';

/**
 * Folds a watch into the current list: a `Snapshot` replaces it (so a
 * resubscribe after a reconnect starts clean), an update patches it.
 * Returns the same array when nothing in it changed.
 */
export type ListReducer<M extends MethodDef, A> = (
  list: ReadonlyArray<A>,
  event: WatchEvent<M>
) => ReadonlyArray<A>;

type LibraryWatch = Groups['library']['methods']['watch'];
type DownloadsWatch = Groups['downloads']['methods']['watch'];
type RemovalsWatch = Groups['library']['methods']['removals'];

const upsert = <A>(
  list: ReadonlyArray<A>,
  item: A,
  same: (a: A) => boolean
): ReadonlyArray<A> => {
  const at = list.findIndex(same);
  return at === -1 ? [...list, item] : list.with(at, item);
};

/** `library.watch` → the library. Most recently launched first. */
export const libraryReducer: ListReducer<LibraryWatch, LibraryEntry> = (
  list,
  event
) => {
  if (event._tag === 'Snapshot') return event.value;
  const change = event.value;
  switch (change._tag) {
    case 'Saved':
      return upsert(list, change.entry, (g) => g.appID === change.entry.appID);
    case 'Removed':
      return list.filter((g) => g.appID !== change.appID);
    case 'Launched': {
      const index = list.findIndex((game) => game.appID === change.appID);
      return index <= 0 ? list : [list[index]!, ...list.toSpliced(index, 1)];
    }
    case 'Exited':
      return list;
  }
};

/** `downloads.watch` → the download list. */
export const downloadsReducer: ListReducer<DownloadsWatch, Download> = (
  list,
  event
) => {
  if (event._tag === 'Snapshot') return event.value;
  const change = event.value;
  return change._tag === 'Upsert'
    ? upsert(list, change.download, (d) => d.id === change.download.id)
    : list.filter((d) => d.id !== change.id);
};

/** `library.removals` → background deletions, each replaced by its latest report. */
export const removalsReducer: ListReducer<RemovalsWatch, GameRemoval> = (
  list,
  event
) =>
  event._tag === 'Snapshot'
    ? event.value
    : upsert(list, event.value, (r) => r.id === event.value.id);

/**
 * An `onEvent` callback that hands `onList` the whole current list each
 * time it changes:
 *
 *   ogi.library.watch(latest(libraryReducer, (games) => render(games)));
 */
export const latest = <M extends MethodDef, A>(
  reduce: ListReducer<M, A>,
  onList: (list: ReadonlyArray<A>) => void
): ((event: WatchEvent<M>) => void) => {
  let list: ReadonlyArray<A> = [];
  return (event) => {
    const next = reduce(list, event);
    if (next === list && event._tag !== 'Snapshot') return;
    list = next;
    onList(list);
  };
};
