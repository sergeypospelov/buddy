'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Companion = 'barista' | 'teacher';
type Difficulty = 'simple' | 'advanced';
type Exercise = 'past_tense' | 'vocabulary' | 'pronunciation';

const maxHistoryMessages = 100;
const warmupTopics = [
  'What did you do this weekend?',
  'What is your favourite place in the city?',
  'Tell me about a meal you enjoyed recently.',
];
const companions = {
  barista: { name: 'Миа', role: 'Бариста', avatar: '/brand/buddy.svg' },
  teacher: { name: 'Том', role: 'Преподаватель', avatar: '/brand/bear.webp' },
};
const exercises = {
  past_tense: 'Прошедшее время',
  vocabulary: 'Новая лексика',
  pronunciation: 'Произношение',
};

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [topicIndex, setTopicIndex] = useState(0);
  const [topic, setTopic] = useState('');
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [companion, setCompanion] = useState<Companion>('barista');
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [microphoneId, setMicrophoneId] = useState('');
  const [meterLevel, setMeterLevel] = useState(0);
  const [exercise, setExercise] = useState<Exercise>('past_tense');
  const [exerciseActive, setExerciseActive] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const meterFrame = useRef<number | null>(null);
  const audioContext = useRef<AudioContext | null>(null);

  const stopMeter = () => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    meterFrame.current = null;
    void audioContext.current?.close();
    audioContext.current = null;
    setMeterLevel(0);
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
    stopMeter();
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
    form.append('difficulty', difficulty);
    form.append('companion', companion);
    form.append('exercise', exerciseActive ? exercise : '');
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
    setTopic('');
    setExerciseActive(false);
    setNotice('Новый разговор начат.');
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    const Context = window.AudioContext;
    if (!Context) return;
    const context = new Context();
    audioContext.current = context;
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.frequencyBinCount);
    const update = () => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) {
        const centered = (sample - 128) / 128;
        sum += centered * centered;
      }
      const rms = Math.sqrt(sum / samples.length);
      setMeterLevel(Math.min(1, rms * 4));
      meterFrame.current = requestAnimationFrame(update);
    };
    update();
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
      const audioConstraint: MediaTrackConstraints = microphoneId
        ? { deviceId: { exact: microphoneId } }
        : {};
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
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
        stopMeter();
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        stopMeter();
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      startMeter(stream);
      setStatus('recording');
      setNotice(exerciseActive
        ? `Упражнение: ${exercises[exercise]}`
        : 'Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      stopMeter();
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  const copyMessage = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Реплика скопирована.');
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
      setNotice('Реплика скопирована.');
    }
  };

  const exportConversation = () => {
    const lines = ['# Разговор с Buddy', ''];
    for (const message of messages) {
      lines.push(`**${message.role === 'user' ? 'Вы' : companions[companion].name}:** ${message.text}`, '');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-conversation.md';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const offerTopic = () => {
    if (!topic) {
      setTopic(warmupTopics[topicIndex]);
      return;
    }
    const nextIndex = (topicIndex + 1) % warmupTopics.length;
    setTopicIndex(nextIndex);
    setTopic(warmupTopics[nextIndex]);
  };

  useEffect(() => {
    const refreshDevices = async () => {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((device) => device.kind === 'audioinput');
      setMicrophones(inputs);
      if (!microphoneId && inputs[0]) setMicrophoneId(inputs[0].deviceId);
    };
    void refreshDevices();
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices);
  }, [microphoneId]);

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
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
  const selectedCompanion = companions[companion];

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions">
        {messages.length > 0 && <button className="quiet" onClick={exportConversation}>Экспорт .md</button>}
        {historyFull && <button className="quiet" onClick={startNewConversation}>Новый разговор</button>}
      </div>
    </header>

    <section className="controls" aria-label="Настройки разговора">
      <label>
        Собеседник
        <select value={companion} onChange={(event) => setCompanion(event.target.value as Companion)}>
          <option value="barista">Миа · Бариста</option>
          <option value="teacher">Том · Преподаватель</option>
        </select>
      </label>
      <label>
        Сложность
        <select value={difficulty} onChange={(event) => setDifficulty(event.target.value as Difficulty)}>
          <option value="simple">Простая</option>
          <option value="advanced">Сложная</option>
        </select>
      </label>
      {microphones.length > 0 && <label>
        Микрофон
        <select value={microphoneId} onChange={(event) => setMicrophoneId(event.target.value)}>
          {microphones.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Микрофон ${index + 1}`}</option>)}
        </select>
      </label>}
    </section>

    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <div className="companion-card">
          <img src={selectedCompanion.avatar} alt="" />
          <div><strong>{selectedCompanion.name}</strong><span>{selectedCompanion.role}</span></div>
        </div>
        {topic && <p className="topic" lang="en">{topic}</p>}
        <button className="topic-button" onClick={offerTopic}>{topic ? 'Другой вопрос' : 'Предложить тему'}</button>
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="message-heading">
          <div className="label">{message.role === 'user' ? 'Вы' : <><img src={selectedCompanion.avatar} alt="" />{selectedCompanion.name}</>}</div>
          <button className="copy" aria-label="Копировать реплику" title="Копировать реплику" onClick={() => void copyMessage(message.text)}>Копировать</button>
        </div>
        <p lang="en">{message.text}</p>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>

    {messages.length > 0 && <section className="exercise-panel" aria-label="Упражнение по трудности">
      <button className="exercise-toggle" onClick={() => setExerciseActive((active) => !active)}>
        {exerciseActive ? 'Завершить упражнение' : 'Тренировать трудность'}
      </button>
      {exerciseActive && <label>
        Трудность
        <select value={exercise} onChange={(event) => setExercise(event.target.value as Exercise)}>
          {Object.entries(exercises).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>}
    </section>}

    <footer>
      <div className="record-controls">
        <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>
          {status === 'recording' ? 'Остановить и отправить' : 'Записать'}
        </button>
        {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}
        {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      </div>
      <div className="meter" role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(meterLevel * 100)}>
        <span style={{ width: `${meterLevel * 100}%` }} />
      </div>
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
