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

// The renderer may write text to the system clipboard, but only from the
// main frame of the Buddy window. Clipboard reads stay denied.
export function isTrustedClipboardPermission(attempt: PermissionAttempt): boolean {
  if (attempt.permission !== 'clipboard-sanitized-write' && attempt.permission !== 'clipboard-write') return false;
  if (!attempt.isMainFrame) return false;
  return originOf(attempt.origin) === BUDDY_ORIGIN;
}

export function isTrustedPermission(attempt: PermissionAttempt): boolean {
  return isTrustedAudioPermission(attempt) || isTrustedClipboardPermission(attempt);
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
