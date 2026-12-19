'use client';

import { useEffect, useRef, useState } from 'react';
import { MicControls, useMediaControls } from './media-controls';
import { ReviewPanel } from './review-panel';

type Partner = 'buddy' | 'barista' | 'teacher';
type Level = 'simple' | 'advanced';
type Message = { role: 'user' | 'buddy'; text: string; partner?: Partner };
type Status = 'ready' | 'recording' | 'waiting';
type Settings = { level: Level; partner: Partner };
type FailedTurn = { audio: Blob; history: Message[]; settings: Settings; retryable: boolean };

const maxHistoryMessages = 100;
const partners = {
  buddy: { name: 'Buddy', avatar: '🐻', description: 'Дружеская беседа на любую тему' },
  barista: { name: 'Бариста Alex', avatar: '☕', description: 'Побеседуйте в кафе и сделайте заказ' },
  teacher: { name: 'Учитель Emma', avatar: '🎓', description: 'Практика английского с преподавателем' },
};
const questions = [
  'What do you like doing in your free time?',
  'What was the best part of your day?',
  'Where would you like to travel and why?',
  'What is your favourite meal?',
  'What film did you enjoy recently and why?',
  'What would your perfect weekend look like?',
];

function author(message: Message) {
  return message.role === 'user' ? 'Вы' : partners[message.partner ?? 'buddy'].name;
}

async function copyText(text: string) {
  const field = document.createElement('textarea');
  const active = document.activeElement as HTMLElement | null;
  field.value = text;
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  let copied = false;
  try { copied = document.execCommand('copy'); }
  finally { field.remove(); active?.focus(); }
  if (!copied) await navigator.clipboard.writeText(text);
}

function exportConversation(messages: Message[]) {
  const content = '# Разговор\n\n' + messages.map(message => `## ${author(message)}\n\n${message.text}`).join('\n\n') + '\n';
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'buddy-conversation.md';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [partner, setPartner] = useState<Partner>('buddy');
  const [level, setLevel] = useState<Level>('simple');
  const [topic, setTopic] = useState<number | null>(null);
  const media = useMediaControls();
  const recorder = useRef<MediaRecorder | null>(null);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

  const suggestTopic = () => setTopic(current => {
    const offset = 1 + Math.floor(Math.random() * (questions.length - 1));
    return current === null ? Math.floor(Math.random() * questions.length) : (current + offset) % questions.length;
  });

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
    media.stopMeter();
    recorder.current = null;
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages, settings: Settings = { level, partner }) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history.map(({ role, text }) => ({ role, text }))));
    form.append('level', settings.level);
    form.append('partner', settings.partner);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply, partner: settings.partner }]);
      setTopic(null);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], settings, retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startNewConversation = () => {
    media.stopPlayback();
    setMessages([]);
    setTopic(null);
    setFailedTurn(null);
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || pendingStart.current || recorder.current || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    media.stopPlayback();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    let stream: MediaStream | null = null;
    try {
      const captured = await media.openStream();
      stream = captured;
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        captured.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(captured);
      const chunks: Blob[] = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      mediaRecorder.onerror = () => {
        stream?.getTracks().forEach((track) => track.stop());
        if (recorder.current !== mediaRecorder) return;
        media.stopMeter();
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream?.getTracks().forEach((track) => track.stop());
        if (recorder.current === mediaRecorder) {
          media.stopMeter();
          recorder.current = null;
        }
        if (cancelled.current || token !== sessionToken.current) return;
        const audio = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      media.startMeter(captured);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      if (token !== sessionToken.current) return;
      pendingStart.current = null;
      recorder.current = null;
      media.stopMeter();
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
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.closest('button, input, textarea, select, [contenteditable=true]')) return;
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
  const isReady = status === 'ready';
  const selected = partners[partner];

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      {messages.length > 0 && <div className="header-actions">
        <button className="secondary" onClick={() => { exportConversation(messages); setNotice("Файл подготовлен для скачивания."); }} disabled={!isReady}>Экспорт разговора</button>
        <button className="secondary" onClick={startNewConversation} disabled={!isReady}>Новый разговор</button>
      </div>}
    </header>
    <div className="settings">
      <label>Собеседник <select aria-label="Собеседник" value={partner} onChange={event => { media.stopPlayback(); setPartner(event.target.value as Partner); }} disabled={!isReady}>
        {Object.entries(partners).map(([id, p]) => <option key={id} value={id}>{p.name}</option>)}
      </select></label>
      <label>Сложность речи <select aria-label="Сложность речи" value={level} onChange={event => setLevel(event.target.value as Level)} disabled={!isReady}>
        <option value="simple">Простая</option><option value="advanced">Сложная</option>
      </select></label>
      <div className="partner-preview"><span className="avatar" aria-hidden="true" data-testid="partner-avatar">{selected.avatar}</span><div><strong data-testid="partner-name">{selected.name}</strong><small data-testid="partner-description">{selected.description}</small></div></div>
    </div>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        {topic !== null && <p className="warmup-question" data-testid="warmup-topic" lang="en">{questions[topic]}</p>}
        <button className="secondary" onClick={suggestTopic} disabled={!isReady}>{topic === null ? 'Предложить тему' : 'Другая тема'}</button>
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="message-top"><div className="label">{message.role === 'buddy' && <span aria-hidden="true" className="message-avatar">{partners[message.partner ?? 'buddy'].avatar}</span>}{author(message)}</div>
          <div className="message-actions">
            <button type="button" className="text-button" onClick={() => void copyText(message.text).then(() => setNotice('Реплика скопирована.')).catch(() => setNotice('Не удалось скопировать реплику.'))}>Копировать</button>
            {message.role === 'buddy' && <button type="button" className="text-button" data-testid={`speak-${index}`} onClick={() => media.playbackId === index ? media.stopPlayback() : media.playMessage(index, message.text)} disabled={!isReady}>{media.playbackId === index ? 'Остановить озвучивание' : 'Озвучить'}</button>}
          </div>
        </div><p lang="en">{message.text}</p>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
      {messages.length > 0 && <ReviewPanel messages={messages} disabled={!isReady}/>}
    </section>
    <footer>
      <MicControls media={media} disabled={!isReady}/>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.settings)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small role="status">{notice}</small>}
      {media.playbackError && <small role="alert">{media.playbackError}</small>}
    </footer>
  </main>;
}
