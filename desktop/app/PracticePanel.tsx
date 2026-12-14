import type { ReviewMistake } from './ReviewPanel';

export type PracticeAttempt = {
  transcript: string;
  success: boolean;
  feedback: string;
};

export type PracticeState = {
  mistake: ReviewMistake;
  task: string | null;
  taskStatus: 'loading' | 'ready' | 'failed';
  attempt: PracticeAttempt | null;
};

export function PracticePanel({
  practice,
  waiting,
  onRetry,
  onReloadTask,
  onBack,
}: {
  practice: PracticeState;
  waiting: boolean;
  onRetry: () => void;
  onReloadTask: () => void;
  onBack: () => void;
}) {
  const { mistake, task, taskStatus, attempt } = practice;
  return (
    <section className="review practice" aria-label="Тренировка">
      <h2>Тренировка</h2>
      <div className="review-item">
        <span className="muted">Трудность: </span>
        <span lang="en">
          <del>{mistake.quote}</del> → <ins>{mistake.correction}</ins>
        </span>
        <p>{mistake.explanation}</p>
      </div>

      <h3>Задание</h3>
      {taskStatus === 'ready' && task ? (
        <p className="task" lang="en">{task}</p>
      ) : taskStatus === 'failed' ? (
        <p className="muted">
          Не удалось получить задание.{' '}
          <button className="secondary" onClick={onReloadTask}>Попробовать снова</button>
        </p>
      ) : (
        <p className="muted">Buddy готовит задание…</p>
      )}

      {task && !attempt && (
        <p className="muted">
          {waiting ? 'Проверяем ответ…' : 'Зажмите пробел или нажмите «Записать» и ответьте по-английски.'}
        </p>
      )}

      {attempt && (
        <>
          <h3>Ваш ответ</h3>
          <q className="attempt" lang="en">{attempt.transcript}</q>
          <div className={attempt.success ? 'review-item verdict success' : 'review-item verdict'}>
            <strong>{attempt.success ? 'Получилось' : 'Пока не получилось'}</strong>
            <p>{attempt.feedback}</p>
          </div>
          <button onClick={onRetry}>Ещё попытка</button>
        </>
      )}

      <button className="secondary back" onClick={onBack}>Вернуться к разбору</button>
    </section>
  );
}
