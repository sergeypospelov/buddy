import type { Message } from './conversation';

export const criteria = {grammar:'Грамматика', tenses:'Согласованность времён', vocabulary:'Словарный запас', coherence:'Связность речи'};
type Category = keyof typeof criteria;
type Quote = {turn:number; quote:string; why:string};
export type Issue = Quote & {category:Category; fix:string; word:string; index:number; exercise:string};
export type Review = {good:Quote; errors:Issue[]; scores:Record<Category, (Quote & {score:number}) | null>};

export function checked(review:Review, lines:string[]) {
  const text = (s:string) => typeof s === 'string' && s.trim().length > 0;
  const valid = (q:Quote) => q && Number.isInteger(q.turn) && text(q.quote) && lines[q.turn]?.includes(q.quote) && text(q.why);
  if (!valid(review.good) || !Array.isArray(review.errors) || !review.errors.every(e =>
    valid(e) && Object.hasOwn(criteria,e.category) && text(e.fix) && text(e.exercise) && text(e.word))) throw Error();
  for (const key of Object.keys(criteria) as Category[]) {
    const score = review.scores[key];
    if (!score || !valid(score) || !Number.isInteger(score.score) || score.score < 1 || score.score > 5) review.scores[key] = null;
  }
  return review;
}

export function bounds(message:Message, issue:Issue): [number,number] | undefined {
  const tokens = (s:string) => s.toLowerCase().match(/[a-z0-9]+(?:['’][a-z0-9]+)*/g) || [];
  const words = message.words;
  const source = tokens(message.text);
  const w = words?.[issue.index];
  if (!w || !words || !Number.isInteger(issue.index) || words.length !== source.length ||
      words.some((item,i) => tokens(item.word).join(' ') !== source[i]) ||
      tokens(issue.word).join(' ') !== source[issue.index] || !(w.end > w.start && w.start >= 0)) return;
  return [w.start, w.end];
}
type Entry = {messages:{role:string; text:string}[]; review?:Review};
export function statistics(chats:Entry[]) {
  const reviewed = chats.filter(c => c.review);
  const words = reviewed.flatMap(c => c.messages).reduce((total,m) =>
    total+(m.role === 'user' ? m.text.match(/[a-z0-9]+(?:['’][a-z0-9]+)*/gi)?.length || 0 : 0),0);
  return Object.entries(criteria).map(([key,title]) => {
    const examples = reviewed.flatMap(c => c.review!.errors.filter(e => e.category === key)
      .map(e => c.messages.filter(m => m.role === 'user')[e.turn].text));
    return {title,examples,frequency:words ? 100*examples.length/words : 0};
  });
}
