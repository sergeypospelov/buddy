'use client';

import { useEffect, useRef, useState } from 'react';
import { CHARACTERS, DEFAULT_CHARACTER, characterById, type CharacterId } from './characters';

type Message = { role: 'user' | 'buddy'; text: string; character?: CharacterId };
type Status = 'ready' | 'recording' | 'waiting';
type Difficulty = 'simple' | 'complex';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type AudioInputDevice = { deviceId: string; label: string };
type MeterResources = {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  timer: ReturnType<typeof setInterval>;
};
type ReviewStrength = { quote: string; explanation: string };
type ReviewError = { quote: string; correction: string; explanation: string };
type ReviewCriterion = { id: string; label: string; score: number | null; example?: string; explanation?: string };
type ReviewResult = { summary: string; strengths: ReviewStrength[]; errors: ReviewError[]; criteria?: ReviewCriterion[] };
type ExerciseResult = { title: string; prompt: string; targetCategory: string; hint: string };
type ExerciseFeedback = { feedback: string; passed: boolean; suggestion?: string };

const maxHistoryMessages = 100;

function buildConversationMarkdown(messages: Message[]): string {
  const lines = ['# Разговор с Buddy'];
  for (const message of messages) {
    const author = message.role === 'user' ? 'Вы' : 'Buddy';
    lines.push(`## ${author}\n\n${message.text}`);
  }
  return `${lines.join('\n\n')}\n`;
}

