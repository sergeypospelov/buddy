'use client';

import { useEffect, useRef, useState, type MouseEvent } from 'react';

type PersonaId = 'buddy' | 'barista' | 'teacher';
type Persona = { id: PersonaId; name: string; description: string; avatar: string };
type Message = { role: 'user' | 'buddy'; text: string; speaker?: string; speakerAvatar?: string };
type Status = 'ready' | 'recording' | 'waiting';
type Complexity = 'simple' | 'complex';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean; complexity: Complexity; persona: PersonaId };
type AudioInput = { id: string; label: string };

const personas: Persona[] = [
  { id: 'buddy', name: 'Buddy', description: 'друг-собеседник для повседневных тем', avatar: '/brand/bear.webp' },
  { id: 'barista', name: 'Бариста', description: 'заказ в кафе', avatar: '/brand/barista.svg' },
  { id: 'teacher', name: 'Преподаватель', description: 'отработка полезных фраз', avatar: '/brand/teacher.svg' },
];

function getPersona(id: PersonaId): Persona {
  return personas.find((item) => item.id === id) ?? personas[0];
}

const maxHistoryMessages = 100;

function normalizeAudioInputs(devices: MediaDeviceInfo[]): AudioInput[] {
  const seen = new Set<string>();
  const inputs: AudioInput[] = [];
  for (const device of devices) {
    if (device.kind !== 'audioinput') continue;
    const id = device.deviceId?.trim();
    if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue;
    seen.add(id);
    inputs.push({ id, label: device.label?.trim() || `Микрофон ${inputs.length + 1}` });
  }
  return inputs;
}

const warmupQuestions = [
  'What did you enjoy most about today?',
  'What is a hobby you would like to try?',
  'How do you usually spend your weekends?',
  'What is your favourite way to relax after work?',
  'Tell me about a place you would like to visit.',
  'What kind of music do you listen to?',
  'What is the best meal you have had recently?',
  'Do you prefer mornings or evenings? Why?',
  'What is something new you learned this month?',
  'Where would you like to live in the future?',
  'What do you usually do with your friends?',
  'What is a small thing that makes you happy?',
];

function buildConversationMarkdown(items: Message[]): string {
  const blocks = items.map((message) => `## ${message.role === 'user' ? 'Вы' : (message.speaker ?? 'Buddy')}\n\n${message.text}\n`);
  return `# Разговор с Buddy\n\n${blocks.join('\n')}`;
}

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (typeof window === 'undefined') return null;
  const speechWindow = window as Window & { speechSynthesis?: SpeechSynthesis };
  const synthesis = speechWindow.speechSynthesis;
  return synthesis && typeof synthesis.cancel === 'function' ? synthesis : null;
}

