// Shared by the Electron main process, the preload bridge and the UI, so it must not import Electron.

export const exportChannel = 'buddy:export-conversation';

export type ExportMessage = { role: 'user' | 'buddy'; text: string };

export type ExportRequest = { content: string };

export type ExportResult =
  | { status: 'saved'; path: string }
  | { status: 'cancelled' }
  | { status: 'error' };

export function buildConversationMarkdown(messages: readonly ExportMessage[], exportedAt: Date): string {
  const lines = ['# Conversation with Buddy', '', `Exported: ${formatDateTime(exportedAt, ' ', ':')}`, ''];
  for (const message of messages) {
    lines.push(`**${message.role === 'user' ? 'You' : 'Buddy'}:** ${message.text}`, '');
  }
  return lines.join('\n');
}

export function exportFileName(now: Date): string {
  return `buddy-${formatDateTime(now, '-', '-')}.md`;
}

function formatDateTime(date: Date, separator: string, timeSeparator: string): string {
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const time = [pad(date.getHours()), pad(date.getMinutes())].join(timeSeparator);
  return `${day}${separator}${time}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
