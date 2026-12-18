// The Buddy window may only capture the microphone from this one origin, in the
// main frame, and only for audio. Everything else is denied.

export const BUDDY_ORIGIN = 'http://127.0.0.1:8080';

export type PermissionAttempt = {
  /** Electron permission name, e.g. `media`. */
  permission: string;
  /** Requesting URL or origin, as reported by Electron. */
  origin: string;
  isMainFrame: boolean;
  /** Requested media types; `['audio']` for a plain audio-only request. */
  mediaTypes: readonly string[];
};

export function isTrustedAudioPermission(attempt: PermissionAttempt): boolean {
  if (attempt.permission !== 'media') return false;
  if (!attempt.isMainFrame) return false;
  if (originOf(attempt.origin) !== BUDDY_ORIGIN) return false;
  return attempt.mediaTypes.length > 0 && attempt.mediaTypes.every((type) => type === 'audio');
}

export type ClipboardPermissionAttempt = {
  /** Electron permission name, e.g. `clipboard-sanitized-write`. */
  permission: string;
  /** Requesting URL or origin, as reported by Electron. */
  origin: string;
  isMainFrame: boolean;
};

// The Buddy window may only write to the system clipboard from its own origin
// in the main frame. Reading the clipboard stays denied.
export function isTrustedClipboardWritePermission(attempt: ClipboardPermissionAttempt): boolean {
  if (attempt.permission !== 'clipboard-sanitized-write') return false;
  if (!attempt.isMainFrame) return false;
  return originOf(attempt.origin) === BUDDY_ORIGIN;
}

export function isTrustedNavigation(url: string): boolean {
  return originOf(url) === BUDDY_ORIGIN;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
