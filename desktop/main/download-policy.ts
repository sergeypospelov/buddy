import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

/**
 * Chooses a download path inside `directory` without overwriting an existing
 * file. The first choice keeps the name supplied by the page; clashes get a
 * numeric suffix before the extension.
 */
export function uniqueDownloadPath(
  directory: string,
  filename: string,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const safeName = basename(filename) || 'buddy-conversation.md';
  const extension = extname(safeName);
  const stem = basename(safeName, extension) || 'buddy-conversation';
  let candidate = join(directory, safeName);
  for (let index = 2; fileExists(candidate); index += 1) {
    candidate = join(directory, `${stem}-${index}${extension || '.md'}`);
  }
  return candidate;
}
