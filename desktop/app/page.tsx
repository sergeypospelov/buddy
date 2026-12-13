'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };

const maxHistoryMessages = 100;
const warmUpTopics = [
  'What hobby would you like to try, and why?',
  'What did you do last weekend?',
  'If you could visit any country, where would you go?',
  'What is your favorite way to spend a rainy day?',
  'What kind of music do you enjoy listening to?',
  'What book or film have you enjoyed recently, and why?',
];

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [suggestedTopicIndex, setSuggestedTopicIndex] = useState<number | null>(null);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [microphoneLevel, setMicrophoneLevel] = useState(0);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicrophone, setSelectedMicrophone] = useState('');
  const recorder = useRef<MediaRecorder | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const levelFrame = useRef<number | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

  const stopMicrophoneLevel = () => {
    if (levelFrame.current !== null) cancelAnimationFrame(levelFrame.current);
    levelFrame.current = null;
    if (audioContext.current && audioContext.current.state !== 'closed') void audioContext.current.close();
    audioContext.current = null;
    setMicrophoneLevel(0);
  };

  const startMicrophoneLevel = (stream: MediaStream) => {
    const context = new AudioContext();
    void context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    context.createMediaStreamSource(stream).connect(analyser);
    audioContext.current = context;
    const samples = new Uint8Array(analyser.fftSize);
    const update = () => {
      analyser.getByteTimeDomainData(samples);
      const energy = samples.reduce((sum, sample) => {
        const centered = sample - 128;
        return sum + centered * centered;
      }, 0);
      const rms = Math.sqrt(energy / samples.length) / 128;
      setMicrophoneLevel(Math.min(100, Math.round(rms * 400)));
      levelFrame.current = requestAnimationFrame(update);
    };
    update();
  };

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
    stopMicrophoneLevel();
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

  const copyMessage = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Реплика скопирована.');
    } catch {
      setNotice('Не удалось скопировать реплику. Попробуйте ещё раз.');
    }
  };

  const exportConversation = () => {
    const markdown = ['# Диалог Buddy', '', ...messages.flatMap((message) => [
      `## ${message.role === 'user' ? 'Вы' : 'Buddy'}`,
      '',
      message.text,
      '',
    ])].join('\n');
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-dialogue.md';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setNotice('Разговор сохранён в buddy-dialogue.md.');
  };

  const startNewConversation = () => {
    setMessages([]);
    setSuggestedTopicIndex(null);
    setFailedTurn(null);
    setNotice('Новый разговор начат.');
  };

  const suggestTopic = () => {
    setSuggestedTopicIndex((current) => current === null ? 0 : (current + 1) % warmUpTopics.length);
  };

  const refreshMicrophones = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((device) => device.kind === 'audioinput');
    setMicrophones(inputs);
    setSelectedMicrophone((current) => inputs.some((device) => device.deviceId === current) ? current : '');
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
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: selectedMicrophone ? { deviceId: { exact: selectedMicrophone } } : true,
        video: false,
      });
      void refreshMicrophones().catch(() => undefined);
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
        stopMicrophoneLevel();
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        stopMicrophoneLevel();
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      startMicrophoneLevel(stream);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      stopMicrophoneLevel();
      setStatus('ready');
      setNotice(selectedMicrophone ? 'Выбранный микрофон недоступен. Выберите другое устройство.' : 'Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
      if (selectedMicrophone) setSelectedMicrophone('');
    }
  };

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    const refresh = () => { void refreshMicrophones().catch(() => setMicrophones([])); };
    refresh();
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    return () => navigator.mediaDevices.removeEventListener('devicechange', refresh);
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

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      {messages.length > 0 && <button onClick={exportConversation}>Скачать .md</button>}
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state"><p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>{suggestedTopicIndex !== null && <p className="topic-suggestion" lang="en">{warmUpTopics[suggestedTopicIndex]}</p>}<button className="topic-button" onClick={suggestTopic}>{suggestedTopicIndex === null ? 'Предложить тему' : 'Другая тема'}</button></div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="label">{message.role === 'user' ? 'Вы' : 'Buddy'}</div><p lang="en">{message.text}</p><button className="copy-message" onClick={() => void copyMessage(message.text)}>Копировать</button></article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<label className="microphone-choice">Микрофон<select aria-label="Микрофон" value={selectedMicrophone} onChange={(event) => setSelectedMicrophone(event.target.value)} disabled={status !== 'ready'}><option value="">Микрофон по умолчанию</option>{microphones.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Микрофон ${index + 1}`}</option>)}</select></label><div className={`microphone-meter${status === 'recording' ? ' active' : ''}`} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={microphoneLevel} aria-valuetext={status === 'recording' ? `${microphoneLevel}%` : 'Неактивен'}><span style={{ width: `${microphoneLevel}%` }} /></div><span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
