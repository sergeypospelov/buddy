export type PolicyMessage = { role: 'user' | 'buddy'; text: string };

export function isCopyAllowed(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.length <= 16_384;
}

export function buildConversationMarkdown(messages: PolicyMessage[]): string | null {
  if (messages.length === 0) return null;
  const lines = ['# Buddy conversation', ''];
  for (const message of messages) {
    if ((message.role !== 'user' && message.role !== 'buddy') || typeof message.text !== 'string') return null;
    const text = message.text.trim();
    if (!text || text.length > 16_384) return null;
    lines.push(`- **${message.role === 'user' ? 'You' : 'Buddy'}:** ${text.replace(/\n/g, ' ')}`);
  }
  lines.push('');
  return lines.join('\n');
}
