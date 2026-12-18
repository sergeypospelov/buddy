'use client';

import { useEffect, useRef, useState } from 'react';

type WordSegment = {
  word: string;
  occurrence: number;
  startMs: number;
  endMs: number;
  reliable: boolean;
};
type Message = {
  role: 'user' | 'buddy';
  text: string;
  audio?: Blob;
  segments?: WordSegment[];
};
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; complexity: SpeechComplexity; persona: CharacterId; retryable: boolean };
type SpeechComplexity = 'simple' | 'advanced';
type CharacterId = 'buddy' | 'barista' | 'teacher';

const characters: Array<{ id: CharacterId; name: string; description: string; avatar: string }> = [
  { id: 'buddy', name: 'Buddy', description: 'Добрый разговорный партнёр', avatar: '/brand/bear.webp' },
  { id: 'barista', name: 'Бариста Майя', description: 'Практикует заказ еды и кофе', avatar: '/brand/barista.svg' },
  { id: 'teacher', name: 'Преподаватель Том', description: 'Предлагает фразы для отработки', avatar: '/brand/teacher.svg' },
];

declare global {
  interface Window {
    buddyClipboard?: {
      writeText: (text: string) => Promise<void>;
      readText: () => Promise<string>;
    };
  }
}

const maxHistoryMessages = 100;
const warmupTopics = [
  'What usually makes you lose track of time?',
  'If you could learn one new skill this month, what would it be?',
  'Tell me about a place that feels completely relaxing.',
  'What food would you choose for a perfect Sunday?',
];

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [suggestedTopic, setSuggestedTopic] = useState<string | null>(null);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicrophone, setSelectedMicrophone] = useState('');
  const [microphoneLevel, setMicrophoneLevel] = useState(0);
  const [speechComplexity, setSpeechComplexity] = useState<SpeechComplexity>('simple');
  const [selectedCharacter, setSelectedCharacter] = useState<CharacterId>('buddy');
  const [draftTranscript, setDraftTranscript] = useState('');
  const [speakingMessageIndex, setSpeakingMessageIndex] = useState<number | null>(null);
  const [mouthOpen, setMouthOpen] = useState(false);
  const [accountToken, setAccountToken] = useState('');
  const [accountName, setAccountName] = useState('');
  const [conversationId, setConversationId] = useState('');
  const [memoryFacts, setMemoryFacts] = useState<Array<{ id: string; text: string }>>([]);
  const [reviewText, setReviewText] = useState('');
  const [statsText, setStatsText] = useState('');
  const [exercisePrompt, setExercisePrompt] = useState('');
  const [exerciseAnswer, setExerciseAnswer] = useState('');
  const [exerciseCategory, setExerciseCategory] = useState('past_tense');
  const [savedConversations, setSavedConversations] = useState<Array<{ id: string; createdAt: string; turns: Array<{ transcript: string; reply: string; audio?: string }> }>>([]);
  const suggestedTopicIndex = useRef(-1);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const audioContext = useRef<AudioContext | null>(null);
  const meterFrame = useRef<number | null>(null);
  const previewToken = useRef(0);
  const previewTimer = useRef<number | null>(null);
  const previewPending = useRef(false);
  const speechUtterance = useRef<SpeechSynthesisUtterance | null>(null);
  const wordAudio = useRef<HTMLAudioElement | null>(null);
  const wordAudioTimer = useRef<number | null>(null);

  const estimateWordSegments = async (text: string, audio: Blob): Promise<WordSegment[]> => {
    const words = text.match(/\p{L}[\p{L}'-]*|\p{N}+/gu) ?? [];
    if (!words.length) return [];
    let durationSeconds = 0;
    try {
      const url = URL.createObjectURL(audio);
      const probe = new Audio(url);
      await new Promise<void>((resolve) => {
        probe.onloadedmetadata = () => resolve();
        probe.onerror = () => resolve();
        probe.load();
      });
      durationSeconds = Number.isFinite(probe.duration) ? probe.duration : 0;
      URL.revokeObjectURL(url);
    } catch {
      durationSeconds = 0;
    }
    if (durationSeconds <= 0) return words.map((word) => ({
      word,
      occurrence: 1,
      startMs: 0,
      endMs: 0,
      reliable: false,
    }));

    const normalized = words.map((word) => word.length).reduce((sum, length) => sum + length + 1, 0);
    let elapsed = 0;
    const occurrenceCounts = new Map<string, number>();
    return words.map((word) => {
      const key = word.toLocaleLowerCase();
      const occurrence = (occurrenceCounts.get(key) ?? 0) + 1;
      occurrenceCounts.set(key, occurrence);
      const weight = word.length + 1;
      const startMs = Math.round(elapsed / normalized * durationSeconds * 1000);
      elapsed += weight;
      const endMs = Math.round(elapsed / normalized * durationSeconds * 1000);
      return { word, occurrence, startMs, endMs, reliable: false };
    });
  };

  const stopWordAudio = () => {
    if (wordAudioTimer.current !== null) window.clearInterval(wordAudioTimer.current);
    wordAudioTimer.current = null;
    if (wordAudio.current) {
      wordAudio.current.pause();
      wordAudio.current = null;
    }
  };

  const playWordSegment = (message: Message, segment: WordSegment) => {
    if (!message.audio) {
      setNotice('Исходная аудиозапись недоступна.');
      return;
    }
    stopWordAudio();
    if (!segment.reliable || segment.endMs <= segment.startMs) {
      const fullAudio = new Audio(URL.createObjectURL(message.audio));
      wordAudio.current = fullAudio;
      void fullAudio.play().catch(() => setNotice('Не удалось воспроизвести запись.'));
      setNotice(`Границы слова «${segment.word}» ненадёжны. Воспроизводится вся реплика.`);
      return;
    }
    const fragment = new Audio(URL.createObjectURL(message.audio));
    wordAudio.current = fragment;
    fragment.addEventListener('loadedmetadata', () => {
      fragment.currentTime = segment.startMs / 1000;
      void fragment.play().catch(() => setNotice('Не удалось воспроизвести фрагмент.'));
    }, { once: true });
    wordAudioTimer.current = window.setInterval(() => {
      if ((fragment.currentTime * 1000) >= segment.endMs) {
        fragment.pause();
        stopWordAudio();
      }
    }, 20);
  };

  const stopSpeaking = () => {
    window.speechSynthesis?.cancel();
    speechUtterance.current = null;
    setMouthOpen(false);
    setSpeakingMessageIndex(null);
  };

  const speakMessage = (index: number, text: string) => {
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      setNotice('Озвучивание недоступно в этом окружении.');
      return;
    }
    if (speakingMessageIndex === index) {
      stopSpeaking();
      return;
    }
    stopSpeaking();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    const englishVoice = window.speechSynthesis.getVoices().find((voice) => voice.lang.toLowerCase().startsWith('en'));
    if (englishVoice) utterance.voice = englishVoice;
    utterance.onboundary = (event) => {
      if (event.name !== 'word') setMouthOpen(true);
      else setMouthOpen(true);
      window.setTimeout(() => setMouthOpen(false), 110);
    };
    utterance.onstart = () => setMouthOpen(false);
    utterance.onpause = () => setMouthOpen(false);
    utterance.onresume = () => setMouthOpen(false);
    utterance.onend = () => {
      setMouthOpen(false);
      setSpeakingMessageIndex((current) => current === index ? null : current);
    };
    utterance.onerror = () => {
      setMouthOpen(false);
      setSpeakingMessageIndex((current) => current === index ? null : current);
    };
    speechUtterance.current = utterance;
    setSpeakingMessageIndex(index);
    window.speechSynthesis.speak(utterance);
  };

  const stopMicrophoneMeter = () => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    meterFrame.current = null;
    void audioContext.current?.close();
    audioContext.current = null;
    setMicrophoneLevel(0);
  };

  const startMicrophoneMeter = (stream: MediaStream) => {
    stopMicrophoneMeter();
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.8;
    context.createMediaStreamSource(stream).connect(analyser);
    audioContext.current = context;

    const samples = new Uint8Array(analyser.fftSize);
    const update = () => {
      const trackEnabled = stream.getAudioTracks().some((track) => track.readyState === 'live' && track.enabled);
      if (!trackEnabled) {
        setMicrophoneLevel(0);
      } else {
        analyser.getByteTimeDomainData(samples);
        let sumSquares = 0;
        for (const sample of samples) {
          const normalized = (sample - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / samples.length);
        setMicrophoneLevel(Math.min(1, rms * 4));
      }
      meterFrame.current = requestAnimationFrame(update);
    };
    void context.resume();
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
    stopMicrophoneMeter();
    previewToken.current += 1;
    if (previewTimer.current !== null) window.clearInterval(previewTimer.current);
    previewTimer.current = null;
    setDraftTranscript('');
    setStatus('ready');
    setNotice(message);
  };

  const previewRecording = async (token: number) => {
    if (previewPending.current || cancelled.current || recorder.current?.state !== 'recording') return;
    if (typeof recorder.current.requestData === 'function') {
      try {
        recorder.current.requestData();
      } catch {
        // Some browser implementations allow stop/finalize without data slicing.
      }
    }
    const audio = new Blob(chunks.current, { type: recorder.current?.mimeType || 'audio/webm' });
    if (!audio.size) return;
    previewPending.current = true;
    const form = new FormData();
    form.append('audio', audio, 'preview.webm');
    try {
      const response = await fetch('/v1/preview', { method: 'POST', body: form });
      if (!response.ok) return;
      const result = await response.json() as { transcript: string };
      if (previewToken.current === token && !cancelled.current && recorder.current?.state === 'recording') {
        setDraftTranscript(result.transcript.trim());
      }
    } catch {
      // Preview transcription is opportunistic; the final turn remains unchanged.
    } finally {
      previewPending.current = false;
    }
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages, complexity: SpeechComplexity = speechComplexity, persona: CharacterId = selectedCharacter) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('complexity', complexity);
    form.append('persona', persona);
    const headers = accountToken ? { 'Authorization': `Bearer ${accountToken}`, 'X-Buddy-Account': accountToken, 'X-Buddy-Conversation': conversationId } : undefined;
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', headers, body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      const savedConversationId = response.headers.get('X-Buddy-Conversation');
      if (savedConversationId) setConversationId(savedConversationId);
      const segments = await estimateWordSegments(result.transcript, audio);
      setMessages((current) => [
        ...current,
        { role: 'user', text: result.transcript, audio, segments },
        { role: 'buddy', text: result.reply },
      ]);
      if (accountToken) void saveMemoryFromText(result.transcript);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], complexity, persona, retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setSuggestedTopic(null);
    suggestedTopicIndex.current = -1;
    setNotice('Новый разговор начат.');
  };

  const suggestTopic = () => {
    const nextIndex = (suggestedTopicIndex.current + 1) % warmupTopics.length;
    suggestedTopicIndex.current = nextIndex;
    setSuggestedTopic(warmupTopics[nextIndex]);
  };

  const copyMessage = async (text: string) => {
    try {
      if (window.buddyClipboard) {
        await window.buddyClipboard.writeText(text);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        textarea.remove();
        if (!copied) throw new Error('clipboard copy failed');
      }
      setNotice('Текст реплики скопирован.');
    } catch {
      setNotice('Не удалось скопировать реплику.');
    }
  };

  const exportConversation = () => {
    if (messages.length === 0) return;
    const markdown = [
      '# Buddy conversation',
      '',
      ...messages.flatMap((message) => [
        `## ${message.role === 'user' ? 'Вы' : 'Buddy'}`,
        '',
        message.text,
        '',
      ]),
    ].join('\n');
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-conversation.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('Разговор экспортирован в Markdown.');
  };

  const login = async (provider: 'google' | 'demo') => {
    try {
      const response = await fetch('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, name: provider === 'google' ? 'Google Learner' : 'Buddy Learner' }),
      });
      if (!response.ok) throw new Error('login failed');
      const result = await response.json() as { account: { name: string }; token: string };
      setAccountToken(result.token);
      setAccountName(result.account.name);
      localStorage.setItem('buddy-account-token', result.token);
      localStorage.setItem('buddy-account-name', result.account.name);
      setNotice('Вход выполнен. Разговоры и память сохраняются на сервере.');
    } catch {
      setNotice('Не удалось войти. Попробуйте снова.');
    }
  };

  const logout = () => {
    setAccountToken('');
    setAccountName('');
    setConversationId('');
    setMemoryFacts([]);
    setReviewText('');
    setStatsText('');
    localStorage.removeItem('buddy-account-token');
    localStorage.removeItem('buddy-account-name');
    setNotice('Вы вышли. Закрытые данные недоступны.');
  };

  const authorizedFetch = (path: string, options: RequestInit = {}) => fetch(path, {
    ...options,
    headers: { 'Authorization': `Bearer ${accountToken}`, 'Content-Type': 'application/json', ...(options.headers ?? {}) },
  });

  const loadMemory = async () => {
    if (!accountToken) return;
    const response = await authorizedFetch('/v1/memory');
    if (!response.ok) return;
    const result = await response.json() as { facts: Array<{ id: string; text: string }> };
    setMemoryFacts(result.facts);
  };

  const saveMemoryFromText = async (text: string) => {
    if (!accountToken) return;
    const lower = text.toLowerCase();
    if (lower.includes('i enjoy') || lower.includes('i like') || lower.includes('i love') || lower.includes('i play') || lower.includes('i learn')) {
      const match = text.match(/(?:i enjoy|i like|i love|i play|i learn)\s+([^.!?]+)/i);
      const fact = match ? match[1].trim() : text;
      await authorizedFetch('/v1/memory/save', { method: 'POST', body: JSON.stringify({ text: fact }) });
      await loadMemory();
    }
  };

  const deleteMemory = async (id: string) => {
    if (!accountToken) return;
    await authorizedFetch('/v1/memory/delete', { method: 'POST', body: JSON.stringify({ id }) });
    await loadMemory();
  };

  const updateMemory = async (id: string, text: string) => {
    if (!accountToken) return;
    await authorizedFetch('/v1/memory/update', { method: 'POST', body: JSON.stringify({ id, text }) });
    await loadMemory();
  };

  const requestReview = async () => {
    if (!accountToken) {
      setReviewText('Войдите в аккаунт, чтобы сохранить и получить разбор.');
      return;
    }
    const texts = messages.filter((message) => message.role === 'user').map((message) => message.text);
    const response = await authorizedFetch('/v1/review', {
      method: 'POST',
      body: JSON.stringify({ conversationId, texts }),
    });
    if (!response.ok) {
      setReviewText('Не удалось получить разбор.');
      return;
    }
    const review = await response.json() as {
      success: string;
      error?: { quote: string; correction: string; explanation: string; category: string };
      criteria: Record<string, string>;
    };
    const errorText = review.error
      ? `Ошибка: «${review.error.quote}» → «${review.error.correction}». ${review.error.explanation}`
      : 'Ошибок по доступным данным не обнаружено.';
    const criteriaText = Object.entries(review.criteria).map(([name, value]) => `${name}: ${value}`).join('\n');
    setReviewText(`Удачная фраза: ${texts[0] ?? 'Недостаточно реплик'}\n${errorText}\n\n${criteriaText}`);
  };

  const loadStats = async () => {
    if (!accountToken) return;
    const response = await authorizedFetch('/v1/stats');
    if (!response.ok) return;
    const result = await response.json() as { words: number; categories: Record<string, number>; per100Words: Record<string, number> };
    setStatsText(Object.entries(result.categories).map(([category, count]) =>
      `${category}: ${count} ошибок, ${result.per100Words[category].toFixed(1)} на 100 слов`,
    ).join('\n') || 'Повторяющихся ошибок пока нет.');
  };

  const startExercise = async (category = 'past_tense') => {
    setExerciseCategory(category);
    setExerciseAnswer('');
    if (!accountToken) {
      setExercisePrompt('Войдите в аккаунт, чтобы начать упражнение.');
      return;
    }
    const response = await authorizedFetch('/v1/exercise', { method: 'POST', body: JSON.stringify({ category }) });
    if (!response.ok) return;
    const result = await response.json() as { prompt: string; feedback: string };
    setExercisePrompt(`${result.prompt}\n${result.feedback}`);
  };

  const submitExerciseAnswer = async () => {
    if (!accountToken) return;
    const response = await authorizedFetch('/v1/exercise', {
      method: 'POST',
      body: JSON.stringify({ category: exerciseCategory, answer: exerciseAnswer }),
    });
    if (!response.ok) return;
    const result = await response.json() as { prompt: string; feedback: string };
    setExercisePrompt(`${result.prompt}\n${result.feedback}`);
  };

  const loadConversations = async () => {
    if (!accountToken) return;
    const response = await authorizedFetch('/v1/conversations');
    if (!response.ok) return;
    const result = await response.json() as { conversations: typeof savedConversations };
    setSavedConversations(result.conversations);
  };

  const deleteConversation = async (id: string) => {
    if (!accountToken) return;
    await authorizedFetch('/v1/conversations/delete', { method: 'POST', body: JSON.stringify({ id }) });
    if (conversationId === id) setConversationId('');
    await loadConversations();
  };

  const restoreConversation = (conversation: typeof savedConversations[number]) => {
    setConversationId(conversation.id);
    setMessages(conversation.turns.flatMap((turn) => {
      let audio: Blob | undefined;
      if (turn.audio) {
        const binary = atob(turn.audio);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        audio = new Blob([bytes], { type: 'audio/webm' });
      }
      return [
        { role: 'user' as const, text: turn.transcript, audio },
        { role: 'buddy' as const, text: turn.reply },
      ];
    }));
    setNotice('Разговор восстановлен с сервера.');
  };

  const refreshMicrophones = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter((device) => device.kind === 'audioinput');
      setMicrophones(audioInputs);
      setSelectedMicrophone((current) => {
        if (current && audioInputs.some((device) => device.deviceId === current)) return current;
        const defaultDevice = audioInputs.find((device) => device.deviceId === 'default');
        return defaultDevice?.deviceId ?? audioInputs[0]?.deviceId ?? '';
      });
    } catch {
      setMicrophones([]);
    }
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    stopWordAudio();
    stopSpeaking();
    const token = ++sessionToken.current;
    cancelled.current = false;
    previewToken.current += 1;
    const previewSession = previewToken.current;
    setDraftTranscript('');
    pendingStart.current = { token, fromSpace };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: selectedMicrophone ? { deviceId: { exact: selectedMicrophone } } : true,
        video: false,
      });
      await refreshMicrophones();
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
        stopMicrophoneMeter();
        if (previewTimer.current !== null) window.clearInterval(previewTimer.current);
        previewTimer.current = null;
        setDraftTranscript('');
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      previewTimer.current = window.setInterval(() => void previewRecording(previewSession), 900);
      startMicrophoneMeter(stream);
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
    if (typeof navigator.mediaDevices?.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', refreshMicrophones);
    }
    return () => {
      if (typeof navigator.mediaDevices?.removeEventListener === 'function') {
        navigator.mediaDevices.removeEventListener('devicechange', refreshMicrophones);
      }
      stopMicrophoneMeter();
    };
  }, []);

  useEffect(() => {
    if (accountToken) void loadMemory();
  }, [accountToken]);

  useEffect(() => {
    const token = localStorage.getItem('buddy-account-token');
    const name = localStorage.getItem('buddy-account-name');
    if (token) {
      setAccountToken(token);
      if (name) setAccountName(name);
    }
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

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      {messages.length > 0 && <button className="export-button" onClick={exportConversation}>Экспорт .md</button>}
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <div className="account-bar">
      {accountToken ? <>
        <span>{accountName}</span>
        <small>В аккаунте сохраняются аудиозаписи реплик, транскрипты и ответы Buddy.</small>
        <button onClick={logout}>Выйти</button>
      </> : <>
        <button onClick={() => void login('google')}>Войти через Google</button>
        <button onClick={() => void login('demo')}>Войти как демо-пользователь</button>
      </>}
    </div>
    {accountToken && <div className="account-tools">
      <button onClick={() => void requestReview()}>Разбор разговора</button>
      <button onClick={() => void loadStats()}>Статистика ошибок</button>
      <button onClick={() => void startExercise()}>Упражнение по трудности</button>
      <button onClick={() => void loadConversations()}>Мои разговоры</button>
      {reviewText && <pre>{reviewText}</pre>}
      {statsText && <pre>{statsText}</pre>}
      {exercisePrompt && <pre>{exercisePrompt}</pre>}
      {exercisePrompt && <div className="exercise-answer">
        <input
          value={exerciseAnswer}
          onChange={(event) => setExerciseAnswer(event.target.value)}
          placeholder="Ответьте на упражнение..."
          aria-label="Ответ на упражнение"
        />
        <button onClick={() => void submitExerciseAnswer()}>Отправить ответ</button>
      </div>}
      {savedConversations.length > 0 && <details>
        <summary>Сохранённые разговоры</summary>
        {savedConversations.map((conversation) => <div className="saved-conversation" key={conversation.id}>
          <span>{conversation.turns.length} реплик • {new Date(conversation.createdAt).toLocaleString()}</span>
          <button onClick={() => restoreConversation(conversation)}>Продолжить</button>
          <button onClick={() => void deleteConversation(conversation.id)}>Удалить</button>
          {conversation.turns.map((turn, turnIndex) => turn.audio && <div className="saved-audio" key={`${conversation.id}-${turnIndex}`}>
            <span>Запись реплики {turnIndex + 1}</span>
            <audio controls src={`data:audio/webm;base64,${turn.audio}`} />
          </div>)}
        </div>)}
      </details>}
      <details>
        <summary>Память аккаунта</summary>
        {memoryFacts.length === 0 ? <p>Запомненных фактов нет.</p> : memoryFacts.map((fact) => <div className="memory-fact" key={fact.id}>
          <input value={fact.text} onChange={(event) => setMemoryFacts((current) => current.map((item) => item.id === fact.id ? { ...item, text: event.target.value } : item))} />
          <button onClick={() => void updateMemory(fact.id, fact.text)}>Исправить</button>
          <button onClick={() => void deleteMemory(fact.id)}>Удалить</button>
        </div>)}
      </details>
    </div>}
    <div className="character-picker" aria-label="Собеседник">
      {characters.map((character) => <button
        key={character.id}
        className={selectedCharacter === character.id ? 'character active' : 'character'}
        aria-pressed={selectedCharacter === character.id}
        onClick={() => setSelectedCharacter(character.id)}
      >
        <img src={character.avatar} width="44" height="44" alt="" />
        <span><strong>{character.name}</strong><small>{character.description}</small></span>
      </button>)}
    </div>
    <div className="selected-character">
      <div
        className={`selected-avatar${mouthOpen ? ' mouth-open' : ''}`}
        role="img"
        aria-label={`Аватар ${characters.find((character) => character.id === selectedCharacter)?.name}: рот ${mouthOpen ? 'открыт' : 'закрыт'}`}
      >
        <img src={characters.find((character) => character.id === selectedCharacter)?.avatar} width="36" height="36" alt="" />
        <span className="avatar-mouth" />
      </div>
      <span>{characters.find((character) => character.id === selectedCharacter)?.name}</span>
    </div>
    {messages.length > 0 && <div className="complexity-picker" aria-label="Сложность речи">
      <span>Сложность</span>
      <button
        className={speechComplexity === 'simple' ? 'active' : ''}
        aria-pressed={speechComplexity === 'simple'}
        onClick={() => setSpeechComplexity('simple')}
      >Простая</button>
      <button
        className={speechComplexity === 'advanced' ? 'active' : ''}
        aria-pressed={speechComplexity === 'advanced'}
        onClick={() => setSpeechComplexity('advanced')}
      >Сложная</button>
    </div>}
    {microphones.length > 0 && <div className="microphone-picker">
      <label htmlFor="microphone">Микрофон</label>
      <select
        id="microphone"
        value={selectedMicrophone}
        onChange={(event) => setSelectedMicrophone(event.target.value)}
        disabled={status === 'recording' || status === 'waiting'}
      >
        {microphones.map((device) => <option key={device.deviceId} value={device.deviceId}>
          {device.label || `Микрофон ${device.deviceId.slice(0, 6)}`}
        </option>)}
      </select>
      {status === 'recording' && <div
        className="microphone-level"
        role="meter"
        aria-label="Уровень микрофона"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(microphoneLevel * 100)}
      >
        <span style={{ width: `${microphoneLevel * 100}%` }} />
      </div>}
    </div>}
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        {suggestedTopic ? <div className="topic-card">
          <span>Вопрос для разминки</span>
          <p lang="en">{suggestedTopic}</p>
          <button className="topic-action" onClick={suggestTopic}>Другой вопрос</button>
        </div> : <button className="topic-action" onClick={suggestTopic}>Предложить тему</button>}
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="message-header">
          <div className="label">
            {message.role === 'user' ? 'Вы' : (characters.find((character) => character.id === selectedCharacter)?.name ?? 'Buddy')}
          </div>
          {message.role === 'buddy' && <button
            className="speech-button"
            aria-label={speakingMessageIndex === index ? 'Остановить озвучивание ответа' : 'Озвучить ответ Buddy'}
            onClick={() => speakMessage(index, message.text)}
          >
            {speakingMessageIndex === index ? 'Остановить' : 'Озвучить'}
          </button>}
          <button
            className="copy-button"
            aria-label={message.role === 'user' ? 'Скопировать реплику пользователя' : 'Скопировать ответ Buddy'}
            onClick={() => void copyMessage(message.text)}
          >
            Копировать
          </button>
        </div>
        <p lang="en">{message.text}</p>
        {message.role === 'user' && message.segments && message.segments.length > 0 && <div className="word-segments" aria-label="Замечания по словам">
          {message.segments.map((segment, segmentIndex) => <button
            key={`${segment.word}-${segment.occurrence}-${segmentIndex}`}
            className="word-marker"
            title={segment.reliable
              ? `${segment.startMs}–${segment.endMs} мс`
              : `Примерные границы ${segment.startMs}–${segment.endMs} мс; будет воспроизведена вся реплика`}
            onClick={() => playWordSegment(message, segment)}
          >
            {segment.word}{segment.occurrence > 1 ? ` [${segment.occurrence}]` : ''}
            {!segment.reliable && <span aria-label="границы слова неуверены">?</span>}
          </button>)}
        </div>}
      </article>)}
      {status === 'recording' && draftTranscript && <article className="message user draft" aria-live="polite">
        <div className="label">Черновик</div>
        <p lang="en">{draftTranscript}</p>
      </article>}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.complexity, failedTurn.persona)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
