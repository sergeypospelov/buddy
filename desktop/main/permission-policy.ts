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

export type ClipboardAttempt = {
  permission: string;
  origin: string;
  isMainFrame: boolean;
};

// The Buddy window may write plain text to the clipboard (the «Копировать»
// action). Reading the clipboard stays denied.
export function isTrustedClipboardWrite(attempt: ClipboardAttempt): boolean {
  return attempt.permission === 'clipboard-sanitized-write'
    && attempt.isMainFrame
    && originOf(attempt.origin) === BUDDY_ORIGIN;
}

// A download is accepted only when it is started by the Buddy page itself.
export function isTrustedDownload(pageUrl: string): boolean {
  return originOf(pageUrl) === BUDDY_ORIGIN;
}

/** Returns `name`, or `name (1)`, `name (2)`… before the extension, whichever is free. */
export function uniqueFileName(name: string, exists: (candidate: string) => boolean): string {
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'download';
  if (!exists(safe)) return safe;
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  for (let i = 1; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!exists(candidate)) return candidate;
  }
}
