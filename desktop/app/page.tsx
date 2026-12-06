'use client';

import { useEffect, useRef, useState } from 'react';

import { conversationMarkdown, exportFileName } from './export';
import { partnerById, partners, type PartnerId } from './partners';
import { PracticePanel, type PracticeAttempt, type PracticeState } from './Practice';
import { ReviewPanel, type ReviewData, type ReviewMistake } from './Review';
import { nextTopic } from './topics';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Level = 'simple' | 'advanced';
type ReviewState = { status: 'closed' } | { status: 'loading' } | { status: 'failed' } | { status: 'open'; data: ReviewData };

const maxHistoryMessages = 100;

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [opener, setOpener] = useState<string | null>(null);
  const [partnerId, setPartnerId] = useState<PartnerId>('buddy');
  const [level, setLevel] = useState<Level>('simple');
  const [review, setReview] = useState<ReviewState>({ status: 'closed' });
  const [copied, setCopied] = useState<number | null>(null);
  const partner = partnerById(partnerId);
  const [practice, setPractice] = useState<PracticeState | null>(null);
  const practiceRef = useRef<PracticeState | null>(null);
  practiceRef.current = practice;
  // Recording is available in the conversation and inside a ready exercise.
  const reviewBusy = review.status === 'loading' || (review.status === 'open' && !(practice?.task));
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
    if (opener) form.append('opener', opener);
    form.append('level', level);
    form.append('partner', partnerId);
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

  const sendAttempt = async (audio: Blob, current: PracticeState) => {
    if (!audio.size || !current.task) {
      setStatus('ready');
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('mistake', JSON.stringify(current.mistake));
    form.append('task', current.task);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/practice/attempt', { method: 'POST', body: form });
      if (!response.ok) throw new Error(response.status === 422 ? 'empty' : 'failed');
      const attempt = await response.json() as PracticeAttempt;
      setPractice((state) => (state && state.task === current.task ? { ...state, attempt } : state));
      setNotice(attempt.success ? 'Получилось! Можно потренироваться ещё раз.' : 'Посмотрите подсказку и попробуйте ещё раз.');
    } catch (error) {
      setNotice(error instanceof Error && error.message === 'empty' ? 'Buddy не разобрал речь. Запишите ответ заново.' : 'Не удалось проверить ответ. Запишите его ещё раз.');
    } finally {
      setStatus('ready');
    }
  };

  const loadPracticeTask = async (mistake: ReviewMistake) => {
    setPractice({ mistake, task: null, failed: false, attempt: null });
    setNotice('Buddy готовит упражнение…');
    try {
      const response = await fetch('/v1/practice/task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mistake }),
      });
      if (!response.ok) throw new Error('task failed');
      const { task } = await response.json() as { task: string };
      setPractice((state) => (state?.mistake === mistake ? { ...state, task } : state));
      setNotice('Ответьте на задание голосом.');
    } catch {
      setPractice((state) => (state?.mistake === mistake ? { ...state, failed: true } : state));
      setNotice('Не удалось получить задание.');
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setOpener(null);
    setReview({ status: 'closed' });
    setPractice(null);
    setNotice('Новый разговор начат. Можно выбрать собеседника.');
  };

  const suggestTopic = () => {
    setOpener((current) => nextTopic(current));
    setNotice('Ответьте на вопрос или скажите что-нибудь на свою тему.');
  };

  const copyMessage = async (index: number, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(index);
      setNotice('Текст реплики скопирован.');
      window.setTimeout(() => setCopied((current) => (current === index ? null : current)), 1500);
    } catch {
      setNotice('Не удалось скопировать текст.');
    }
  };

  const feed = (): { role: Message['role']; text: string }[] => (opener ? [{ role: 'buddy' as const, text: opener }, ...messages] : messages);

  const exportConversation = () => {
    const now = new Date();
    const lines = feed().map((message) => ({ author: message.role === 'user' ? 'Вы' : partner.name, text: message.text }));
    const url = URL.createObjectURL(new Blob([conversationMarkdown(lines, partner.name, now)], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    const fileName = exportFileName(now);
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setNotice(`Разговор сохранён в папку «Загрузки»: ${fileName}`);
  };

  const requestReview = async () => {
    setReview({ status: 'loading' });
    setNotice('Buddy готовит разбор…');
    try {
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages, opener: opener ?? '' }),
      });
      if (!response.ok) throw new Error('review failed');
      setReview({ status: 'open', data: await response.json() as ReviewData });
      setNotice('Разбор готов.');
    } catch {
      setReview({ status: 'failed' });
      setNotice('Не удалось получить разбор. Разговор сохранён, попробуйте ещё раз.');
    }
  };

  const startRecording = async (fromSpace = false) => {
    if (reviewBusy) return;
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
        if (practiceRef.current) void sendAttempt(audio, practiceRef.current);
        else void sendTurn(audio);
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
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || reviewBusy || (event.target as HTMLElement)?.matches('button, input, textarea')) return;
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
  const started = messages.length > 0;
  const hasUserTurn = messages.some((message) => message.role === 'user');
  const idle = status === 'ready' && !reviewBusy;
  const lines = feed();

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="partner-badge" aria-label="Собеседник">
        <img src={partner.avatar} width="36" height="36" alt="" />
        <span>{partner.name}</span>
      </div>
      <div className="level" role="group" aria-label="Речь Buddy">
        <span>Речь:</span>
        {(['simple', 'advanced'] as const).map((value) => <button key={value} className={level === value ? 'chip active' : 'chip'} aria-pressed={level === value} disabled={!idle} onClick={(event) => { event.currentTarget.blur(); setLevel(value); setNotice(value === 'simple' ? 'Buddy будет говорить проще.' : 'Buddy будет говорить сложнее.'); }}>{value === 'simple' ? 'Простая' : 'Сложная'}</button>)}
      </div>
    </header>
    {(started || opener) && <nav className="actions" aria-label="Действия с разговором">
      <button className="secondary" disabled={!hasUserTurn || !idle || review.status === 'open'} onClick={(event) => { event.currentTarget.blur(); void requestReview(); }}>Разбор разговора</button>
      <button className="secondary" disabled={!started || status !== 'ready'} onClick={(event) => { event.currentTarget.blur(); exportConversation(); }}>Скачать .md</button>
      <button className={historyFull ? '' : 'secondary'} disabled={status !== 'ready' || review.status === 'loading'} onClick={(event) => { event.currentTarget.blur(); startNewConversation(); }}>Новый разговор</button>
    </nav>}
    {review.status === 'open' && practice
      ? <PracticePanel practice={practice} waiting={status === 'waiting'} onRetry={() => { setPractice({ ...practice, attempt: null }); setNotice('Ответьте на то же задание ещё раз.'); }} onReloadTask={() => void loadPracticeTask(practice.mistake)} onClose={() => { setPractice(null); setNotice('Разбор разговора.'); }} />
      : review.status === 'open'
      ? <ReviewPanel review={review.data} onPractice={(mistake) => void loadPracticeTask(mistake)} onClose={() => { setReview({ status: 'closed' }); setNotice('Можно продолжить разговор.'); }} />
      : <>{!started && <section className="start" aria-label="Начало разговора">
        <div className="partners" role="radiogroup" aria-label="Выберите собеседника">
          {partners.map((item) => <button key={item.id} role="radio" aria-checked={item.id === partnerId} className={item.id === partnerId ? 'partner selected' : 'partner'} disabled={status !== 'ready'} onClick={(event) => { event.currentTarget.blur(); setPartnerId(item.id); }}>
            <img src={item.avatar} width="40" height="40" alt="" />
            <span className="partner-name">{item.name}</span>
            <span className="partner-description">{item.description}</span>
          </button>)}
        </div>
        <button className="secondary topic" disabled={status !== 'ready'} onClick={(event) => { event.currentTarget.blur(); suggestTopic(); }}>{opener ? 'Другая тема' : 'Предложить тему'}</button>
      </section>}
      <section className="conversation" aria-live="polite">
      {!started && !opener && <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>}
      {lines.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="label">{message.role === 'user' ? 'Вы' : <><img src={partner.avatar} width="22" height="22" alt="" />{partner.name}</>}</div>
        <p lang="en">{message.text}</p>
        <button className="copy" onClick={(event) => { event.currentTarget.blur(); void copyMessage(index, message.text); }}>{copied === index ? 'Скопировано' : 'Копировать'}</button>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ {partner.name}…</p>}
      {review.status === 'loading' && <p className="waiting">Готовим разбор…</p>}
    </section></>}
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull || reviewBusy}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}{review.status === 'failed' && <button onClick={() => void requestReview()} disabled={status !== 'ready'}>Повторить разбор</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
