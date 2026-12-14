'use client';

import { useEffect, useRef, useState } from 'react';

import { nextMeterLevel, rmsToLevel } from './audio-meter';
import { conversationMarkdown, exportFileName } from './export';
import { partnerById, partners, type PartnerId } from './partners';
import { PracticePanel, type PracticeAttempt, type PracticeState } from './PracticePanel';
import { ReviewPanel, type ReviewData, type ReviewMistake } from './ReviewPanel';

type Message = {
  id: string;
  role: 'user' | 'buddy';
  text: string;
  partnerId?: PartnerId;
};
type Status = 'ready' | 'recording' | 'waiting';
type Level = 'simple' | 'complex';
type ConversationOptions = { partnerId: PartnerId; level: Level; opener: string };
type FailedTurn = { audio: Blob; history: Message[]; options: ConversationOptions; retryable: boolean; userMessageId?: string };
type MicDevice = { deviceId: string; label: string };
type TurnError = Error & { transcript?: string };

const maxHistoryMessages = 100;
let messageCounter = 0;

function nextMessageId(): string {
  messageCounter += 1;
  return `message-${messageCounter}`;
}

async function writeClipboard(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall through to the legacy path below.
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  if (!copied) throw new Error('clipboard unavailable');
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);

  const [partnerId, setPartnerId] = useState<PartnerId>('buddy');
  const [level, setLevel] = useState<Level>('simple');
  const [opener, setOpener] = useState<string | null>(null);
  const [openerBusy, setOpenerBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [micDevices, setMicDevices] = useState<MicDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [micOpen, setMicOpen] = useState(false);
  const [micLoading, setMicLoading] = useState(false);
  const [micError, setMicError] = useState('');

  const [meterLevel, setMeterLevel] = useState(0);
  const [meterActive, setMeterActive] = useState(false);
  const [draft, setDraft] = useState('');

  const [reviewOpen, setReviewOpen] = useState(false);
  const [review, setReview] = useState<ReviewData | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [practice, setPractice] = useState<PracticeState | null>(null);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const suggestedSoFar = useRef<string[]>([]);
  const copiedTimer = useRef<number | null>(null);
  const meterFrame = useRef<number | null>(null);
  const meterContext = useRef<AudioContext | null>(null);
  const meterLevelRef = useRef(0);
  const draftRef = useRef('');
  const draftTimer = useRef<number | null>(null);
  const draftController = useRef<AbortController | null>(null);
  const draftSequence = useRef(0);

  const currentPartner = partnerById(partnerId);
  const currentMicLabel = selectedDeviceId
    ? micDevices.find((device) => device.deviceId === selectedDeviceId)?.label ?? 'Выбранный микрофон'
    : 'Системный по умолчанию';
  const userMessageCount = messages.filter((message) => message.role === 'user').length;
  const displayMessages: Message[] = opener
    ? [{ id: 'opener', role: 'buddy', text: opener, partnerId }, ...messages]
    : messages;

  const stopMeter = () => {
    if (meterFrame.current !== null) {
      cancelAnimationFrame(meterFrame.current);
      meterFrame.current = null;
    }
    const context = meterContext.current;
    meterContext.current = null;
    meterLevelRef.current = 0;
    setMeterLevel(0);
    setMeterActive(false);
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    const AudioContextClass = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;

    const context = new AudioContextClass();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.2;
    context.createMediaStreamSource(stream).connect(analyser);
    meterContext.current = context;
    setMeterActive(true);
    void context.resume().catch(() => undefined);

    const samples = new Uint8Array(analyser.fftSize);
    let lastFrame = 0;
    const tick = (time: number) => {
      if (time - lastFrame >= 50) {
        lastFrame = time;
        const track = stream.getAudioTracks()[0];
        const inactive = !track
          || track.muted
          || track.enabled === false
          || track.readyState !== 'live';
        let measured = 0;
        if (!inactive) {
          analyser.getByteTimeDomainData(samples);
          measured = rmsToLevel(samples);
        }
        const next = nextMeterLevel(meterLevelRef.current, measured, inactive);
        meterLevelRef.current = next;
        setMeterLevel(next);
      }
      meterFrame.current = requestAnimationFrame(tick);
    };
    meterFrame.current = requestAnimationFrame(tick);
  };

  const setDraftText = (text: string) => {
    draftRef.current = text;
    setDraft(text);
  };

  const stopDraftLoop = () => {
    draftSequence.current += 1;
    if (draftTimer.current !== null) {
      window.clearInterval(draftTimer.current);
      draftTimer.current = null;
    }
    draftController.current?.abort();
    draftController.current = null;
  };

  const startDraftLoop = (token: number) => {
    stopDraftLoop();
    const tick = async () => {
      if (token !== sessionToken.current || cancelled.current || recorder.current?.state !== 'recording') return;
      const audio = new Blob(chunks.current, { type: recorder.current.mimeType || 'audio/webm' });
      if (!audio.size) return;
      draftController.current?.abort();
      const controller = new AbortController();
      draftController.current = controller;
      const sequence = ++draftSequence.current;
      const form = new FormData();
      form.append('audio', audio, 'draft.webm');
      try {
        const response = await fetch('/v1/drafts', { method: 'POST', body: form, signal: controller.signal });
        if (!response.ok) return;
        const result = await response.json() as { transcript?: string };
        if (sequence !== draftSequence.current || token !== sessionToken.current || cancelled.current || recorder.current?.state !== 'recording') return;
        if (typeof result.transcript === 'string' && result.transcript.trim()) {
          setDraftText(result.transcript.trim());
        }
      } catch {
        // A partial WebM may not decode yet. The next cumulative blob will.
      }
    };
    window.setTimeout(() => { void tick(); }, 450);
    draftTimer.current = window.setInterval(() => { void tick(); }, 900);
  };

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    stopDraftLoop();
    setDraftText('');
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    stopMeter();
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (audio: Blob, history: Message[], options: ConversationOptions, userMessageId?: string) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('partner', options.partnerId);
    form.append('level', options.level);
    if (options.opener && history.length === 0) form.append('opener', options.opener);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        let transcript = '';
        try {
          const payload = await response.json() as { transcript?: string };
          if (typeof payload.transcript === 'string') transcript = payload.transcript.trim();
        } catch {
          // Older error responses have no body with a transcript.
        }
        if (userMessageId && transcript) {
          setMessages((current) => current.map((message) => (
            message.id === userMessageId ? { ...message, text: transcript } : message
          )));
        }
        const error = new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording') as TurnError;
        error.transcript = transcript;
        throw error;
      }
      const result = await response.json() as { transcript: string; reply: string };
      const buddyMessage: Message = {
        id: nextMessageId(),
        role: 'buddy',
        text: result.reply,
        partnerId: options.partnerId,
      };
      setMessages((current) => {
        if (userMessageId && current.some((message) => message.id === userMessageId)) {
          return [
            ...current.map((message) => message.id === userMessageId ? { ...message, text: result.transcript } : message),
            buddyMessage,
          ];
        }
        return [
          ...current,
          { id: nextMessageId(), role: 'user', text: result.transcript },
          buddyMessage,
        ];
      });
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], options, retryable, userMessageId });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const sendPracticeAttempt = async (audio: Blob, session: PracticeState) => {
    if (!audio.size || !session.task) {
      setStatus('ready');
      setNotice('Не удалось записать ответ. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('mistake', JSON.stringify(session.mistake));
    form.append('task', session.task);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/practice/attempt', { method: 'POST', body: form });
      if (!response.ok) throw new Error('practice attempt failed');
      const result = await response.json() as PracticeAttempt;
      setPractice((current) => current ? { ...current, attempt: result } : current);
      setStatus('ready');
      setNotice(result.success ? 'Получилось! Можно повторить ещё раз.' : 'Пока не получилось. Попробуйте ещё раз.');
    } catch {
      setStatus('ready');
      setNotice('Не удалось проверить ответ. Попробуйте ещё раз.');
    }
  };

  const startNewConversation = () => {
    sessionToken.current += 1;
    stopDraftLoop();
    setDraftText('');
    setMessages([]);
    setFailedTurn(null);
    setOpener(null);
    setReviewOpen(false);
    setReview(null);
    setReviewError('');
    setPractice(null);
    suggestedSoFar.current = [];
    setNotice('Новый разговор начат.');
  };

  const discardFailedTurn = () => {
    if (failedTurn?.userMessageId) {
      setMessages((current) => current.filter((message) => message.id !== failedTurn.userMessageId));
    }
    setFailedTurn(null);
    setNotice('Можно записать новую реплику.');
  };

  const requestOpener = async () => {
    if (openerBusy || status === 'recording' || messages.length > 0) return;
    setOpenerBusy(true);
    try {
      const exclude = Array.from(new Set([...suggestedSoFar.current, ...(opener ? [opener] : [])]));
      const response = await fetch('/v1/opener', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exclude }),
      });
      if (!response.ok) throw new Error('opener request failed');
      const result = await response.json() as { opener: string };
      if (!result.opener) throw new Error('empty opener');
      suggestedSoFar.current = [...exclude, result.opener];
      setOpener(result.opener);
      setNotice('Тема для разминки предложена. Ответьте на неё или говорите на свою тему.');
    } catch {
      setNotice('Не удалось предложить тему. Начните разговор со своей темы.');
    } finally {
      setOpenerBusy(false);
    }
  };

  const openMicrophone = async (deviceId: string): Promise<MediaStream> => {
    const audio: boolean | MediaTrackConstraints = deviceId
      ? { deviceId: { exact: deviceId } }
      : true;
    try {
      return await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (error) {
      if (!deviceId) throw error;
      setSelectedDeviceId('');
      setNotice('Выбранный микрофон недоступен. Использую системный микрофон по умолчанию.');
      return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
  };

  const refreshDevices = async (requestPermission: boolean) => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.enumerateDevices) return;
    setMicLoading(true);
    try {
      if (requestPermission && mediaDevices.getUserMedia) {
        const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
        stream.getTracks().forEach((track) => track.stop());
      }
      const devices = await mediaDevices.enumerateDevices();
      const inputs = devices
        .filter((device) => device.kind === 'audioinput')
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Микрофон ${index + 1}`,
        }));
      setMicDevices(inputs);
      setMicError('');
    } catch {
      setMicError('Не удалось получить список микрофонов. Разрешите доступ к микрофону.');
    } finally {
      setMicLoading(false);
    }
  };

  const toggleMicPanel = async () => {
    if (micOpen) {
      setMicOpen(false);
      return;
    }
    setMicOpen(true);
    await refreshDevices(micDevices.length === 0);
    if (micDevices.length === 0) await refreshDevices(true);
  };

  const startRecording = async (fromSpace = false) => {
    if (failedTurn) {
      setNotice('Сначала повторите отправку или нажмите «Записать заново».');
      return;
    }
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    const partnerForTurn = partnerId;
    const levelForTurn = level;
    const openerForTurn = messages.length === 0 ? opener ?? '' : '';
    const historyForTurn = messages;
    const practiceForRecording = practice?.taskStatus === 'ready' && practice.task ? practice : null;
    const recordDrafts = !practiceForRecording;
    let stream: MediaStream | null = null;
    try {
      stream = await openMicrophone(selectedDeviceId);
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        cancelled.current = true;
        stopDraftLoop();
        setDraftText('');
        stream?.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        stopMeter();
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream?.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        stopDraftLoop();
        stopMeter();
        if (cancelled.current) {
          setDraftText('');
          return;
        }
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        if (practiceForRecording) {
          setDraftText('');
          void sendPracticeAttempt(audio, practiceForRecording);
          return;
        }
        const draftText = draftRef.current.trim();
        let userMessageId: string | undefined;
        if (draftText) {
          userMessageId = `draft-${token}`;
          setMessages((current) => [...current, { id: userMessageId as string, role: 'user', text: draftText }]);
        }
        setDraftText('');
        void sendTurn(audio, historyForTurn, {
          partnerId: partnerForTurn,
          level: levelForTurn,
          opener: openerForTurn,
        }, userMessageId);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(400);
      startMeter(stream);
      if (recordDrafts) startDraftLoop(token);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
      void refreshDevices(false);
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      pendingStart.current = null;
      stopDraftLoop();
      setDraftText('');
      stopMeter();
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  const copyMessage = async (message: Message) => {
    try {
      await writeClipboard(message.text);
      setCopiedId(message.id);
      setNotice('Текст реплики скопирован.');
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setNotice('Не удалось скопировать реплику.');
    }
  };

  const exportConversation = () => {
    if (messages.length === 0) return;
    const lines = [
      ...(opener ? [{ author: currentPartner.name, text: opener }] : []),
      ...messages.map((message) => ({
        author: message.role === 'user' ? 'Вы' : partnerById(message.partnerId ?? 'buddy').name,
        text: message.text,
      })),
    ];
    const markdown = conversationMarkdown(lines, currentPartner.name);
    const fileName = exportFileName();
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Keep the blob alive while Chromium finishes writing the download.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setNotice(`Разговор сохранён в папку «Загрузки»: ${fileName}`);
  };

  const openReview = async () => {
    if (userMessageCount === 0) return;
    setReviewOpen(true);
    setReview(null);
    setReviewError('');
    setReviewLoading(true);
    setPractice(null);
    try {
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages, opener: opener ?? '', partner: partnerId }),
      });
      if (!response.ok) throw new Error('review failed');
      const result = await response.json() as ReviewData;
      setReview({
        highlight: result.highlight ?? null,
        mistakes: result.mistakes ?? [],
        criteria: result.criteria ?? [],
      });
    } catch {
      setReviewError('Не удалось получить разбор. Разговор сохранён, попробуйте ещё раз.');
      setNotice('Не удалось получить разбор. Разговор сохранён, попробуйте ещё раз.');
    } finally {
      setReviewLoading(false);
    }
  };

  const openPractice = async (mistake: ReviewMistake) => {
    setReviewOpen(false);
    setPractice({ mistake, task: null, taskStatus: 'loading', attempt: null });
    try {
      const response = await fetch('/v1/practice/task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mistake }),
      });
      if (!response.ok) throw new Error('practice task failed');
      const result = await response.json() as { task: string };
      setPractice((current) => current ? { ...current, task: result.task, taskStatus: 'ready' } : current);
    } catch {
      setPractice((current) => current ? { ...current, taskStatus: 'failed' } : current);
    }
  };

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    void refreshDevices(false);
    const mediaDevices = navigator.mediaDevices;
    const onChange = () => { void refreshDevices(false); };
    mediaDevices?.addEventListener?.('devicechange', onChange);
    return () => mediaDevices?.removeEventListener?.('devicechange', onChange);
    // Device labels are refreshed after the first permission prompt by refreshDevices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedDeviceId && micDevices.length > 0 && !micDevices.some((device) => device.deviceId === selectedDeviceId)) {
      setSelectedDeviceId('');
    }
  }, [micDevices, selectedDeviceId]);

  useEffect(() => () => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    if (draftTimer.current !== null) window.clearInterval(draftTimer.current);
    draftController.current?.abort();
    const context = meterContext.current;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea, select')) return;
      event.preventDefault();
      spaceHeld.current = true;
      void startRecording(true);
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
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  });

  const historyFull = messages.length >= maxHistoryMessages;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="current-partner" aria-label="Собеседник">
        <img src={currentPartner.avatar} width={28} height={28} alt="" />
        <span>{currentPartner.name}</span>
      </div>
      <div className="header-actions">
        {messages.length === 0 && !opener && <button className="secondary" onClick={() => void requestOpener()} disabled={openerBusy || status === 'recording'}>
          {openerBusy ? 'Подбираем тему…' : 'Предложить тему'}
        </button>}
        {opener && messages.length === 0 && <button className="secondary" onClick={() => void requestOpener()} disabled={openerBusy || status === 'recording'}>Другая тема</button>}
        {messages.length > 0 && <button className="secondary" onClick={exportConversation}>Скачать .md</button>}
        {userMessageCount > 0 && !reviewOpen && !practice && <button className="secondary" onClick={() => void openReview()}>Разбор разговора</button>}
        {(messages.length > 0 || opener) && <button className="secondary" onClick={startNewConversation}>Новый разговор</button>}
      </div>
    </header>

    <section className="settings" aria-label="Настройки разговора">
      <div className="setting setting-partners">
        <span className="setting-label">Собеседник</span>
        <div className="partner-options" role="radiogroup" aria-label="Выбор собеседника">
          {partners.map((partner) => (
            <button
              key={partner.id}
              type="button"
              role="radio"
              aria-checked={partnerId === partner.id}
              disabled={messages.length > 0}
              className={`partner partner-option${partnerId === partner.id ? ' selected' : ''}`}
              onClick={() => setPartnerId(partner.id)}
            >
              <img src={partner.avatar} width={40} height={40} alt="" />
              <span className="partner-copy">
                <span className="partner-name">{partner.name}</span>
                <span className="partner-description">{partner.description}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="setting">
        <span className="setting-label">Сложность речи</span>
        <div className="level-toggle" role="group" aria-label="Сложность речи">
          <button type="button" aria-pressed={level === 'simple'} className={level === 'simple' ? 'selected' : ''} disabled={status !== 'ready'} onClick={() => setLevel('simple')}>Простая</button>
          <button type="button" aria-pressed={level === 'complex'} className={level === 'complex' ? 'selected' : ''} disabled={status !== 'ready'} onClick={() => setLevel('complex')}>Сложная</button>
        </div>
      </div>

      <div className="setting mic-setting">
        <span className="setting-label">Микрофон</span>
        <button
          type="button"
          className="mic-button"
          aria-label="Выбрать микрофон"
          aria-haspopup="listbox"
          aria-expanded={micOpen}
          onClick={() => void toggleMicPanel()}
        >
          <span>{currentMicLabel}</span>
          <span aria-hidden="true">▾</span>
        </button>
        {micOpen && <div className="mic-menu" role="listbox" aria-label="Доступные микрофоны">
          <button type="button" role="option" aria-selected={!selectedDeviceId} onClick={() => { setSelectedDeviceId(''); setMicOpen(false); }}>
            Системный по умолчанию
          </button>
          {micDevices.map((device) => (
            <button
              key={device.deviceId || device.label}
              type="button"
              role="option"
              aria-selected={selectedDeviceId === device.deviceId}
              onClick={() => { setSelectedDeviceId(device.deviceId); setMicOpen(false); }}
            >
              {device.label}
            </button>
          ))}
          {micLoading && <p className="muted">Ищем микрофоны…</p>}
          {micError && <p className="mic-error">{micError}</p>}
          <button type="button" className="secondary" onClick={() => void refreshDevices(true)}>Обновить список</button>
        </div>}
      </div>
    </section>

    <section className="conversation" aria-live="polite">
      {displayMessages.length === 0 && !draft && <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>}
      {displayMessages.map((message) => {
        const author = message.role === 'user' ? null : partnerById(message.partnerId ?? 'buddy');
        return <article className={`message ${message.role}`} key={message.id}>
          <div className="message-head">
            <div className="label">
              {author ? <><img className="author-avatar" src={author.avatar} width={24} height={24} alt="" /><span>{author.name}</span></> : <span>Вы</span>}
            </div>
            <button type="button" className="secondary copy-button" onClick={() => void copyMessage(message)}>
              {copiedId === message.id ? 'Скопировано' : 'Копировать'}
            </button>
          </div>
          <p lang="en">{message.text}</p>
        </article>;
      })}
      {draft && status === 'recording' && <article className="message user draft" data-draft="true">
        <div className="message-head">
          <div className="label"><span>Черновик распознавания</span></div>
        </div>
        <p lang="en">{draft}</p>
      </article>}
      {status === 'waiting' && <p className="waiting">Buddy готовит ответ…</p>}
    </section>

    {reviewOpen && review && <ReviewPanel review={review} onClose={() => setReviewOpen(false)} onPractice={(mistake) => { void openPractice(mistake); }} />}
    {reviewOpen && reviewLoading && !review && !reviewError && <p className="review-loading">Buddy готовит разбор…</p>}
    {reviewOpen && reviewError && <section className="review review-error" aria-label="Разбор разговора">
      <p>{reviewError}</p>
      <button type="button" onClick={() => void openReview()}>Повторить разбор</button>
    </section>}
    {practice && <PracticePanel
      practice={practice}
      waiting={status === 'waiting'}
      onRetry={() => setPractice((current) => current ? { ...current, attempt: null } : current)}
      onReloadTask={() => { if (practice) void openPractice(practice.mistake); }}
      onBack={() => { setPractice(null); if (review) setReviewOpen(true); }}
    />}

    <div className="meter-row">
      <div
        className="meter"
        role="meter"
        aria-label="Уровень микрофона"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={meterLevel}
        data-level={meterLevel}
        data-active={meterActive ? 'true' : 'false'}
      >
        <span className="meter-fill" style={{ width: `${meterLevel}%` }} />
      </div>
      <small>{meterActive ? `Уровень микрофона: ${meterLevel}` : 'Микрофон не записывает'}</small>
    </div>

    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull || Boolean(failedTurn)}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.options, failedTurn.userMessageId)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && <button className="secondary" onClick={discardFailedTurn} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
