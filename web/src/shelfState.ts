/**
 * Which shelf the reader is looking at.
 *
 * Remembered per device, not per book: opening the app comes back to the shelf
 * you were on, the way a file manager comes back to the folder. A remembered id
 * that no longer exists (the shelf was deleted, or this is the first launch
 * after updating) is replaced by the default shelf when ListShelves answers —
 * see Library's loadShelves — so a stale id can never open onto an empty page.
 *
 * The password is NOT part of this: it lives in the backend's memory and dies
 * with the process. Remembering "this shelf is unlocked" across launches would
 * make the lock a decoration.
 */
const KEY = 'epubmaker.shelf';

/** The shelf every book lands on until someone makes another one. */
export const DEFAULT_SHELF_ID = 'default';

export function currentShelfId(): string {
  try {
    return localStorage.getItem(KEY) || DEFAULT_SHELF_ID;
  } catch {
    return DEFAULT_SHELF_ID;
  }
}

export function rememberShelfId(id: string): void {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* private mode: the choice just does not survive the session */
  }
}

/**
 * Where the reader was standing on the shelf, so opening a book and closing it
 * again lands back among the same covers instead of at the top of the list.
 *
 * Module memory rather than storage, on purpose: the position belongs to this
 * visit, and a relaunch that resumed halfway down a shelf would be a shelf that
 * lost its beginning. It is keyed by shelf AND order — the same pixel offset in
 * a differently sorted list is a different place, and pasting it there would
 * drop the reader among books he was not looking at.
 */
const SCROLL_KEY_SEP = '|';

export function shelfScrollKey(
  shelfId: string,
  sort: string,
  dir: string,
  tag: string | null,
): string {
  return [shelfId, sort, dir, tag ?? ''].join(SCROLL_KEY_SEP);
}

let lastShelfScroll: { key: string; top: number } | null = null;

export function rememberShelfScroll(key: string, top: number): void {
  lastShelfScroll = { key, top: Math.max(0, Math.round(top)) };
}

/** The remembered offset for this exact list, or null if there is none. */
export function savedShelfScroll(key: string): number | null {
  return lastShelfScroll && lastShelfScroll.key === key ? lastShelfScroll.top : null;
}
