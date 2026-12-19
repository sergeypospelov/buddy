import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { clipInterval, highlightText, wordsInRange } from './review-audio';
import type { RecordedTurn, ReviewAudioReference, useReviewAudio } from './review-audio';
import { ReviewPractice, useReviewPractice } from './review-practice';

type Strength = { quote: string; explanation: string };
type Correction = Strength & { correction: string; audio?: ReviewAudioReference[] };
type Assessment = Strength & { score: number };
const criteriaLabels = [
  ['grammar', 'Грамматика'],
  ['tenseConsistency', 'Согласованность времён'],
  ['vocabulary', 'Словарный запас'],
  ['coherence', 'Связность речи'],
] as const;
type Review = {
  insufficient: boolean;
  strength: Strength | null;
  corrections: Correction[];
  criteria?: Partial<Record<typeof criteriaLabels[number][0], Assessment | null>>;
};
type Exchange = { question: string; answer: string };

export function ConversationReview({ turns, audio, canStart }: {
  turns: RecordedTurn[];
  audio: ReturnType<typeof useReviewAudio>;
  canStart: boolean;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<'review' | 'question' | null>(null);
  const [error, setError] = useState('');
  const [question, setQuestion] = useState('');
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const request = useRef<AbortController | null>(null);
  const reviewRegion = useRef<HTMLElement>(null);
  const transcripts = turns.map((turn) => turn.text);
  const practice = useReviewPractice(transcripts);

  useEffect(() => () => request.current?.abort(), []);

  const send = async <T,>(
    mode: 'review' | 'question',
    path: string,
    body: object,
    onSuccess: (result: T) => void,
    failure: string,
  ) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(mode);
    setError('');
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Review request failed');
      const result = await response.json() as T;
      if (!controller.signal.aborted) onSuccess(result);
    } catch {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(null);
      }
    }
  };

  const startReview = () => {
    if (!canStart) return;
    reviewRegion.current?.focus({ preventScroll: true });
    void send<Review>('review', '/v1/reviews', { transcripts }, setReview,
      'Не удалось подготовить разбор. Попробуйте ещё раз.');
  };

  const ask = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = question.trim();
    if (!review || !text) return;
    void send<{ answer: string }>('question', '/v1/reviews/follow-up',
      { transcripts, review, previous: exchanges.slice(-5), question: text },
      ({ answer }) => {
        setExchanges((current) => [...current, { question: text, answer }]);
        setQuestion('');
      },
      'Не удалось получить пояснение. Попробуйте ещё раз.');
  };

  return <section className="conversation-review" ref={reviewRegion} tabIndex={-1} aria-label="Разбор разговора">
    {!review && <button type="button" disabled={!canStart || pending !== null} onClick={startReview}>Разобрать разговор</button>}
    {pending === 'review' && <p role="status">Buddy готовит разбор…</p>}
    {review && <>
      <h2>Разбор разговора</h2>
      {review.insufficient ? <p>Пока недостаточно текста для разбора.</p> : <>
        {review.strength && <>
          <h3>Что получилось</h3>
          <blockquote lang="en">{review.strength.quote}</blockquote>
          <p>{review.strength.explanation}</p>
        </>}
        {review.corrections.length === 0 ? <p>Buddy не нашёл ошибок.</p> : <>
          <h3>Что можно исправить</h3>
          <ul>
            {review.corrections.map((item, index) => {
              const playing = audio.playing;
              let quoteRange;
              if (playing?.text && playing.id === `${index}:${playing.turn}`) {
                const transcript = turns[playing.turn - 1].text;
                const offset = transcript.indexOf(item.quote);
                const start = Array.from(transcript.slice(0, offset)).length;
                quoteRange = { start: playing.text.start - start, end: playing.text.end - start };
              }
              return <li key={index}>
                <blockquote lang="en">{highlightText(item.quote, quoteRange)}</blockquote>
                <p lang="en">{item.correction}</p>
                <p>{item.explanation}</p>
                <ReviewAudioControls item={item} index={index} turns={turns} audio={audio} canStart={canStart} />
                <ReviewPractice item={item} index={index} practice={practice} />
              </li>;
            })}
          </ul>
        </>}
      </>}
      <section className="review-criteria" aria-labelledby="review-criteria-title">
        <h3 id="review-criteria-title">Оценка речи</h3>
        <dl>
          {criteriaLabels.map(([key, label]) => {
            const assessment = review.criteria?.[key];
            return <div key={key}>
              <dt>{label}</dt>
              <dd>{assessment ? <>
                <strong>{assessment.score} из 5</strong>
                <blockquote lang="en">{assessment.quote}</blockquote>
                <p>{assessment.explanation}</p>
              </> : 'Недостаточно данных'}</dd>
            </div>;
          })}
        </dl>
      </section>
      <div aria-live="polite">
        {exchanges.map((exchange, index) => <div className="review-exchange" key={index}>
          <p><strong>Вы:</strong> {exchange.question}</p>
          <p><strong>Buddy:</strong> {exchange.answer}</p>
        </div>)}
      </div>
      <form onSubmit={ask}>
        <label htmlFor="review-question">Задать вопрос по разбору</label>
        <textarea id="review-question" rows={2} maxLength={1000} value={question} readOnly={pending === 'question'}
          onChange={(event) => setQuestion(event.target.value)} />
        <button type="submit" disabled={!question.trim() || pending !== null}>Отправить вопрос</button>
      </form>
      {pending === 'question' && <p role="status">Buddy готовит пояснение…</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function ReviewAudioControls({ item, index, turns, audio, canStart }: {
  item: Correction;
  index: number;
  turns: RecordedTurn[];
  audio: ReturnType<typeof useReviewAudio>;
  canStart: boolean;
}) {
  const clips = (item.audio ?? []).flatMap((reference) => {
    const turn = turns[reference.turn - 1];
    if (!turn) return [];
    const id = `${index}:${reference.turn}`;
    const words = wordsInRange(turn, reference.text);
    const interval = audio.unavailable.has(id) ? undefined : clipInterval(words, reference.text);
    return [{ clip: { ...reference, id, interval }, turn, uncertain: words.some((word) => word.uncertain) }];
  });
  if (!clips.length) return null;

  return <div className="review-audio">
    {clips.some(({ uncertain }) => uncertain) && <p>Этот участок мог быть распознан неточно. Сверьте с записью.</p>}
    {clips.every(({ clip }) => !clip.interval) && <p>Точный фрагмент недоступен.</p>}
    {clips.map(({ clip, turn }) => <div key={clip.id}>
      <button type="button" disabled={!canStart} onClick={() => void audio.play(clip, turn.audio)}>
        {clip.interval ? 'Послушать' : clips.length > 1 ? `Послушать реплику ${clip.turn}` : 'Послушать реплику'}
      </button>
      {clip.id === audio.selected?.id && clip.interval &&
        <small>{clip.interval.startMs}–{clip.interval.endMs} мс</small>}
      {clip.id === audio.failed && <p role="status">Не удалось воспроизвести запись. Попробуйте ещё раз.</p>}
    </div>)}
  </div>;
}
