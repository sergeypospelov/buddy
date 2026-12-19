import { useEffect, useRef, useState } from 'react';

type Correction = { quote: string; correction: string; explanation: string };
type Attempt = { answer: string; feedback: string };
type Exercise = { prompt: string; draft: string; attempts: Attempt[] };

export function useReviewPractice(transcripts: string[]) {
  const [selected, setSelected] = useState<number>();
  const [exercises, setExercises] = useState<Record<number, Exercise>>({});
  const [pending, setPending] = useState<'prompt' | 'feedback'>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const send = async (item: Correction, field: 'prompt' | 'feedback', body: object, accept: (result: string) => void) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(field);
    setError('');
    const { quote, correction, explanation } = item;
    try {
      const path = field === 'prompt' ? '/v1/reviews/practice' : '/v1/reviews/practice/check';
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcripts, correction: { quote, correction, explanation }, ...body }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Practice request failed');
      const result = (await response.json())[field];
      if (typeof result !== 'string' || !result.trim()) throw new Error('Missing practice response');
      if (!controller.signal.aborted) accept(result);
    } catch {
      if (!controller.signal.aborted) setError(field === 'prompt'
        ? 'Не удалось подготовить задание.' : 'Не удалось проверить ответ. Можно отправить его ещё раз.');
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null;
        setPending(undefined);
      }
    }
  };

  const open = (index: number, item: Correction) => {
    if (selected === index && pending) return;
    request.current?.abort();
    request.current = null;
    setSelected(index);
    setPending(undefined);
    setError('');
    if (exercises[index]) return;
    void send(item, 'prompt', {}, (prompt) => {
      setExercises((current) => ({ ...current, [index]: { prompt, draft: '', attempts: [] } }));
    });
  };

  const setDraft = (index: number, draft: string) => {
    setExercises((current) => ({ ...current, [index]: { ...current[index], draft } }));
  };

  const check = (index: number, item: Correction) => {
    const exercise = exercises[index];
    const answer = exercise?.draft.trim();
    if (index !== selected || !answer) return;
    void send(item, 'feedback', { prompt: exercise.prompt, answer }, (feedback) => {
      setExercises((current) => ({
        ...current,
        [index]: { ...current[index], draft: '', attempts: [...current[index].attempts, { answer, feedback }] },
      }));
    });
  };

  return { selected, exercises, pending, error, open, setDraft, check };
}

export function ReviewPractice({ index, item, practice }: {
  index: number;
  item: Correction;
  practice: ReturnType<typeof useReviewPractice>;
}) {
  const active = practice.selected === index;
  const exercise = practice.exercises[index];
  return <div className="review-practice">
    <button type="button" aria-expanded={active} onClick={() => practice.open(index, item)}>Потренироваться</button>
    {active && <section aria-label="Упражнение по замечанию">
      {practice.pending === 'prompt' && <p role="status">Buddy готовит задание…</p>}
      {practice.error && <p role="alert">{practice.error}</p>}
      {!exercise && !practice.pending && practice.error &&
        <button type="button" onClick={() => practice.open(index, item)}>Повторить</button>}
      {exercise && <>
        <p lang="en">{exercise.prompt}</p>
        <div aria-live="polite">
          {exercise.attempts.map(({ answer, feedback }, attemptIndex) => <div className="review-exchange" key={attemptIndex}>
            <p lang="en">{answer}</p>
            <p>{feedback}</p>
          </div>)}
        </div>
        <form onSubmit={(event) => {
          event.preventDefault();
          practice.check(index, item);
        }}>
          <label htmlFor="practice-answer">Ответ на английском</label>
          <textarea id="practice-answer" lang="en" rows={2} maxLength={1000} value={exercise.draft}
            readOnly={practice.pending === 'feedback'} onChange={(event) => practice.setDraft(index, event.target.value)} />
          <button type="submit" disabled={!exercise.draft.trim() || Boolean(practice.pending)}>Проверить ответ</button>
        </form>
        {practice.pending === 'feedback' && <p role="status">Buddy проверяет ответ…</p>}
      </>}
    </section>}
  </div>;
}
