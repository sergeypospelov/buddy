export type ExportLine = { author: string; text: string };

// Escapes characters that would turn a spoken line into Markdown structure.
function escapeMarkdown(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([*_`[\]<>|])/g, '\\$1')
    .split('\n')
    .map((line) => line.replace(/^(\s*)([#>+-]|\d+\.)/, '$1\\$2'))
    .join('\n');
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function exportFileName(now: Date): string {
  return `buddy-conversation-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`;
}

/** Renders the current conversation as Markdown: one heading per line with its author. */
export function conversationMarkdown(lines: readonly ExportLine[], partnerName: string, now: Date): string {
  const date = `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const parts = [`# Разговор с ${escapeMarkdown(partnerName)}`, '', `_${date}_`, ''];
  lines.forEach((line, index) => {
    parts.push(`### ${index + 1}. ${escapeMarkdown(line.author)}`, '', escapeMarkdown(line.text), '');
  });
  return parts.join('\n');
}
