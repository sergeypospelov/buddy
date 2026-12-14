export type ExportLine = {
  author: string;
  text: string;
};

/** Builds the Markdown download for exactly the lines of the open conversation. */
export function conversationMarkdown(
  lines: ExportLine[],
  partnerName: string,
  date = new Date(),
): string {
  const title = `# Разговор с ${partnerName}`;
  const dateLine = `_${date.toLocaleDateString('ru-RU')}_`;
  const body = lines
    .map((line, index) => `### ${index + 1}. ${line.author}\n\n${line.text.trim()}`)
    .join('\n\n');
  return `${title}\n\n${dateLine}\n\n${body}\n`;
}

/** A stable, sortable file name with the local time of the export. */
export function exportFileName(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `buddy-conversation-${day}-${pad(date.getHours())}${pad(date.getMinutes())}.md`;
}
