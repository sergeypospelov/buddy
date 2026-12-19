'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Difficulty = 'simple' | 'advanced';
type CharacterId = 'buddy' | 'barista' | 'teacher';

const characters: Record<CharacterId, { name: string; description: string; avatar: string }> = {
  buddy: { name: 'Buddy', description: 'Добрый собеседник для свободной практики', avatar: 'B' },
  barista: { name: 'Alex the Barista', description: 'Принимает заказ и помогает практиковать кафе', avatar: 'A' },
  teacher: { name: 'Emma the Teacher', description: 'Предлагает фразы для отработки уроком', avatar: 'E' },
};

const warmupTopics = [
  'What did you do today, and how did it make you feel?',
  'Which hobby would you like to try, and why?',
  'Tell me about a place you would love to visit.',
  'What is the best conversation you had this week?',
];

const maxHistoryMessages = 100;

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [character, setCharacter] = useState<CharacterId>('buddy');
  const [topicIndex, setTopicIndex] = useState(-1);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicrophone, setSelectedMicrophone] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [exercise, setExercise] = useState('');
  const [showExercise, setShowExercise] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const audioContext = useRef<AudioContext | null>(null);
  const meterFrame = useRef<number | null>(null);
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
    stopMeter();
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
    form.append('difficulty', difficulty);
    form.append('character', character);
    if (exercise) form.append('exercise', exercise);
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
    setExercise('');
    setShowExercise(false);
    setTopicIndex(-1);
    setNotice('Новый разговор начат.');
  };

  const stopMeter = () => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    meterFrame.current = null;
    void audioContext.current?.close();
    audioContext.current = null;
    setMicLevel(0);
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      audioContext.current = context;
      const samples = new Uint8Array(analyser.frequencyBinCount);
      const update = () => {
        analyser.getByteFrequencyData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        const rms = Math.sqrt(sum / samples.length) / 255;
        setMicLevel(Math.min(1, rms * 2.8));
        meterFrame.current = requestAnimationFrame(update);
      };
      update();
    } catch {
      setMicLevel(0);
    }
  };

  const refreshMicrophones = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((device) => device.kind === 'audioinput');
      setMicrophones(inputs);
      if (inputs.length) {
        setSelectedMicrophone((current) => current && inputs.some((device) => device.deviceId === current)
          ? current
          : inputs[0].deviceId);
      }
    } catch {
      setMicrophones([]);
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
      const audioConstraints: MediaTrackConstraints | boolean = selectedMicrophone
        ? { deviceId: { exact: selectedMicrophone } }
        : true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      startMeter(stream);
      void refreshMicrophones();
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        stopMeter();
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        stopMeter();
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
    void refreshMicrophones();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicrophones);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refreshMicrophones);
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

  const suggestTopic = () => {
    setTopicIndex((current) => {
      if (warmupTopics.length === 1) return 0;
      let next = Math.floor(Math.random() * warmupTopics.length);
      if (next === current) next = (next + 1) % warmupTopics.length;
      return next;
    });
  };

  const copyMessage = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Реплика скопирована.');
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
      setNotice('Реплика скопирована.');
    }
  };

  const exportConversation = () => {
    const markdown = ['# Buddy conversation', '', ...messages.map((message) =>
      `**${message.role === 'user' ? 'Вы' : characters[character].name}:** ${message.text}`),
    ].join('\n\n');
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-conversation.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const historyFull = messages.length >= maxHistoryMessages;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      {messages.length > 0 && <button className="secondary" onClick={exportConversation}>Экспортировать разговор</button>}
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="settings" aria-label="Настройки практики">
      <label>Собеседник
        <select value={character} onChange={(event) => setCharacter(event.target.value as CharacterId)} aria-label="Собеседник">
          {(Object.keys(characters) as CharacterId[]).map((id) =>
            <option value={id} key={id}>{characters[id].name}</option>)}
        </select>
      </label>
      <label>Сложность речи
        <select value={difficulty} onChange={(event) => setDifficulty(event.target.value as Difficulty)} aria-label="Сложность речи">
          <option value="simple">Простая</option>
          <option value="advanced">Сложная</option>
        </select>
      </label>
      {microphones.length > 0 && <label>Микрофон
        <select value={selectedMicrophone} onChange={(event) => setSelectedMicrophone(event.target.value)} aria-label="Микрофон">
          {microphones.map((device, index) =>
            <option value={device.deviceId} key={device.deviceId || index}>{device.label || `Микрофон ${index + 1}`}</option>)}
        </select>
      </label>}
    </section>
    <p className="character-description">{characters[character].description}</p>
    {microphones.length > 0 && <div className={`mic-meter ${status === 'recording' ? 'active' : ''}`} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(micLevel * 100)}>
      <span style={{ width: `${micLevel * 100}%` }} />
    </div>}
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        <button className="topic-button" onClick={suggestTopic}>Предложить первую тему</button>
        {topicIndex >= 0 && <div className="topic" lang="en">
          <strong>{warmupTopics[topicIndex]}</strong>
          <button className="secondary" onClick={suggestTopic}>Предложить другую тему</button>
        </div>}
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="label">
          {message.role === 'user'
            ? 'Вы'
            : <><span className="avatar" aria-hidden="true">{characters[character].avatar}</span>{characters[character].name}</>}
        </div>
        <p lang="en">{message.text}</p>
        <button className="copy-button" onClick={() => void copyMessage(message.text)} aria-label={`Копировать реплику ${message.role === 'user' ? 'пользователя' : characters[character].name}`}>Копировать</button>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    {showExercise && <section className="exercise" aria-label="Тренировка трудности">
      <strong>Тренировать конкретную трудность</strong>
      <div>
        {['прошедшее время', 'порядок слов', 'артикли'].map((item) =>
          <button className={exercise === item ? 'selected' : 'secondary'} key={item} onClick={() => { setExercise(item); setNotice(`Упражнение выбрано: ${item}.`); }}>{item}</button>)}
      </div>
    </section>}
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      {messages.length > 0 && <button className="secondary" onClick={() => setShowExercise((current) => !current)}>Тренировать трудность</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
