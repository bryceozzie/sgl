import type { BootResult } from './boot.js';

/**
 * HD6 (DD-13 §14): a first visit opens the Help drawer at the quick start,
 * without moving focus. A first visit is one with no stored document to
 * reopen, so boot made one (`created`): the example, or a share link's
 * document for someone opening SGL through a link for the first time. That help was
 * shown is remembered in `localStorage`, read synchronously at boot, so the
 * app can decide before its first render, and written when the drawer has
 * actually mounted (`markHelpShown`). Storage that is missing or throws
 * (a private window, blocked site data) is tolerated: the check still
 * answers, and a first visit still gets its help. DOM-free.
 */

export const HELP_SHOWN_KEY = 'sgl-help-shown';

export interface FlagStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Whether a first visit's help is due: a first visit that was not yet shown. Remembers nothing. */
export function firstVisitHelp(boot: Pick<BootResult, 'created'>, storage: () => FlagStorage | undefined): boolean {
  if (!boot.created) return false;
  try {
    if (storage()?.getItem(HELP_SHOWN_KEY) != null) return false;
  } catch {
    // Unreadable: treated as not shown.
  }
  return true;
}

/** Remembers that help was shown, once its drawer has mounted (fix round 1,
 *  item 6): a `help` chunk that failed to load does not use up the first visit. */
export function markHelpShown(storage: () => FlagStorage | undefined): void {
  try {
    storage()?.setItem(HELP_SHOWN_KEY, '1');
  } catch {
    // Not remembered: the next first visit shows it again.
  }
}
