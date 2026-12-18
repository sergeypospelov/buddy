'use client';

import { useEffect, useRef, useState } from 'react';

type Difficulty = 'simple' | 'advanced';
type PersonaId = 'teacher' | 'barista';
type Message = { role: 'user' | 'buddy'; text: string; personaId?: PersonaId };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean; difficulty: Difficulty; persona: PersonaId };

type Persona = {
  id: PersonaId;
  name: string;
  role: string;
  description: string;
  avatar: string;
};

type ReviewCriterion = {
  id: string;
  label: string;
  score: number | null;
  status: 'scored' | 'insufficient_data';
  example: string;
  explanation: string;
};

type ReviewIssue = { quote: string; correction: string; explanation: string };

type ReviewResult = {
  strength: { quote: string; explanation: string };
  issues: ReviewIssue[];
  criteria: ReviewCriterion[];
};

type ExerciseState = {
  issue: ReviewIssue;
  prompt: string;
  answer: string;
  feedback: string;
  loading: boolean;
};

const maxHistoryMessages = 100;

const warmupTopics = [
  'What is one small thing that made you smile today?',
  'If you could visit any city this weekend, where would you go and why?',
  'What is your favorite way to spend a quiet evening?',
  'Tell me about a hobby or skill you would like to try this year.',
  'What kind of music or podcast do you enjoy listening to?',
];

const personas: Persona[] = [
  {
    id: 'teacher',
    name: 'Sam',
    role: 'Преподаватель',
    description: 'Задаёт вопросы и помогает отработать фразы.',
    avatar: '/brand/teacher.svg',
  },
  {
    id: 'barista',
    name: 'Mia',
    role: 'Бариста',
    description: 'Принимает заказ в кофейне для живой практики.',
    avatar: '/brand/barista.svg',
  },
];

function getPersona(id?: PersonaId): Persona {
  return personas.find((persona) => persona.id === id) ?? personas[0];
}

