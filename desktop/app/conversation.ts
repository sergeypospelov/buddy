export type Message = { role: 'user' | 'buddy'; text: string; author?: string; avatar?: string; audio?: Blob; words?: {word:string; start:number; end:number}[] };

export function markdown(messages: Message[]) {
  return messages.map(m => `**${m.role === 'user' ? 'Вы' : m.author || 'Buddy'}:** ${m.text}`).join('\n\n');
}

export function download(messages: Message[]) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([markdown(messages)], { type: 'text/markdown;charset=utf-8' }));
  link.download = 'conversation.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
