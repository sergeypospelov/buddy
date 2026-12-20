'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type Difficulty = 'simple' | 'complex';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Persona = { id: string; name: string; description: string; avatar: string };

const maxHistoryMessages = 100;

// Every persona has its own name, description, avatar and system prompt on the
// backend. `buddy` is the default partner; the barista role-plays a coffee order.
const personas: Persona[] = [
  {
    id: 'buddy',
    name: 'Buddy',
    description: 'Дружелюбный собеседник для повседневной практики.',
    avatar: '/brand/bear.webp',
  },
  {
    id: 'barista',
    name: 'Barista',
    description: 'Принимает заказ в кофейне и поддерживает small talk.',
    avatar: '/brand/barista.svg',
  },
];

// Warm-up questions for an empty conversation. A repeat request always moves to
// a different question, so the user still starts speaking on their own topic.
const warmUpTopics = [
  'What did you do last weekend?',
  'Do you prefer coffee or tea, and why?',
  'What is your favourite way to relax after work?',
  'Tell me about a place you would like to visit.',
  'What kind of music do you usually listen to?',
];

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [personaId, setPersonaId] = useState(personas[0].id);
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [topicIndex, setTopicIndex] = useState<number | null>(null);
  const [level, setLevel] = useState(0);
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const [devices, setDevices] = useState<{ id: string; label: string }[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const meter = useRef<{ context: AudioContext; source: MediaStreamAudioSourceNode; raf: number } | null>(null);

  const persona = personas.find((item) => item.id === personaId) ?? personas[0];

  // Keep the microphone list in sync with the OS. A removed selection resets to
  // the default input so the next recording can still start.
  const refreshDevices = async () => {
    try {
      const found = await navigator.mediaDevices.enumerateDevices();
      const inputs = found
        .filter((device) => device.kind === 'audioinput')
        .map((device, index) => ({ id: device.deviceId, label: device.label || `Микрофон ${index + 1}` }));
      setDevices(inputs);
      setDeviceId((current) => (current && !inputs.some((device) => device.id === current) ? '' : current));
    } catch {
      /* Device enumeration is optional; recording still uses the default input. */
    }
  };

  const stopMeter = () => {
    const active = meter.current;
    if (!active) return;
    cancelAnimationFrame(active.raf);
    try {
      active.source.disconnect();
      void active.context.close();
    } catch {
      /* The context may already be closed. */
    }
    meter.current = null;
    setLevel(0);
  };

  // Best-effort live level: a failure to meter must never block recording.
  const startMeter = (stream: MediaStream) => {
    stopMeter();
    try {
      const Context = window.AudioContext;
      if (!Context) return;
      const context = new Context();
      void context.resume?.();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      // Route through a muted gain so the graph renders without playing the
      // microphone back through the speakers.
      const muted = context.createGain();
      muted.gain.value = 0;
      source.connect(analyser);
      analyser.connect(muted);
      muted.connect(context.destination);
      const samples = new Uint8Array(analyser.fftSize);
      const render = () => {
        analyser.getByteTimeDomainData(samples);
        let peak = 0;
        for (let index = 0; index < samples.length; index += 1) {
          peak = Math.max(peak, Math.abs(samples[index] - 128) / 128);
        }
        setLevel((previous) => (Math.abs(previous - peak) < 0.02 ? previous : peak));
        if (meter.current) meter.current.raf = requestAnimationFrame(render);
      };
      meter.current = { context, source, raf: requestAnimationFrame(render) };
    } catch {
      meter.current = null;
    }
  };

  const stopSpeaking = () => {
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* speech synthesis is optional. */
    }
    setSpeakingIndex(null);
  };

  const speakMessage = (index: number, text: string) => {
    if (speakingIndex === index) {
      stopSpeaking();
      setNotice('Озвучивание остановлено.');
      return;
    }
    const synthesis = window.speechSynthesis;
    if (!synthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      setNotice('Озвучивание недоступно в этой среде.');
      return;
    }
    synthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.onend = () => setSpeakingIndex(null);
    utterance.onerror = () => setSpeakingIndex(null);
    setSpeakingIndex(index);
    synthesis.speak(utterance);
    setNotice('Озвучиваю ответ Buddy на английском.');
  };

  const copyMessage = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setNotice('Реплика скопирована.');
        return;
      }
    } catch {
      /* Fall through to the selection-based copy below. */
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    area.remove();
    setNotice(copied ? 'Реплика скопирована.' : 'Не удалось скопировать реплику.');
  };

  const exportConversation = () => {
    const markdown = messages.map((message) => `${message.role === 'user' ? 'Вы' : persona.name}: ${message.text}`).join('\n\n') + '\n';
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'buddy-conversation.md';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setNotice('Разговор сохранён в файл buddy-conversation.md.');
  };

  const nextTopic = () => {
    setTopicIndex((current) => (current === null ? 0 : (current + 1) % warmUpTopics.length));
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
    form.append('persona', personaId);
    form.append('difficulty', difficulty);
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
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    // Buddy's spoken reply must never leak into the next recording.
    if (speakingIndex !== null) stopSpeaking();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const constraints: MediaStreamConstraints = deviceId
        ? { audio: { deviceId: { exact: deviceId } }, video: false }
        : { audio: true, video: false };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      // Labels become readable once access is granted; refresh the list.
      void refreshDevices();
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
    void refreshDevices();
    const media = navigator.mediaDevices;
    if (!media?.addEventListener) return;
    const onChange = () => void refreshDevices();
    media.addEventListener('devicechange', onChange);
    return () => media.removeEventListener('devicechange', onChange);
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
  const topic = topicIndex === null ? null : warmUpTopics[topicIndex];

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="controls">
        <label className="persona">
          <span>Собеседник</span>
          <select aria-label="Собеседник" value={personaId} onChange={(event) => setPersonaId(event.target.value)}>
            {personas.map((item) => <option key={item.id} value={item.id} title={item.description}>{item.name}</option>)}
          </select>
        </label>
        <small className="persona-note">{persona.name}: {persona.description}</small>
        <label className="persona">
          <span>Микрофон</span>
          <select aria-label="Микрофон" value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
            <option value="">По умолчанию</option>
            {devices.map((device) => <option key={device.id} value={device.id}>{device.label}</option>)}
          </select>
        </label>
        <button onClick={() => setDifficulty((current) => (current === 'simple' ? 'complex' : 'simple'))} className="secondary">{difficulty === 'simple' ? 'Речь: простая' : 'Речь: сложная'}</button>
        {messages.length > 0 && <button onClick={exportConversation} className="secondary">Экспорт .md</button>}
        {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
      </div>
    </header>
    <section className="conversation" aria-live="polite">
      {messages.length === 0
        ? <div className="empty">
            <p>Чтобы начать, скажите что-нибудь по-английски.</p>
            <div className="topic">
              <button onClick={nextTopic} className="secondary">Предложить тему</button>
              {topic && <p className="topic-question" lang="en">{topic}</p>}
            </div>
          </div>
        : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
            <div className="label">
              {message.role === 'user' ? 'Вы' : <><img className="avatar" src={persona.avatar} width="20" height="20" alt="" />{persona.name}</>}
            </div>
            <p lang="en">{message.text}</p>
            <div className="actions">
              <button onClick={() => void copyMessage(message.text)} className="secondary">Копировать</button>
              {message.role === 'buddy' && <button onClick={() => speakMessage(index, message.text)} className="secondary">{speakingIndex === index ? 'Стоп' : 'Озвучить'}</button>}
            </div>
          </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer>
      <div className="meter" role="meter" aria-label="Уровень микрофона" data-active={status === 'recording'} data-level={level.toFixed(2)}><span style={{ width: `${Math.round(level * 100)}%` }} /></div>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