function buildMarkdownExport(messages: Message[]): string {
  const lines = ['# Разговор с Buddy', ''];
  messages.forEach((message, index) => {
    const author = message.role === 'user' ? 'Вы' : getPersona(message.personaId).name;
    lines.push(`## ${index + 1}. ${author}`, '', message.text, '');
  });
  return `${lines.join('\n').trim()}\n`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below handles restricted clipboard permissions in headless runs.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [topicIndex, setTopicIndex] = useState<number | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [persona, setPersona] = useState<PersonaId>('teacher');
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [exercise, setExercise] = useState<ExerciseState | null>(null);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const copyTimer = useRef<number | null>(null);

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (
    audio: Blob,
    history: Message[] = messages,
    turnDifficulty: Difficulty = difficulty,
    turnPersona: PersonaId = persona,
  ) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const wireHistory = history.map(({ role, text }) => ({ role, text }));
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(wireHistory));
    form.append('difficulty', turnDifficulty);
    form.append('persona', turnPersona);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [
        ...current,
        { role: 'user', text: result.transcript },
        { role: 'buddy', text: result.reply, personaId: turnPersona },
      ]);
      setFailedTurn(null);
      setReview(null);
      setExercise(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({
        audio,
        history: [...history],
        retryable,
        difficulty: turnDifficulty,
        persona: turnPersona,
      });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setReview(null);
    setExercise(null);
    setTopicIndex(null);
    setCopiedIndex(null);
    setNotice('Новый разговор начат.');
  };

  const suggestNextTopic = () => {
    setTopicIndex((current) => {
      if (current === null) return 0;
      return (current + 1) % warmupTopics.length;
    });
  };

  const handleCopyMessage = async (text: string, index: number) => {
    const ok = await copyText(text);
    if (!ok) {
      setNotice('Не удалось скопировать реплику.');
      return;
    }
    setCopiedIndex(index);
    setNotice('Реплика скопирована.');
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedIndex(null), 1600);
  };

  const handleExportMarkdown = () => {
    if (messages.length === 0) return;
    const markdown = buildMarkdownExport(messages);
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-conversation.md';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('Разговор сохранён в файл buddy-conversation.md.');
  };

  const handleRequestReview = async () => {
    if (reviewLoading || messages.length === 0) return;
    setReviewLoading(true);
    try {
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          history: messages.map(({ role, text }) => ({ role, text })),
        }),
      });
      if (!response.ok) throw new Error('review failed');
      const result = await response.json() as ReviewResult;
      setReview(result);
      setExercise(null);
      setNotice('Итоговый разбор готов.');
    } catch {
      setNotice('Не удалось получить итоговый разбор. Попробуйте позже.');
    } finally {
      setReviewLoading(false);
    }
  };

  const handleStartExercise = async (issue: ReviewIssue) => {
    setExercise({ issue, prompt: '', answer: '', feedback: '', loading: true });
    try {
      const response = await fetch('/v1/exercise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issue, answer: '' }),
      });
      if (!response.ok) throw new Error('exercise failed');
      const result = await response.json() as { prompt: string; feedback?: string };
      setExercise({ issue, prompt: result.prompt, answer: '', feedback: '', loading: false });
      setNotice('Упражнение готово.');
    } catch {
      setExercise(null);
      setNotice('Не удалось подготовить упражнение. Попробуйте ещё раз.');
    }
  };

  const handleSubmitExercise = async () => {
    if (!exercise || exercise.loading || !exercise.answer.trim()) return;
    const currentIssue = exercise.issue;
    const currentAnswer = exercise.answer.trim();
    setExercise((prev) => prev ? { ...prev, loading: true } : null);
    try {
      const response = await fetch('/v1/exercise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issue: currentIssue, answer: currentAnswer }),
      });
      if (!response.ok) throw new Error('exercise feedback failed');
      const result = await response.json() as { prompt: string; feedback?: string };
      setExercise((prev) => prev ? { ...prev, prompt: result.prompt, feedback: result.feedback ?? '', loading: false } : null);
      setNotice('Обратная связь по упражнению готова.');
    } catch {
      setExercise((prev) => prev ? { ...prev, loading: false } : null);
      setNotice('Не удалось проверить ответ. Попробуйте ещё раз.');
    }
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea, select')) return;
      event.preventDefault(); spaceHeld.current = true; void startRecording(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceHeld.current) return;
      event.preventDefault();
      spaceHeld.current = false;
      if (pendingStart.current?.fromSpace) {
        pendingStart.current = null;
        sessionToken.current += 1;
        return;
      }
      stopRecording();
    };
    const blur = () => {
      if (spaceHeld.current || pendingStart.current || recorder.current) {
        spaceHeld.current = false;
        cancelRecording('Запись отменена: окно Buddy больше не активно.');
      }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const historyFull = messages.length >= maxHistoryMessages;
  const hasMessages = messages.length > 0;
  const suggestedTopic = topicIndex !== null ? warmupTopics[topicIndex] : null;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions">
        {hasMessages && <button className="secondary" type="button" onClick={handleExportMarkdown}>Экспорт .md</button>}
        {hasMessages && <button className="secondary" type="button" onClick={() => void handleRequestReview()} disabled={reviewLoading || status !== 'ready'}>{reviewLoading ? 'Готовим разбор…' : 'Итоговый разбор'}</button>}
        {historyFull && <button type="button" onClick={startNewConversation}>Новый разговор</button>}
      </div>
    </header>

    <section className="toolbar" aria-label="Настройки собеседника и речи">
      <div className="control-group" role="group" aria-label="Собеседник">
        <span className="control-title">Собеседник</span>
        <div className="persona-list">
          {personas.map((item) => {
            const selected = item.id === persona;
            return <button
              key={item.id}
              type="button"
              className={`persona-option${selected ? ' active' : ''}`}
              aria-pressed={selected}
              onClick={() => setPersona(item.id)}
            >
              <img src={item.avatar} width="32" height="32" alt={item.name} />
              <span className="persona-copy">
                <strong>{item.name} · {item.role}</strong>
                <small>{item.description}</small>
              </span>
            </button>;
          })}
        </div>
      </div>

      <div className="control-group" role="group" aria-label="Сложность речи">
        <span className="control-title">Сложность речи</span>
        <div className="segmented">
          <button
            type="button"
            className={`segment${difficulty === 'simple' ? ' active' : ''}`}
            aria-pressed={difficulty === 'simple'}
            onClick={() => {
              setDifficulty('simple');
              setNotice('Выбрана простая речь.');
            }}
          >Простая</button>
          <button
            type="button"
            className={`segment${difficulty === 'advanced' ? ' active' : ''}`}
            aria-pressed={difficulty === 'advanced'}
            onClick={() => {
              setDifficulty('advanced');
              setNotice('Выбрана сложная речь.');
            }}
          >Сложная</button>
        </div>
      </div>
    </section>

    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        {suggestedTopic && <p className="topic-card" lang="en" data-testid="warmup-topic">{suggestedTopic}</p>}
        <button className="secondary" type="button" onClick={suggestNextTopic}>
          {suggestedTopic ? 'Другой вопрос' : 'Предложить тему'}
        </button>
      </div> : messages.map((message, index) => {
        const messagePersona = message.role === 'buddy' ? getPersona(message.personaId) : null;
        return <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
          <div className="message-head">
            <div className="label">
              {messagePersona ? <>
                <img className="message-avatar" src={messagePersona.avatar} width="24" height="24" alt={messagePersona.name} />
                <span>{messagePersona.name}</span>
              </> : 'Вы'}
            </div>
            <button
              className="copy-btn"
              type="button"
              onClick={() => void handleCopyMessage(message.text, index)}
              aria-label={`Копировать реплику ${index + 1}`}
            >
              {copiedIndex === index ? 'Скопировано' : 'Копировать'}
            </button>
          </div>
          <p lang="en">{message.text}</p>
        </article>;
      })}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>

    {review && <section className="review" aria-label="Итоговый разбор">
      <div className="review-head">
        <h2>Итоговый разбор</h2>
        <button className="secondary" type="button" onClick={() => { setReview(null); setExercise(null); }}>Закрыть</button>
      </div>

      <div className="review-block strength">
        <h3>Удачная фраза</h3>
        <blockquote lang="en">{review.strength.quote}</blockquote>
        <p>{review.strength.explanation}</p>
      </div>

      <div className="review-block">
        <h3>Замечания</h3>
        {review.issues.length === 0 ? <p className="review-empty">Ошибок не найдено.</p> : <ul className="issue-list">
          {review.issues.map((issue, idx) => <li key={`${issue.quote}-${idx}`}>
            <div><strong>Цитата:</strong> <span lang="en">{issue.quote}</span></div>
            <div><strong>Исправление:</strong> <span lang="en">{issue.correction}</span></div>
            <div><strong>Объяснение:</strong> {issue.explanation}</div>
            <button className="secondary exercise-launch" type="button" onClick={() => void handleStartExercise(issue)} disabled={exercise?.loading}>Потренировать</button>
          </li>)}
        </ul>}
      </div>

      {exercise && <div className="review-block exercise-card" role="region" aria-label="Упражнение по замечанию">
        <div className="exercise-head">
          <h3>Упражнение по замечанию</h3>
          <button className="secondary" type="button" onClick={() => setExercise(null)}>Закрыть упражнение</button>
        </div>
        <p className="exercise-target">Цель: <strong lang="en">{exercise.issue.correction}</strong></p>
        {exercise.prompt && <blockquote lang="en">{exercise.prompt}</blockquote>}
        <label className="exercise-label" htmlFor="exercise-answer">Ваш ответ на английском</label>
        <textarea
          id="exercise-answer"
          rows={2}
          lang="en"
          value={exercise.answer}
          onChange={(event) => setExercise((prev) => prev ? { ...prev, answer: event.target.value } : null)}
          placeholder="Write your sentence here..."
          disabled={exercise.loading}
        />
        <div className="exercise-actions">
          <button type="button" onClick={() => void handleSubmitExercise()} disabled={exercise.loading || !exercise.answer.trim()}>
            {exercise.loading ? 'Проверяем…' : 'Проверить ответ'}
          </button>
          {exercise.feedback && <button className="secondary" type="button" onClick={() => setExercise((prev) => prev ? { ...prev, answer: '', feedback: '' } : null)}>
            Попробовать ещё раз
          </button>}
        </div>
        {exercise.feedback && <p className="exercise-feedback" role="status">{exercise.feedback}</p>}
      </div>}

      <div className="review-block">
        <h3>Оценки по критериям</h3>
        <div className="criteria-grid">
          {review.criteria.map((criterion) => <article className="criterion-card" key={criterion.id}>
            <div className="criterion-head">
              <strong>{criterion.label}</strong>
              <span className={`criterion-badge${criterion.status === 'insufficient_data' ? ' muted' : ''}`}>
                {criterion.status === 'scored' && criterion.score !== null ? `${criterion.score}/5` : 'Недостаточно данных'}
              </span>
            </div>
            {criterion.example && <blockquote lang="en">{criterion.example}</blockquote>}
            <p>{criterion.explanation}</p>
          </article>)}
        </div>
      </div>
    </section>}

    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>
        {status === 'recording' ? 'Остановить и отправить' : 'Записать'}
      </button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.difficulty, failedTurn.persona)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
