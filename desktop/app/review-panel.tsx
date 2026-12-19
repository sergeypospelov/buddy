'use client';

import { useEffect, useRef, useState } from 'react';
import styles from './review-panel.module.css';

type Message = { role: 'user' | 'buddy'; text: string };
type Strength = { quote: string; explanation: string };
type Issue = Strength & { correction: string; category: string };
type Criterion = { name: string; score: number | null; example: string; explanation: string };
type Review = { strengths: Strength[]; issues: Issue[]; criteria: Criterion[] };
type Practice = { issue: Issue; prompt: string; feedback?: string };

type Props = { messages: Message[]; disabled?: boolean };

const criterionNames: Record<string, string> = {
  grammar: 'Грамматика',
  tenses: 'Согласованность времён',
  vocabulary: 'Словарный запас',
  coherence: 'Связность речи',
};

const categoryName = (name: string) => criterionNames[name] || name;

async function post<T>(path: string, data: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
  if (!response.ok) throw new Error('Request failed');
  return response.json() as Promise<T>;
}

export function ReviewPanel({ messages, disabled = false }: Props) {
  const [review, setReview] = useState<Review | null>(null);
  const [practice, setPractice] = useState<Practice | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const exerciseSection = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setReview(null);
    setPractice(null);
    setAnswer('');
    setError('');
    setBusy(false);
    return () => { request.current?.abort(); request.current = null; };
  }, [messages]);

  const run = async (action: (signal: AbortSignal) => Promise<void>, failure: string) => {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };

  const getReview = () => run(async (signal) => {
    const data = await post<Review>('/v1/review', { history: messages }, signal);
    if (signal.aborted) return;
    setReview(data);
    setPractice(null);
    setAnswer('');
  }, 'Не удалось получить разбор. Попробуйте ещё раз.');

  const startPractice = (issue: Issue) => run(async (signal) => {
    const { prompt } = await post<{ prompt: string }>('/v1/practice', { issue }, signal);
    if (signal.aborted) return;
    setPractice({ issue, prompt });
    setAnswer('');
    requestAnimationFrame(() => exerciseSection.current?.scrollIntoView({ block: 'nearest' }));
  }, 'Не удалось начать упражнение. Попробуйте ещё раз.');

  const submitAnswer = () => {
    if (!practice || !answer.trim()) return;
    void run(async (signal) => {
      const data = await post<{ feedback: string }>('/v1/practice', {
        issue: practice.issue,
        prompt: practice.prompt,
        answer: answer.trim(),
      }, signal);
      if (!signal.aborted) setPractice({ ...practice, feedback: data.feedback });
    }, 'Не удалось проверить ответ. Попробуйте ещё раз.');
  };

  if (!messages.some(message => message.role === 'user')) return null;
  const blocked = disabled || busy;

  return <section className={styles.review} aria-label="Разбор разговора" data-testid="review-region">
    {!review && <button className={styles.secondary} onClick={() => void getReview()} disabled={blocked} data-testid="review-request">Разобрать разговор</button>}
    {review && <>
      <h2>Итоговый разбор</h2>
      <h3>Что хорошо получилось</h3>
      {review.strengths.length === 0 && <p>Пока недостаточно данных.</p>}
      {review.strengths.map((strength, i) => <div className={styles.note} key={i} data-testid="review-strength">
        <p className={styles.quote} lang="en">«{strength.quote}»</p>
        <p>{strength.explanation}</p>
      </div>)}
      <h3>Что можно улучшить</h3>
      {review.issues.length === 0 && <p>Ошибок не найдено.</p>}
      {review.issues.map((issue, i) => <div className={styles.issue} key={i} data-testid="review-issue">
        <p className={styles.category}>{categoryName(issue.category)}</p>
        <p><span className={styles.muted}>Было:</span> <span lang="en">{issue.quote}</span></p>
        <p><span className={styles.muted}>Лучше:</span> <strong lang="en">{issue.correction}</strong></p>
        <p>{issue.explanation}</p>
        <button className={styles.secondary} disabled={blocked} onClick={() => void startPractice(issue)} data-testid="practice-start">Начать упражнение</button>
      </div>)}
      {practice && <section ref={exerciseSection} className={styles.practice} aria-label="Упражнение" data-testid="practice-region">
        <h3>Упражнение</h3>
        <p className={styles.category}>{categoryName(practice.issue.category)}</p>
        <p lang="en" data-testid="practice-prompt">{practice.prompt}</p>
        <label className={styles.answer} htmlFor="practice-answer">Ваш ответ</label>
        <textarea id="practice-answer" lang="en" rows={3} value={answer} onChange={(event) => setAnswer(event.target.value)} disabled={blocked || !!practice.feedback} data-testid="practice-answer" />
        {practice.feedback ? <>
          <p role="status" data-testid="practice-feedback">{practice.feedback}</p>
          <button className={styles.secondary} disabled={blocked} onClick={() => { setAnswer(''); setPractice({ ...practice, feedback: undefined }); setError(''); }} data-testid="practice-retry">Повторить попытку</button>
        </> : <button disabled={blocked || !answer.trim()} onClick={submitAnswer} data-testid="practice-submit">Проверить ответ</button>}
      </section>}
      <h3>Оценка речи</h3>
      <div className={styles.criteria}>
        {review.criteria.map((criterion, i) => <article className={styles.criterion} key={i} data-testid="review-criterion">
          <h4>{categoryName(criterion.name)}</h4>
          {criterion.score === null ? <p className={styles.muted}>Недостаточно данных</p> : <>
            <p className={styles.score}>{criterion.score}/10</p>
            <p className={styles.quote} lang="en">«{criterion.example}»</p>
            <p>{criterion.explanation}</p>
          </>}
        </article>)}
      </div>
    </>}
    {busy && <p className={styles.muted} role="status">Buddy готовит ответ…</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </section>;
}
