import { writeFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { partners } from './conversation-partners';
import type { PartnerId } from './conversation-partners';

export type ExportMessage = { role: 'user' | 'buddy'; text: string; partner?: PartnerId };
export type ExportResult = 'saved' | 'cancelled' | 'failed';

export function isExportHistory(value: unknown): value is ExportMessage[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 100
    && value.every((message) => message && (message.role === 'user' || message.role === 'buddy')
      && typeof message.text === 'string'
      && (message.partner === undefined || (message.role === 'buddy' && typeof message.partner === 'string'
        && Object.hasOwn(partners, message.partner))));
}

export function formatConversation(messages: ExportMessage[]): string {
  return messages.map(({ role, text, partner }) => {
    let fenceLength = 3;
    for (const match of text.matchAll(/`+/g)) {
      fenceLength = Math.max(fenceLength, match[0].length + 1);
    }
    const fence = '`'.repeat(fenceLength);
    const author = role === 'user' ? 'Вы' : partners[partner ?? 'buddy'].name;
    const lineBreak = text.endsWith('\n') ? '' : '\n';
    return `## ${author}\n\n${fence}text\n${text}${lineBreak}${fence}\n`;
  }).join('\n');
}

export async function writeConversation(filePath: string, messages: ExportMessage[]): Promise<void> {
  const markdown = formatConversation(messages);
  if (extname(filePath).toLowerCase() === '.md') {
    await writeFile(filePath, markdown, 'utf8');
  } else {
    // The dialog confirmed a different path, so don't replace an existing .md file.
    await writeFile(`${filePath}.md`, markdown, { encoding: 'utf8', flag: 'wx' });
  }
}
