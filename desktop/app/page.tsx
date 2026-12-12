'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Partner = 'buddy' | 'barista' | 'teacher';
type Level = 'simple' | 'complex';
type Review = {
  good: { quote: string; reason: string };
  correction: { quote: string; correction: string; explanation: string } | null;
  criteria: Array<{ name: string; status: string; example: string; explanation: string }>;
};

declare global {
  interface Window {
    buddyDesktop?: {
      copy: (text: string) => Promise<boolean>;
      exportMarkdown: (markdown: string) => Promise<string | null>;
    };
  }
}

const maxHistoryMessages = 100;

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [partner, setPartner] = useState<Partner>('buddy');
  const [level, setLevel] = useState<Level>('simple');
  const [review, setReview] = useState<Review | null>(null);
  const [practice, setPractice] = useState<{ task: string; prompt: string } | null>(null);
  const [practiceAttempt, setPracticeAttempt] = useState('');
  const [practiceFeedback, setPracticeFeedback] = useState('');
  const [previousOpeners, setPreviousOpeners] = useState<string[]>([]);
  const [opener, setOpener] = useState('');
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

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

  const sendTurn = async (audio: Blob, history: Message[] = messages) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('partner', partner);
    form.append('level', level);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setReview(null);
    setPractice(null);
    setPracticeAttempt('');
    setPracticeFeedback('');
    setOpener('');
    setNotice('Новый разговор начат.');
  };

  const copyText = async (text: string) => {
    if (window.buddyDesktop) await window.buddyDesktop.copy(text);
    else if (navigator.clipboard) await navigator.clipboard.writeText(text);
  };

  const exportConversation = async () => {
    if (messages.length === 0) {
      setNotice('Нечего экспортировать: разговор пока пуст.');
      return;
    }
    const markdown = [
      '# Buddy conversation',
      '',
      ...messages.map((message) => `- **${message.role === 'user' ? 'You' : 'Buddy'}:** ${message.text.replace(/\n/g, ' ')}`),
      '',
    ].join('\n');
    const result = window.buddyDesktop
      ? await window.buddyDesktop.exportMarkdown(markdown)
      : null;
    if (result) setNotice(`Разговор сохранён: ${result}`);
    else setNotice('Экспорт .md недоступен в этом окружении.');
  };

  const loadOpener = async () => {
    try {
      const response = await fetch('/v1/opener', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages, previous: previousOpeners }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as { opener: string };
      setOpener(result.opener);
      setPreviousOpeners((current) => [...current, result.opener]);
    } catch {
      setNotice('Не удалось предложить тему разминки.');
    }
  };

  const loadReview = async () => {
    if (messages.length === 0) {
      setNotice('Сначала проведите хотя бы одну реплику.');
      return;
    }
    setNotice('Готовим итоговый разбор…');
    try {
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages }),
      });
      if (!response.ok) throw new Error();
      setReview(await response.json() as Review);
      setNotice('Разбор готов.');
    } catch {
      setNotice('Не удалось подготовить разбор.');
    }
  };

  const startPractice = async (task: string) => {
    try {
      const response = await fetch('/v1/practice/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages, task }),
      });
      if (!response.ok) throw new Error();
      setPractice(await response.json() as { task: string; prompt: string });
      setPracticeAttempt('');
      setPracticeFeedback('');
    } catch {
      setNotice('Не удалось начать упражнение.');
    }
  };

  const submitPractice = async () => {
    if (!practiceAttempt.trim()) return;
    try {
      const response = await fetch('/v1/practice/attempt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages, task: practice?.task, attempt: practiceAttempt }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as { feedback: string };
      setPracticeFeedback(result.feedback);
    } catch {
      setPracticeFeedback('Не удалось проверить ответ. Попробуйте ещё раз.');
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
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea')) return;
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

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions">
        <button className="quiet" onClick={() => void exportConversation()} disabled={messages.length === 0}>Экспорт .md</button>
        <button className="quiet" onClick={() => void loadReview()} disabled={messages.length === 0}>Разбор</button>
        <button className="quiet" onClick={startNewConversation}>Новый разговор</button>
      </div>
    </header>

    <aside className="practice-controls">
      <div className="partner-picker" aria-label="Выбор собеседника">
        {([
          ['buddy', 'Buddy', 'Собеседник'],
          ['barista', 'Maya', 'Бариста'],
          ['teacher', 'Alex', 'Преподаватель'],
        ] as Array<[Partner, string, string]>).map(([id, name, description]) =>
          <button key={id} className={`partner ${partner === id ? 'selected' : ''}`} onClick={() => setPartner(id)} aria-pressed={partner === id}>
            <span className="avatar" aria-hidden="true">{name.slice(0, 1)}</span>
            <span><strong>{name}</strong><small>{description}</small></span>
          </button>
        )}
      </div>
      <div className="level-picker" aria-label="Сложность речи">
        <button className={level === 'simple' ? 'selected' : ''} onClick={() => setLevel('simple')} aria-pressed={level === 'simple'}>Простая</button>
        <button className={level === 'complex' ? 'selected' : ''} onClick={() => setLevel('complex')} aria-pressed={level === 'complex'}>Сложная</button>
      </div>
    </aside>

    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        {opener ? <button className="opener" onClick={() => void loadOpener()}><span>Подумайте над вопросом</span><strong lang="en">{opener}</strong></button> : <button className="quiet" onClick={() => void loadOpener()}>Предложить тему разминки</button>}
        {opener && <button className="quiet" onClick={() => void loadOpener()}>Другой вопрос</button>}
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="message-heading">
          <div className="label">{message.role === 'user' ? 'Вы' : partner === 'barista' ? 'Maya' : partner === 'teacher' ? 'Alex' : 'Buddy'}</div>
          <button className="copy" onClick={() => void copyText(message.text)} aria-label={`Копировать реплику: ${message.text}`}>Копировать</button>
        </div>
        <p lang="en">{message.text}</p>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
      {review && <section className="review-panel">
        <h2>Итоговый разбор</h2>
        {review.good.quote && <article><h3>Удачная фраза</h3><blockquote lang="en">{review.good.quote}</blockquote><p>{review.good.reason}</p></article>}
        {review.correction && <article><h3>Можно уточнить</h3><blockquote lang="en">{review.correction.quote}</blockquote><p><strong>Вариант:</strong> <span lang="en">{review.correction.correction}</span></p><p>{review.correction.explanation}</p><button className="quiet" onClick={() => void startPractice('past tense')}>Тренировать трудность</button></article>}
        <div className="criteria">
          {review.criteria.map((criterion) => <article key={criterion.name}>
            <h3>{criterion.name === 'grammar' ? 'Грамматика' : criterion.name === 'tense' ? 'Согласованность времён' : criterion.name === 'vocabulary' ? 'Словарный запас' : 'Связность речи'}</h3>
            {criterion.status === 'insufficient' ? <p>Недостаточно данных</p> : <><blockquote lang="en">{criterion.example}</blockquote><p>{criterion.explanation}</p></>}
          </article>)}
        </div>
        <button className="quiet" onClick={() => void startPractice('past tense')}>Тренировать трудность</button>
      </section>}
      {practice && <section className="practice-panel">
        <h2>Упражнение: {practice.task}</h2>
        <p lang="en">{practice.prompt}</p>
        <label htmlFor="practice-answer">Ваш ответ</label>
        <textarea id="practice-answer" value={practiceAttempt} onChange={(event) => setPracticeAttempt(event.target.value)} />
        <button onClick={() => void submitPractice()} disabled={!practiceAttempt.trim()}>Проверить ответ</button>
        {practiceFeedback && <p className="feedback">{practiceFeedback}</p>}
      </section>}
    </section>
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>
        {status === 'recording' ? 'Остановить и отправить' : 'Записать'}
      </button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