function exportFilename(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `buddy-conversation-${stamp}.md`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to a hidden textarea below.
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [character, setCharacter] = useState<CharacterId>(DEFAULT_CHARACTER);
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [suggestedTopic, setSuggestedTopic] = useState<string | null>(null);
  const [topicExclusions, setTopicExclusions] = useState<string[]>([]);
  const [topicLoading, setTopicLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [micDevices, setMicDevices] = useState<AudioInputDevice[]>([]);
  const [selectedMicId, setSelectedMicId] = useState('');
  const [speakingKey, setSpeakingKey] = useState<string | null>(null);
  const [speechLoadingKey, setSpeechLoadingKey] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [exercise, setExercise] = useState<ExerciseResult | null>(null);
  const [exerciseAnswer, setExerciseAnswer] = useState('');
  const [exerciseFeedback, setExerciseFeedback] = useState<ExerciseFeedback | null>(null);
  const [exerciseLoading, setExerciseLoading] = useState(false);
  const exerciseToken = useRef(0);
  const reviewToken = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speechAudio = useRef<HTMLAudioElement | null>(null);
  const speechUrl = useRef<string | null>(null);
  const speechAbort = useRef<AbortController | null>(null);
  const speechToken = useRef(0);
  const meter = useRef<MeterResources | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const activeMicId = micDevices.some((device) => device.deviceId === selectedMicId)
    ? selectedMicId
    : (micDevices[0]?.deviceId ?? '');

  const refreshMicrophones = async () => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.enumerateDevices) return;
    try {
      const inputs = (await mediaDevices.enumerateDevices()).filter((device) => device.kind === 'audioinput' && device.deviceId);
      const physical = inputs.filter((device) => device.deviceId !== 'default' && device.deviceId !== 'communications');
      const chosen = physical.length > 0 ? physical : inputs;
      const seen = new Set<string>();
      const next: AudioInputDevice[] = [];
      for (const device of chosen) {
        if (seen.has(device.deviceId)) continue;
        seen.add(device.deviceId);
        next.push({
          deviceId: device.deviceId,
          label: device.label.trim() || `Микрофон ${next.length + 1}`,
        });
      }
      setMicDevices(next);
    } catch {
      // Keep the previous device list if enumeration fails.
    }
  };

  const stopMicMeter = () => {
    const active = meter.current;
    meter.current = null;
    if (active) {
      clearInterval(active.timer);
      try {
        active.source.disconnect();
      } catch {
        // The node may already be disconnected while the context closes.
      }
      void active.context.close().catch(() => undefined);
    }
    setMicLevel(0);
  };

  const startMicMeter = (stream: MediaStream) => {
    stopMicMeter();
    const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;
    try {
      const context = new AudioCtor();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.4;
      source.connect(analyser);
      void context.resume().catch(() => undefined);
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        const tracks = stream.getAudioTracks();
        const hasLiveInput = tracks.some((track) => track.readyState === 'live' && !track.muted && track.enabled);
        if (!hasLiveInput) {
          setMicLevel(0);
          return;
        }
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (let index = 0; index < samples.length; index += 1) {
          sum += samples[index] * samples[index];
        }
        const rms = Math.sqrt(sum / samples.length);
        const level = rms < 0.004 ? 0 : Math.min(100, Math.round(Math.sqrt(rms) * 110));
        setMicLevel(level);
      }, 50);
      meter.current = { context, source, analyser, timer };
    } catch {
      setMicLevel(0);
    }
  };

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    const activeRecorder = recorder.current;
    stopMicMeter();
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
    form.append('difficulty', difficulty);
    form.append('character', character);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      reviewToken.current += 1;
      exerciseToken.current += 1;
      setExercise(null);
      setExerciseAnswer('');
      setExerciseFeedback(null);
      setExerciseLoading(false);
      setReview(null);
      setReviewLoading(false);
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply, character }]);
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

  const copyMessage = async (key: string, text: string) => {
    const copied = await copyToClipboard(text);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    if (!copied) {
      setCopiedKey(null);
      setNotice('Не удалось скопировать реплику. Попробуйте ещё раз.');
      return;
    }
    setCopiedKey(key);
    setNotice('Реплика скопирована.');
    copyTimer.current = setTimeout(() => setCopiedKey(null), 2000);
  };

  const releaseSpeechAudio = () => {
    const audio = speechAudio.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
      audio.removeAttribute('src');
      audio.load();
    }
    if (speechUrl.current) {
      URL.revokeObjectURL(speechUrl.current);
      speechUrl.current = null;
    }
  };

  const haltSpeech = () => {
    speechToken.current += 1;
    speechAbort.current?.abort();
    speechAbort.current = null;
    releaseSpeechAudio();
    setSpeakingKey(null);
    setSpeechLoadingKey(null);
  };

  const handleSpeechEnded = () => {
    if (!speechUrl.current) return;
    releaseSpeechAudio();
    setSpeakingKey(null);
    setSpeechLoadingKey(null);
  };

  const handleSpeechError = () => {
    if (!speechUrl.current) return;
    speechToken.current += 1;
    speechAbort.current?.abort();
    speechAbort.current = null;
    releaseSpeechAudio();
    setSpeakingKey(null);
    setSpeechLoadingKey(null);
    setNotice('Не удалось озвучить реплику. Попробуйте ещё раз.');
  };

  const speakMessage = async (key: string, text: string) => {
    if (speakingKey === key || speechLoadingKey === key) {
      haltSpeech();
      return;
    }
    haltSpeech();
    const token = ++speechToken.current;
    const controller = new AbortController();
    speechAbort.current = controller;
    setSpeechLoadingKey(key);
    try {
      const response = await fetch('/v1/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('speech failure');
      const blob = await response.blob();
      if (!blob.size) throw new Error('empty speech');
      if (speechToken.current !== token) return;
      const url = URL.createObjectURL(blob);
      speechUrl.current = url;
      speechAbort.current = null;
      const audio = speechAudio.current;
      if (!audio) throw new Error('missing audio element');
      audio.src = url;
      audio.currentTime = 0;
      await audio.play();
      if (speechToken.current !== token) return;
      setSpeakingKey(key);
      setSpeechLoadingKey(null);
    } catch (error) {
      if (speechToken.current !== token || controller.signal.aborted) return;
      speechAbort.current = null;
      releaseSpeechAudio();
      setSpeakingKey(null);
      setSpeechLoadingKey(null);
      setNotice('Не удалось озвучить реплику. Попробуйте ещё раз.');
    }
  };

  useEffect(() => {
    void refreshMicrophones();
    const mediaDevices = navigator.mediaDevices;
    const handleDeviceChange = () => {
      void refreshMicrophones();
    };
    mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);
    return () => mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange);
  }, []);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
    exerciseToken.current += 1;
    speechToken.current += 1;
    speechAbort.current?.abort();
    speechAbort.current = null;
    const speech = speechAudio.current;
    if (speech) {
      speech.pause();
      speech.currentTime = 0;
      speech.removeAttribute('src');
      speech.load();
    }
    if (speechUrl.current) {
      URL.revokeObjectURL(speechUrl.current);
      speechUrl.current = null;
    }
    const active = meter.current;
    meter.current = null;
    if (active) {
      clearInterval(active.timer);
      try {
        active.source.disconnect();
      } catch {
        // Ignore teardown after the audio graph is already closed.
      }
      void active.context.close().catch(() => undefined);
    }
  }, []);

  const requestTopic = async () => {
    if (topicLoading || status !== 'ready') return;
    setTopicLoading(true);
    const exclude = suggestedTopic && !topicExclusions.includes(suggestedTopic)
      ? [...topicExclusions, suggestedTopic]
      : topicExclusions;
    try {
      const response = await fetch('/v1/topics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exclude }),
      });
      if (!response.ok) throw new Error('topic failure');
      const result = await response.json() as { question: string };
      setSuggestedTopic(result.question);
      setTopicExclusions(exclude);
      setNotice('Тема для разминки готова.');
    } catch {
      setNotice('Не удалось предложить тему. Попробуйте ещё раз или начните говорить со своей темы.');
    } finally {
      setTopicLoading(false);
    }
  };

  const requestReview = async () => {
    if (reviewLoading || status !== 'ready' || messages.length === 0) return;
    const token = ++reviewToken.current;
    setReviewLoading(true);
    try {
      const history = messages.map(({ role, text }) => ({ role, text }));
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history }),
      });
      if (!response.ok) throw new Error('review failure');
      const result = await response.json() as ReviewResult;
      if (!result || typeof result.summary !== 'string' || !Array.isArray(result.strengths) || !Array.isArray(result.errors)) {
        throw new Error('invalid review');
      }
      if (reviewToken.current !== token) return;
      setReview({ summary: result.summary, strengths: result.strengths, errors: result.errors, criteria: Array.isArray(result.criteria) ? result.criteria : [] });
      setNotice('Разбор разговора готов.');
    } catch {
      if (reviewToken.current !== token) return;
      setNotice('Не удалось получить разбор. Попробуйте ещё раз.');
    } finally {
      if (reviewToken.current === token) setReviewLoading(false);
    }
  };

  const startExercise = async (item: ReviewError) => {
    if (exerciseLoading) return;
    const token = ++exerciseToken.current;
    setExerciseLoading(true);
    try {
      const history = messages.map(({ role, text }) => ({ role, text }));
      const response = await fetch('/v1/exercises', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history, error: item }),
      });
      if (!response.ok) throw new Error('exercise failure');
      const result = await response.json() as ExerciseResult;
      if (!result.title || !result.prompt || !result.targetCategory) throw new Error('invalid exercise');
      if (exerciseToken.current !== token) return;
      setExercise(result);
      setExerciseAnswer('');
      setExerciseFeedback(null);
      setNotice('Упражнение готово.');
    } catch {
      if (exerciseToken.current !== token) return;
      setNotice('Не удалось начать упражнение. Попробуйте ещё раз.');
    } finally {
      if (exerciseToken.current === token) setExerciseLoading(false);
    }
  };

  const sendExerciseAnswer = async () => {
    if (!exercise || exerciseLoading) return;
    const answer = exerciseAnswer.trim();
    if (!answer) { setNotice('Напишите ответ для упражнения.'); return; }
    const token = ++exerciseToken.current;
    setExerciseLoading(true);
    try {
      const response = await fetch('/v1/exercises/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exercise, answer }),
      });
      if (!response.ok) throw new Error('feedback failure');
      const result = await response.json() as ExerciseFeedback;
      if (!result.feedback) throw new Error('invalid feedback');
      if (exerciseToken.current !== token) return;
      setExerciseFeedback(result);
      setNotice(result.passed ? 'Упражнение выполнено.' : 'Попробуйте ещё раз.');
    } catch {
      if (exerciseToken.current !== token) return;
      setNotice('Не удалось проверить ответ. Попробуйте ещё раз.');
    } finally {
      if (exerciseToken.current === token) setExerciseLoading(false);
    }
  };

  const startNewConversation = () => {
    haltSpeech();
    reviewToken.current += 1;
    exerciseToken.current += 1;
    setExercise(null);
    setExerciseAnswer('');
    setExerciseFeedback(null);
    setExerciseLoading(false);
    setReview(null);
    setReviewLoading(false);
    setMessages([]);
    setFailedTurn(null);
    setSuggestedTopic(null);
    setTopicExclusions([]);
    setNotice('Новый разговор начат.');
  };

  const exportConversation = () => {
    if (messages.length === 0) return;
    const blob = new Blob([buildConversationMarkdown(messages)], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = exportFilename();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('Разговор сохранён в файл Markdown.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    haltSpeech();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const audioConstraints: MediaTrackConstraints | true = activeMicId
        ? { deviceId: { exact: activeMicId } }
        : true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      void refreshMicrophones();
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stopMicMeter();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stopMicMeter();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      startMicMeter(stream);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      stopMicMeter();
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
  const activeCharacter = characterById(character);
  const meterActive = status === 'recording';
  const displayedMicLevel = meterActive ? micLevel : 0;
  const micLevelText = !meterActive ? 'Неактивен' : displayedMicLevel === 0 ? 'Тишина' : `${displayedMicLevel}%`;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions">
        <label className="select-control"><span>Сложность речи</span><select aria-label="Сложность речи" value={difficulty} onChange={(event) => setDifficulty(event.target.value === 'complex' ? 'complex' : 'simple')} disabled={status !== 'ready'}><option value="simple">Простая</option><option value="complex">Сложная</option></select></label>
        {messages.length > 0 && <button type="button" className="secondary" onClick={exportConversation}>Скачать разговор (.md)</button>}
        {(messages.length > 0 || historyFull) && <button type="button" className="secondary" onClick={startNewConversation} disabled={status !== 'ready'}>Новый разговор</button>}
      </div>
    </header>
    <section className="character-picker" aria-label="Собеседник">
      <div className="character-picker-head">Собеседник: <strong>{activeCharacter.name}</strong> · {activeCharacter.role}</div>
      <div className="character-list" role="radiogroup" aria-label="Выбор собеседника">
        {CHARACTERS.map((item) => {
          const selected = item.id === character;
          return <button key={item.id} type="button" role="radio" aria-checked={selected} className={`character-card${selected ? ' selected' : ''}`} onClick={() => setCharacter(item.id)} disabled={status !== 'ready'}>
            <img src={item.avatar} alt={`Аватар: ${item.name}`} width={44} height={44} />
            <span className="character-manual">
              <span className="character-name"><strong>{item.name}</strong> <span className="character-role">{item.role}</span></span>
              <span className="character-description">{item.description}</span>
            </span>
          </button>;
        })}
      </div>
    </section>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        <div className="topic-suggestion">
          {suggestedTopic && <p className="topic-question" lang="en">{suggestedTopic}</p>}
          <button type="button" className="secondary" onClick={() => void requestTopic()} disabled={topicLoading || status !== 'ready'}>{topicLoading ? 'Подбираем тему…' : suggestedTopic ? 'Другая тема' : 'Предложить тему'}</button>
          <small>Можно говорить на свою тему — выбирать предложенную не обязательно.</small>
        </div>
      </div> : messages.map((message, index) => {
        const messageKey = `${message.role}-${index}`;
        const speaker = message.role === 'buddy' ? characterById(message.character) : null;
        return <article className={`message ${message.role}`} key={messageKey}>
          <div className="message-head">
            <div className="message-author">
              {speaker && <img className="message-avatar" src={speaker.avatar} alt="" width={26} height={26} />}
              <div className="label">{speaker ? `${speaker.name} · ${speaker.role}` : 'Вы'}</div>
            </div>
            <div className="message-actions">
              {message.role === 'buddy' && <button type="button" className="ghost" aria-label={speakingKey === messageKey ? 'Остановить озвучивание' : 'Озвучить реплику'} aria-pressed={speakingKey === messageKey} onClick={() => void speakMessage(messageKey, message.text)} disabled={status !== 'ready'}>{speechLoadingKey === messageKey ? 'Загрузка…' : speakingKey === messageKey ? 'Остановить' : 'Озвучить'}</button>}
              <button type="button" className="ghost" aria-label="Скопировать реплику" onClick={() => void copyMessage(messageKey, message.text)}>{copiedKey === messageKey ? 'Скопировано' : 'Копировать'}</button>
            </div>
          </div>
          <p lang="en">{message.text}</p>
        </article>;
      })}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    {(messages.length > 0 || review) && <section className="review-section" aria-label="Разбор разговора">
      {messages.length > 0 && <button type="button" className="secondary review-trigger" onClick={() => void requestReview()} disabled={status !== 'ready' || reviewLoading}>{reviewLoading ? 'Готовим разбор…' : 'Итоговый разбор'}</button>}
      {review && <div className="review-panel">
        <h2>Итоговый разбор</h2>
        {review.summary && <p className="review-summary">{review.summary}</p>}
        <h3>Что получилось</h3>
        {review.strengths.length === 0 ? <p className="review-empty">Удачных фраз для разбора пока нет.</p> : <div className="review-list">
          {review.strengths.map((strength, index) => <article className="review-strength" key={`strength-${index}`}>
            <div className="review-field">Удачная фраза</div>
            <p className="review-quote" lang="en">{strength.quote}</p>
            <div className="review-field">Что получилось</div>
            <p className="review-explanation">{strength.explanation}</p>
          </article>)}
        </div>}
        <h3>Ошибки и исправления</h3>
        {review.errors.length === 0 ? <p className="review-no-errors">Ошибок не найдено.</p> : <div className="review-list">
          {review.errors.map((item, index) => <article className="review-error" key={`error-${index}`}>
            <div className="review-field">Исходная фраза</div>
            <p className="review-quote" lang="en">{item.quote}</p>
            <div className="review-field">Исправление</div>
            <p className="review-correction" lang="en">{item.correction}</p>
            <div className="review-field">Объяснение</div>
            <p className="review-explanation">{item.explanation}</p>
            <button type="button" className="secondary exercise-trigger" onClick={() => void startExercise(item)} disabled={status !== 'ready' || exerciseLoading}>Упражнение</button>
          </article>)}
        </div>}
        {review.criteria && review.criteria.length > 0 && <>
          <h3>Критерии речи</h3>
          <div className="criteria-list">
            {review.criteria.map((criterion) => <article className="criterion-card" key={criterion.id}>
              <div className="criterion-head"><strong>{criterion.label}</strong><span>{criterion.score === null || criterion.score === undefined ? 'Недостаточно данных' : `${criterion.score} / 5`}</span></div>
              {criterion.score !== null && criterion.score !== undefined && <>
                {criterion.example && <><div className="review-field">Пример</div><p className="review-quote" lang="en">{criterion.example}</p></>}
                {criterion.explanation && <><div className="review-field">Объяснение</div><p className="review-explanation">{criterion.explanation}</p></>}
              </>}
            </article>)}
          </div>
        </>}
      </div>}
    </section>}
    {exercise && <section className="exercise-panel" aria-label="Упражнение по замечанию">
      <h2>{exercise.title}</h2>
      <p className="exercise-prompt" lang="en">{exercise.prompt}</p>
      {exercise.hint && <p className="exercise-hint">Подсказка: {exercise.hint}</p>}
      <label className="exercise-answer"><span>Ваш ответ</span><textarea value={exerciseAnswer} onChange={(event) => setExerciseAnswer(event.target.value)} disabled={exerciseLoading || status !== 'ready'} rows={3} /></label>
      <button type="button" className="secondary" onClick={() => void sendExerciseAnswer()} disabled={exerciseLoading || status !== 'ready' || !exerciseAnswer.trim()}>{exerciseLoading ? 'Проверяем…' : 'Отправить ответ'}</button>
      {exerciseFeedback && <div className={`exercise-feedback${exerciseFeedback.passed ? ' passed' : ''}`}><strong>{exerciseFeedback.passed ? 'Готово' : 'Нужна повторная попытка'}</strong><p>{exerciseFeedback.feedback}</p>{exerciseFeedback.suggestion && <p>{exerciseFeedback.suggestion}</p>}</div>}
    </section>}
    <audio ref={speechAudio} hidden onEnded={handleSpeechEnded} onError={handleSpeechError} />
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<div className="mic-meter" data-active={meterActive ? 'true' : 'false'}><div role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={displayedMicLevel} aria-valuetext={micLevelText} className="meter-track" data-active={meterActive ? 'true' : 'false'}><div className="meter-fill" style={{ width: `${displayedMicLevel}%` }} /></div><span className="meter-label">{micLevelText}</span></div><label className="select-control"><span>Микрофон</span><select aria-label="Микрофон" value={activeMicId || 'default'} onChange={(event) => { if (event.target.value !== 'default') setSelectedMicId(event.target.value); }} disabled={status !== 'ready'}>{micDevices.length === 0 ? <option value="default">По умолчанию</option> : micDevices.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label}</option>)}</select></label><span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
