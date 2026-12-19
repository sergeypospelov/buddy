'use client';

import { useEffect, useRef, useState } from 'react';
import { ConversationReview } from './conversation-review';
import { MicrophoneMeter } from './microphone-meter';
import { highlightText, useReviewAudio } from './review-audio';
import type { RecordedTurn } from './review-audio';
import type { ExportMessage, ExportResult } from '../main/conversation-export';
import { partners } from '../main/conversation-partners';
import type { PartnerId } from '../main/conversation-partners';

type Message = Pick<ExportMessage, 'role' | 'text'>;
type Status = 'ready' | 'starting' | 'recording' | 'waiting';
type Difficulty = 'simple' | 'advanced';
type Turn = { audio: Blob; history: Message[]; difficulty: Difficulty; partner: PartnerId };
type FailedTurn = Turn & { retryable: boolean };

declare global {
  interface Window {
    buddyExport?: { saveConversation: (messages: ExportMessage[]) => Promise<ExportResult> };
  }
}

const maxHistoryMessages = 100;
const warmupQuestions = [
  'What do you like to do on weekends?',
  'What is your favorite meal?',
  'What kind of music do you like?',
  'What is a place you would like to visit?',
  'What made you smile today?',
  'How do you like to relax after a busy day?',
];

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [recordedTurns, setRecordedTurns] = useState<RecordedTurn[]>([]);
  const reviewAudio = useReviewAudio();
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const selectedDifficulty = useRef<Difficulty>('simple');
  const [partnerId, setPartnerId] = useState<PartnerId>('buddy');
  const [hasSentTurn, setHasSentTurn] = useState(false);
  const partner = partners[partnerId];
  const [status, setStatus] = useState<Status>('ready');
  const [recordingStream, setRecordingStream] = useState<MediaStream | null>(null);
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [warmupQuestion, setWarmupQuestion] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ index: number; text: string } | null>(null);
  const [exportNotice, setExportNotice] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const exportPending = useRef(false);
  const copyAttempt = useRef(0);
  const nextQuestionIndex = useRef(0);
  const conversation = useRef<HTMLElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') {
      setRecordingStream(null);
      recorder.current.stop();
    }
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    setRecordingStream(null);
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async ({ audio, history, difficulty: turnDifficulty, partner: turnPartner }: Turn) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('difficulty', turnDifficulty);
    form.append('partner', turnPartner);
    reviewAudio.stop();
    setHasSentTurn(true);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string; words?: RecordedTurn['words'] };
      reviewAudio.reset();
      setRecordedTurns((current) => [...current, { text: result.transcript, words: result.words ?? [], audio }]);
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history, difficulty: turnDifficulty, partner: turnPartner, retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startNewConversation = () => {
    if (status !== 'ready' || pendingStart.current || recorder.current || exportPending.current) return;
    reviewAudio.reset();
    setRecordedTurns([]);
    setMessages([]);
    setFailedTurn(null);
    setHasSentTurn(false);
    setWarmupQuestion(null);
    copyAttempt.current += 1;
    setCopyNotice(null);
    setExportNotice('');
    setNotice('Новый разговор начат.');
    conversation.current?.focus({ preventScroll: true });
  };

  const exportConversation = async () => {
    if (!messages.length || status !== 'ready' || pendingStart.current || recorder.current || exportPending.current) return;
    exportPending.current = true;
    setIsExporting(true);
    setExportNotice('');
    let result: ExportResult | undefined;
    try {
      result = await window.buddyExport?.saveConversation(messages.map((message) =>
        message.role === 'buddy' ? { ...message, partner: partnerId } : message));
    } catch {
      result = 'failed';
    } finally {
      exportPending.current = false;
      setIsExporting(false);
    }

    if (result === 'saved') setExportNotice('Разговор сохранён.');
    else if (result !== 'cancelled') setExportNotice('Не удалось сохранить разговор. Попробуйте ещё раз.');
  };

  const copyMessage = async (index: number, text: string) => {
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    let result: string;
    try {
      await navigator.clipboard.writeText(text);
      result = 'Реплика скопирована';
    } catch {
      result = 'Не удалось скопировать реплику. Попробуйте ещё раз.';
    }
    if (attempt === copyAttempt.current) setCopyNotice({ index, text: result });
  };

  const startRecording = async (fromSpace = false) => {
    if (exportPending.current || pendingStart.current || recorder.current) return;
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    reviewAudio.stop();
    const token = ++sessionToken.current;
    pendingStart.current = { token, fromSpace };
    setStatus('starting');
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      reviewAudio.stop();
      const mediaRecorder = new MediaRecorder(stream);
      const releaseStream = () => mediaRecorder.stream.getTracks().forEach((track) => track.stop());
      const chunks: Blob[] = [];
      mediaRecorder.ondataavailable = (event) => {
        if (recorder.current === mediaRecorder && event.data.size) chunks.push(event.data);
      };
      mediaRecorder.onerror = () => {
        releaseStream();
        if (recorder.current !== mediaRecorder) return;
        recorder.current = null;
        setRecordingStream(null);
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        releaseStream();
        if (recorder.current !== mediaRecorder) return;
        recorder.current = null;
        setRecordingStream(null);
        const audio = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn({ audio, history: messages, difficulty: selectedDifficulty.current, partner: partnerId });
      };
      mediaRecorder.start();
      recorder.current = mediaRecorder;
      setRecordingStream(stream);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      if (sessionToken.current !== token) return;
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  useEffect(() => () => {
    sessionToken.current += 1;
    pendingStart.current = null;
    const activeRecorder = recorder.current;
    recorder.current = null;
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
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
        setStatus('ready');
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
      {hasSentTurn &&
        <button onClick={startNewConversation} disabled={status !== 'ready' || isExporting}>Новый разговор</button>
      }
      {messages.length > 0 &&
        <button type="button" disabled={status !== 'ready'} aria-disabled={isExporting} onClick={(event) => {
          void exportConversation();
          if (event.detail > 0) conversation.current?.focus({ preventScroll: true });
        }}>Сохранить разговор в Markdown</button>
      }
      <label className="difficulty">
        Сложность речи
        <select value={difficulty} onChange={(event) => {
          const next = event.target.value === 'advanced' ? 'advanced' : 'simple';
          selectedDifficulty.current = next;
          setDifficulty(next);
        }}>
          <option value="simple">Простой</option>
          <option value="advanced">Сложный</option>
        </select>
      </label>
    </header>
    {!hasSentTurn && <fieldset className="partner-picker" disabled={status !== 'ready'}>
      <legend>Собеседник</legend>
      <div className="partner-options">
        {(Object.keys(partners) as PartnerId[]).map((id) => {
          const option = partners[id];
          return <label className="partner-option" key={id}>
            <input type="radio" name="partner" value={id} checked={id === partnerId} onChange={() => {
              if (!pendingStart.current && !recorder.current) setPartnerId(id);
            }} />
            <img className="partner-avatar" src={option.avatar} width={44} height={44} alt="" />
            <span><strong>{option.name}</strong><small>{option.description}</small></span>
          </label>;
        })}
      </div>
    </fieldset>}
    {hasSentTurn && messages.length === 0 && <div className="current-partner">
      <img className="partner-avatar" src={partner.avatar} width={32} height={32} alt="" />
      <strong>{partner.name}</strong>
    </div>}
    <div className="export-notice" role="status">{exportNotice}</div>
    <section ref={conversation} className="conversation" tabIndex={-1} aria-live="polite">
      {messages.length === 0 ? (
        <div className="empty">
          <p>Чтобы начать, скажите что-нибудь по-английски.</p>
          {warmupQuestion && <p className="warmup-question" lang="en">{warmupQuestion}</p>}
          <button className="topic-button" onClick={() => {
            setWarmupQuestion(warmupQuestions[nextQuestionIndex.current]);
            nextQuestionIndex.current = (nextQuestionIndex.current + 1) % warmupQuestions.length;
            conversation.current?.focus({ preventScroll: true });
          }}>{warmupQuestion ? 'Другая тема' : 'Предложить тему'}</button>
        </div>
      ) : messages.map((message, index) => (
        <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
          <div className="message-heading">
            <div className="label message-author">{message.role === 'user' ? 'Вы' : <>
              <img className="partner-avatar" src={partner.avatar} width={28} height={28} alt="" />
              {partner.name}
            </>}</div>
            <button type="button" className="copy-button"
              aria-label={message.role === 'user' ? 'Копировать вашу реплику' : `Копировать ответ ${partner.name}`}
              onClick={(event) => {
                void copyMessage(index, message.text);
                if (event.detail > 0) conversation.current?.focus({ preventScroll: true });
              }}>Копировать</button>
          </div>
          <p lang="en">{message.role === 'user' && reviewAudio.playing?.turn === index / 2 + 1
            ? highlightText(message.text, reviewAudio.playing.text)
            : message.text}</p>
          <div className="copy-notice" role="status">{copyNotice?.index === index ? copyNotice.text : ''}</div>
        </article>
      ))}
      {status === 'waiting' && <p className="waiting">Ждём ответ {partner.name}…</p>}
    </section>
    {messages.length > 0 && <ConversationReview key={messages.length}
      turns={recordedTurns}
      audio={reviewAudio}
      canStart={status === 'ready' && !isExporting} />}
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'starting' || status === 'waiting' || historyFull || isExporting}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      <MicrophoneMeter stream={recordingStream} />
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn)} disabled={status !== 'ready' || isExporting}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status !== 'ready' || isExporting}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
