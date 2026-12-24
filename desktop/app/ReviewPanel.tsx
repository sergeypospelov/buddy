import { practice } from './practice';
import { useState } from 'react';
import { bounds, checked, criteria, type Review, type Issue } from './review';
import { play, silence } from './playback';
import type { Message } from './conversation';

function Exercise({issue}: {issue:Issue}) {
  const [feedback, setFeedback] = useState('');
  return <details><summary>Упражнение</summary>
    <p>{issue.exercise}</p>
    <form onSubmit={async e => {
      e.preventDefault();
      const attempt = new FormData(e.currentTarget).get('attempt');
      setFeedback('Проверяем…');
      try { setFeedback(await practice('exercise',{issue,attempt})); }
      catch { setFeedback('Попробуйте ещё раз.'); }
    }}>
      <input name="attempt" aria-label="Ваш ответ" required />
      <button>Проверить попытку</button>
    </form>
    <p>{feedback}</p>
  </details>;
}

export function ReviewPanel({messages,review,update}: {
  messages:Message[]; review?:Review; update:(r:Review)=>void;
}) {
  const [status,setStatus] = useState('');
  const turns = messages.filter(m => m.role === 'user');
  if (!turns.length) return null;
  if (!review) return <div><button disabled={status === 'Анализ…'} onClick={async () => {
    setStatus('Анализ…');
    const lines = turns.map(t => t.text);
    try { update(checked(await practice('review',lines),lines)); setStatus(''); }
    catch { setStatus('Не удалось подтвердить цитаты или получить разбор. Повторите запрос.'); }
  }}>Итоговый разбор</button> {status}</div>;
  return <details open><summary>Итоговый разбор</summary>
    <p>Удачная фраза «{review.good.quote}» — {review.good.why}</p>
    {Object.entries(criteria).map(([key,title]) => {
      const s = review.scores[key as keyof typeof criteria];
      return <p key={key}>{title} · {s ? s.score + '/5 · «' + s.quote + '» — ' + s.why : 'Недостаточно данных'}</p>;
    })}
    {!review.errors.length && <p>Ошибок не найдено.</p>}
    {review.errors.map((e,i) => {
      const turn = turns[e.turn];
      const range = bounds(turn,e);
      return <article key={i}>
        <p>{criteria[e.category]} · «{e.quote}» → «{e.fix}» — {e.why}</p>
        Реплика {e.turn+1} · {e.word} · {turn.audio && <button onClick={() =>
          void play(turn.audio!,null,range).catch(() => setStatus('Не удалось открыть аудио.'))}>
          {range ? range.map(n => Math.round(n*1000)).join('–')+' мс' : 'Границы ненадёжны · вся реплика'}
        </button>}
        <button onClick={silence}>Стоп</button>
        <Exercise issue={e}/>
      </article>;
    })}
    <small>Распознавание может быть неточным. Произношение не оценивалось. {status}</small>
  </details>;
}
