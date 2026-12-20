// The Buddy window may only capture the microphone from this one origin, in the
// main frame, and only for audio. Everything else is denied.

export const BUDDY_ORIGIN = 'http://127.0.0.1:8080';

// A published Buddy may be served from another HTTPS origin. The window still
// loads exactly one origin; only that origin receives microphone and clipboard
// writes. OAuth navigation is the single exception, and it is limited to
// Google's sign-in host.
let trustedOrigin = BUDDY_ORIGIN;

export function configureBuddyOrigin(url: string): void {
  try {
    trustedOrigin = new URL(url).origin;
  } catch {
    trustedOrigin = BUDDY_ORIGIN;
  }
}

export function trustedBuddyOrigin(): string {
  return trustedOrigin;
}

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
  if (originOf(attempt.origin) !== trustedOrigin) return false;
  return attempt.mediaTypes.length > 0 && attempt.mediaTypes.every((type) => type === 'audio');
}

// Copying a message needs the clipboard write permission. Reading the
// clipboard is never granted to the renderer.
export function isTrustedClipboardWrite(attempt: PermissionAttempt): boolean {
  return attempt.permission === 'clipboard-sanitized-write'
    && attempt.isMainFrame
    && originOf(attempt.origin) === trustedOrigin;
}

export function isTrustedNavigation(url: string): boolean {
  const origin = originOf(url);
  if (origin === trustedOrigin) return true;
  // Google sign-in happens in the same window so the session cookie stays in
  // this Electron session. After the callback the app origin is trusted again.
  return origin === 'https://accounts.google.com';
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
