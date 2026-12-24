// The Buddy window may only capture the microphone from this one origin, in the
// main frame, and only for audio. Everything else is denied.

const remote = process.env.BUDDY_HTTPS_ORIGIN;
if (remote && (new URL(remote).protocol !== 'https:' || new URL(remote).origin !== remote)) {
  throw Error('BUDDY_HTTPS_ORIGIN must be an HTTPS origin without a trailing slash');
}
export const BUDDY_ORIGIN = remote || 'http://127.0.0.1:8080';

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
