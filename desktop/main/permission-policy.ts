// The Buddy window may only capture the microphone from this one origin, in the
// main frame, and only for audio. Everything else is denied.

export const DEFAULT_BUDDY_ORIGIN = 'http://127.0.0.1:8080';

export function resolveBuddyOrigin(raw: string | undefined): string | null {
  if (raw === undefined) return DEFAULT_BUDDY_ORIGIN;
  if (raw.length === 0 || raw !== raw.trim()) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

export const BUDDY_ORIGIN = resolveBuddyOrigin(process.env.BUDDY_BACKEND_ORIGIN) ?? DEFAULT_BUDDY_ORIGIN;

export type PermissionAttempt = {
  /** Electron permission name, e.g. `media`. */
  permission: string;
  /** Requesting URL or origin, as reported by Electron. */
  origin: string;
  isMainFrame: boolean;
  /** Requested media types; `['audio']` for a plain audio-only request. */
  mediaTypes: readonly string[];
};

export function isTrustedAudioPermission(attempt: PermissionAttempt, trustedOrigin = BUDDY_ORIGIN): boolean {
  if (attempt.permission !== 'media') return false;
  if (!attempt.isMainFrame) return false;
  if (originOf(attempt.origin) !== trustedOrigin) return false;
  return attempt.mediaTypes.length > 0 && attempt.mediaTypes.every((type) => type === 'audio');
}

export function isTrustedNavigation(url: string, trustedOrigin = BUDDY_ORIGIN): boolean {
  return originOf(url) === trustedOrigin;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]') return true;
  const octets = host.split('.').map(Number);
  return octets.length === 4 && octets[0] === 127 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