function getSpeechApi(): { synthesis: SpeechSynthesis; Utterance: typeof SpeechSynthesisUtterance } | null {
  if (typeof window === 'undefined') return null;
  const speechWindow = window as Window & { speechSynthesis?: SpeechSynthesis; SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance };
  const synthesis = speechWindow.speechSynthesis;
  const Utterance = speechWindow.SpeechSynthesisUtterance;
  if (!synthesis || typeof synthesis.speak !== 'function' || typeof synthesis.cancel !== 'function' || typeof Utterance !== 'function') return null;
  return { synthesis, Utterance };
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [topicIndex, setTopicIndex] = useState<number | null>(null);
  const [complexity, setComplexity] = useState<Complexity>('simple');
  const [persona, setPersona] = useState<PersonaId>('buddy');
  const [audioInputs, setAudioInputs] = useState<AudioInput[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speechTokenRef = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const meterRef = useRef<HTMLDivElement | null>(null);
  const meterFillRef = useRef<HTMLDivElement | null>(null);
  const meterState = useRef<{ token: number; frame: number | null; cleanup: (() => void) | null; level: number; lastFrame: number; lastPublish: number }>({ token: 0, frame: null, cleanup: null, level: 0, lastFrame: 0, lastPublish: 0 });
  const selectedDeviceIdRef = useRef('');
  const activeRecordingDeviceIdRef = useRef('');
  const pointerSelecting = useRef(false);
  const statusRef = useRef<Status>('ready');
  const mountedRef = useRef(true);
  const updateStatus = (next: Status) => {
    statusRef.current = next;
    setStatus(next);
  };

  const resetMeterDom = (state: 'idle' | 'recording' = 'idle') => {
    if (meterFillRef.current) meterFillRef.current.style.transform = 'scaleX(0)';
    const meter = meterRef.current;
    if (meter) {
      meter.dataset.state = state;
      meter.dataset.level = '0';
      meter.setAttribute('aria-valuenow', '0');
    }
  };

  const stopMeter = () => {
    const state = meterState.current;
    state.token += 1;
    if (state.frame !== null) {
      cancelAnimationFrame(state.frame);
      state.frame = null;
    }
    const cleanup = state.cleanup;
    state.cleanup = null;
    if (cleanup) cleanup();
    state.level = 0;
    state.lastFrame = 0;
    state.lastPublish = 0;
    resetMeterDom('idle');
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    const state = meterState.current;
    const token = ++state.token;
    resetMeterDom('idle');
    let context: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;
    let frame: number | null = null;
    let trackEnded = false;
    const track = stream.getAudioTracks()[0];
    const handleEnded = () => {
      if (state.token !== token) return;
      trackEnded = true;
      state.level = 0;
      state.lastFrame = 0;
      state.lastPublish = 0;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
        state.frame = null;
      }
      resetMeterDom('idle');
    };
    try {
      if (typeof window.AudioContext !== 'function') {
        resetMeterDom('idle');
        return;
      }
      context = new AudioContext();
      source = context.createMediaStreamSource(stream);
      analyser = context.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const buffer = new Float32Array(analyser.fftSize);
      const cleanup = () => {
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        track?.removeEventListener('ended', handleEnded);
        try { source?.disconnect(); } catch { /* already disconnected */ }
        try { analyser?.disconnect(); } catch { /* already disconnected */ }
        const closing = context;
        context = null;
        if (closing) void closing.close().catch(() => {});
      };
      state.cleanup = cleanup;
      track?.addEventListener('ended', handleEnded);
      if (context.state === 'suspended') {
        void context.resume().then(() => {
          if (state.token === token) resetMeterDom('recording');
        }).catch(() => {
          if (state.token === token) resetMeterDom('idle');
        });
      } else {
        resetMeterDom('recording');
      }
      const loop = (now: number) => {
        if (state.token !== token) return;
        const dt = state.lastFrame ? Math.min(0.5, Math.max(0, (now - state.lastFrame) / 1000)) : 0;
        state.lastFrame = now;
        let rms = 0;
        if (!trackEnded) {
          analyser!.getFloatTimeDomainData(buffer);
          let sum = 0;
          for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
          rms = Math.sqrt(sum / buffer.length);
        }
        let target = 0;
        if (rms > 0) {
          const db = 20 * Math.log10(rms);
          target = Math.max(0, Math.min(1, (db + 55) / 52));
        }
        if (target > state.level) state.level = target;
        else if (dt > 0) {
          state.level *= Math.exp(-dt / 0.15);
          if (state.level < 0.005) state.level = 0;
        }
        if (meterFillRef.current) meterFillRef.current.style.transform = `scaleX(${state.level.toFixed(3)})`;
        if (state.lastPublish === 0 || now - state.lastPublish >= 100) {
          state.lastPublish = now;
          const value = Math.round(state.level * 100);
          const meter = meterRef.current;
          if (meter) {
            meter.dataset.level = String(value);
            meter.setAttribute('aria-valuenow', String(value));
          }
        }
        frame = requestAnimationFrame(loop);
        state.frame = frame;
      };
      frame = requestAnimationFrame(loop);
      state.frame = frame;
    } catch {
      if (frame !== null) cancelAnimationFrame(frame);
      state.frame = null;
      const cleanup = state.cleanup;
      state.cleanup = null;
      if (cleanup) cleanup();
      else {
        track?.removeEventListener('ended', handleEnded);
        try { source?.disconnect(); } catch { /* already disconnected */ }
        try { analyser?.disconnect(); } catch { /* already disconnected */ }
        if (context) void context.close().catch(() => {});
      }
      resetMeterDom('idle');
    }
  };

  const stopSpeaking = () => {
    speechTokenRef.current += 1;
    const active = activeUtteranceRef.current;
    if (active) {
      active.onend = null;
      active.onerror = null;
    }
    activeUtteranceRef.current = null;
    setSpeakingIndex(null);
    const synthesis = getSpeechSynthesis();
    if (!synthesis || !(active || synthesis.speaking || synthesis.pending)) return;
    try {
      synthesis.cancel();
    } catch {
      /* The platform speech API may be unavailable or fail to cancel. */
    }
  };

  const speakMessage = (index: number, text: string) => {
    if (speakingIndex === index) {
      stopSpeaking();
      return;
    }
    const api = getSpeechApi();
    if (!api) {
      stopSpeaking();
      setNotice('Озвучивание недоступно.');
      return;
    }
    stopSpeaking();
    const token = ++speechTokenRef.current;
    const utterance = new api.Utterance(text);
    utterance.lang = 'en-US';
    activeUtteranceRef.current = utterance;
    setSpeakingIndex(index);
    const finish = () => {
      if (speechTokenRef.current !== token) return;
      activeUtteranceRef.current = null;
      setSpeakingIndex(null);
    };
    utterance.onend = finish;
    utterance.onerror = (event) => {
      if (speechTokenRef.current !== token) return;
      activeUtteranceRef.current = null;
      setSpeakingIndex(null);
      if (event.error === 'canceled' || event.error === 'interrupted') return;
      setNotice('Не удалось озвучить ответ.');
    };
    try {
      api.synthesis.speak(utterance);
    } catch {
      if (speechTokenRef.current !== token) return;
      utterance.onend = null;
      utterance.onerror = null;
      activeUtteranceRef.current = null;
      setSpeakingIndex(null);
      setNotice('Не удалось озвучить ответ.');
    }
  };

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    stopMeter();
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    activeRecordingDeviceIdRef.current = '';
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    updateStatus('ready');
    setNotice(message);
  };

  const refreshAudioInputs = async () => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
      if (mountedRef.current) setAudioInputs([]);
      return;
    }
    let devices: MediaDeviceInfo[];
    try {
      devices = await mediaDevices.enumerateDevices();
    } catch {
      return;
    }
    if (!mountedRef.current) return;
    const inputs = normalizeAudioInputs(devices);
    setAudioInputs(inputs);
    const current = selectedDeviceIdRef.current;
    if (!current || inputs.some((input) => input.id === current)) return;
    if (statusRef.current === 'recording') {
      if (activeRecordingDeviceIdRef.current !== current) return;
      selectedDeviceIdRef.current = '';
      setSelectedDeviceId('');
      cancelRecording('Выбранный микрофон отключён. Запись отменена. Выбран микрофон по умолчанию.');
      return;
    }
    selectedDeviceIdRef.current = '';
    setSelectedDeviceId('');
    setNotice('Выбранный микрофон недоступен. Выбран микрофон по умолчанию.');
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages, level: Complexity = complexity, personaId: PersonaId = persona) => {
    if (!audio.size) {
      updateStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('complexity', level);
    form.append('persona', personaId);
    updateStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      const speaker = getPersona(personaId);
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply, speaker: speaker.name, speakerAvatar: speaker.avatar }]);
      setFailedTurn(null);
      updateStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], retryable, complexity: level, persona: personaId });
      updateStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const copyMessage = async (text: string, index: number, event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    try {
      await navigator.clipboard.writeText(text);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      setCopiedIndex(index);
      copyTimer.current = setTimeout(() => {
        copyTimer.current = null;
        setCopiedIndex(null);
      }, 2000);
    } catch {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = null;
      setCopiedIndex(null);
      setNotice('Не удалось скопировать реплику.');
    }
  };

  const exportConversation = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    try {
      const url = URL.createObjectURL(new Blob([buildConversationMarkdown(messages)], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'buddy-conversation.md';
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      setNotice('Не удалось скачать разговор.');
    }
  };

  const showNextTopic = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    setTopicIndex((current) => current === null ? 0 : (current + 1) % warmupQuestions.length);
  };

  const changeComplexity = (next: Complexity, event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    setComplexity(next);
  };

  const changePersona = (next: PersonaId, event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    setPersona(next);
  };

  const startNewConversation = () => {
    stopSpeaking();
    setMessages([]);
    setFailedTurn(null);
    setTopicIndex(null);
    setComplexity('simple');
    setPersona('buddy');
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    stopSpeaking();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    let stream: MediaStream | null = null;
    let requestedDeviceId = selectedDeviceIdRef.current;
    let fallbackNotice: string | null = null;
    activeRecordingDeviceIdRef.current = '';
    const requestStream = (deviceId: string) => deviceId
      ? navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } }, video: false })
      : navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    try {
      try {
        stream = await requestStream(requestedDeviceId);
      } catch (error) {
        const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : '';
        if (!requestedDeviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw error;
        requestedDeviceId = '';
        selectedDeviceIdRef.current = '';
        setSelectedDeviceId('');
        fallbackNotice = 'Выбранный микрофон недоступен. Используется микрофон по умолчанию.';
        stream = await requestStream('');
      }
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const activeStream = stream;
      const mediaRecorder = new MediaRecorder(activeStream);
      activeRecordingDeviceIdRef.current = requestedDeviceId;
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stopMeter();
        activeRecordingDeviceIdRef.current = '';
        activeStream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        updateStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stopMeter();
        activeRecordingDeviceIdRef.current = '';
        activeStream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      startMeter(activeStream);
      mediaRecorder.start();
      updateStatus('recording');
      setNotice(fallbackNotice ?? 'Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
      void refreshAudioInputs();
    } catch {
      stopMeter();
      pendingStart.current = null;
      activeRecordingDeviceIdRef.current = '';
      stream?.getTracks().forEach((track) => track.stop());
      updateStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void refreshAudioInputs();
    const mediaDevices = navigator.mediaDevices;
    const onDeviceChange = () => { void refreshAudioInputs(); };
    let subscribed = false;
    if (mediaDevices && typeof mediaDevices.addEventListener === 'function') {
      try {
        mediaDevices.addEventListener('devicechange', onDeviceChange);
        subscribed = true;
      } catch {
        subscribed = false;
      }
    }
    return () => {
      mountedRef.current = false;
      if (subscribed && mediaDevices && typeof mediaDevices.removeEventListener === 'function') {
        try {
          mediaDevices.removeEventListener('devicechange', onDeviceChange);
        } catch {
          /* The test double may not support removal. */
        }
      }
    };
  }, []);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
    stopMeter();
    stopSpeaking();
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
  const activePersona = getPersona(persona);

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions"><div className="levels" role="group" aria-label="Сложность речи"><button type="button" className="level" aria-pressed={complexity === 'simple'} disabled={status !== 'ready'} onClick={(event) => changeComplexity('simple', event)}>Простой</button><button type="button" className="level" aria-pressed={complexity === 'complex'} disabled={status !== 'ready'} onClick={(event) => changeComplexity('complex', event)}>Сложный</button></div>{messages.length > 0 && <button type="button" className="export" aria-label="Скачать разговор в файл .md" onClick={exportConversation}>Скачать .md</button>}{historyFull && <button type="button" onClick={startNewConversation}>Новый разговор</button>}</div>
    </header>
    <section className="persona-picker" role="group" aria-label="Собеседник">
      {personas.map((item) => <button key={item.id} type="button" className="persona" aria-pressed={persona === item.id} disabled={status !== 'ready'} onClick={(event) => changePersona(item.id, event)}><img src={item.avatar} width="36" height="36" alt="" /><span className="persona-text"><span className="persona-name">{item.name}</span><span className="persona-desc">{item.description}</span></span></button>)}
    </section>
    <section className="conversation" aria-live="polite">
      <div className="current-persona"><img src={activePersona.avatar} width="40" height="40" alt="" /><span className="current-persona-text"><span className="current-persona-name">{activePersona.name}</span><span className="current-persona-desc">{activePersona.description}</span></span></div>
      {messages.length === 0 ? <div className="warmup"><p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>{topicIndex !== null && <div className="topic-card"><p className="topic-label">Вопрос для разминки</p><p className="topic-question" lang="en">{warmupQuestions[topicIndex]}</p></div>}<button type="button" className="topic" aria-label={topicIndex === null ? 'Предложить тему для разминки' : 'Предложить другой вопрос'} onClick={showNextTopic}>{topicIndex === null ? 'Предложить тему' : 'Другой вопрос'}</button></div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="message-head"><div className="label">{message.role === 'buddy' && message.speakerAvatar && <img className="label-avatar" src={message.speakerAvatar} width="20" height="20" alt="" />}{message.role === 'user' ? 'Вы' : (message.speaker ?? 'Buddy')}</div><div className="message-actions"><button type="button" className="copy" aria-label={message.role === 'user' ? 'Скопировать реплику' : `Скопировать ответ ${message.speaker ?? 'Buddy'}`} onClick={(event) => void copyMessage(message.text, index, event)}>{copiedIndex === index ? 'Скопировано' : 'Копировать'}</button>{message.role === 'buddy' && <button type="button" className="speak" aria-pressed={speakingIndex === index} aria-label={speakingIndex === index ? `Остановить озвучивание ответа ${message.speaker ?? 'Buddy'}` : `Озвучить ответ ${message.speaker ?? 'Buddy'}`} disabled={status !== 'ready'} onClick={(event) => { if (event.detail > 0) event.currentTarget.blur(); speakMessage(index, message.text); }}>{speakingIndex === index ? 'Остановить' : 'Озвучить'}</button>}</div></div><p lang="en">{message.text}</p></article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ {activePersona.name}…</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button><div ref={meterRef} className="meter" role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} data-state="idle" data-level="0"><div ref={meterFillRef} className="meter-fill" aria-hidden="true" /></div><span className="mic-picker"><select className="mic" aria-label="Микрофон" value={selectedDeviceId} disabled={status !== 'ready' || audioInputs.length === 0} onPointerDown={() => { pointerSelecting.current = true; }} onKeyDown={() => { pointerSelecting.current = false; }} onBlur={() => { pointerSelecting.current = false; }} onChange={(event) => { const next = event.currentTarget.value; selectedDeviceIdRef.current = next; setSelectedDeviceId(next); if (pointerSelecting.current) { pointerSelecting.current = false; event.currentTarget.blur(); } }}><option value="">По умолчанию</option>{audioInputs.map((input) => <option key={input.id} value={input.id}>{input.label}</option>)}</select></span>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.complexity, failedTurn.persona)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
