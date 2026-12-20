'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';

type Word = { text: string; startMs: number; endMs: number };
type Message = {
  role: 'user' | 'buddy';
  text: string;
  speaker?: string;
  words?: Word[];
  uncertain?: boolean;
  audio?: Blob;
  hasAudio?: boolean;
  audioUrl?: string;
};
type Status = 'ready' | 'recording' | 'waiting';
type Level = 'simple' | 'advanced';
type Persona = 'teacher' | 'barista';
type Settings = { persona: Persona; level: Level; memory: boolean; voice: boolean };
type User = { id: string; email: string; name: string; picture?: string; settings: Settings };
type Fact = { id: string; text: string };
type ConversationSummary = { id: string; title: string; persona: Persona; updatedAt: string; messageCount: number };
type ReviewNote = { quote: string; explanation: string };
type Correction = {
  messageIndex: number; quote: string; correction: string; explanation: string;
  category: string; word?: string; startMs?: number; endMs?: number; uncertain?: boolean;
};
type Score = { criterion: string; value: number | null; evidence?: string; explanation?: string };
type Review = { praise: ReviewNote[]; corrections: Correction[]; scores: Score[] };
type CategoryStat = {
  category: string; count: number; per100Words: number;
  sources: { conversationId: string; title: string; messageIndex: number; quote: string }[];
};
type Stats = { conversations: number; totalWords: number; categories: CategoryStat[] };
type Practice = { category: string; exercise: string; answer: string; feedback: string };
type FailedTurn = {
  audio: Blob; history: Message[]; level: Level; persona: Persona; retryable: boolean;
  transcript?: string; words?: Word[]; uncertain?: boolean;
};

const maxHistoryMessages = 100;
const personas: Record<Persona, { name: string; role: string; avatar: string; description: string }> = {
  teacher: {
    name: 'Emma',
    role: 'преподаватель',
    avatar: '🧑‍🏫',
    description: 'Терпеливая преподавательница: простые вопросы и доброжелательная поддержка.',
  },
  barista: {
    name: 'Marco',
    role: 'бариста',
    avatar: '☕',
    description: 'Весёлый бариста в маленьком кафе: заказы, напитки и лёгкая светская беседа.',
  },
};
const defaultSettings: Settings = { persona: 'teacher', level: 'simple', memory: false, voice: false };
const criteriaNames: Record<string, string> = {
  grammar: 'Грамматика', tense: 'Согласованность времён', vocabulary: 'Словарный запас', cohesion: 'Связность речи',
};
type PersonaProfile = { name: string; role: string; avatar: string; description: string };
const personaList = Object.values(personas) as PersonaProfile[];

function personaForSpeaker(speaker: string | undefined, fallback: PersonaProfile): PersonaProfile {
  return speaker ? personaList.find((profile) => profile.name === speaker) ?? fallback : fallback;
}

class TurnRequestError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string) {
    super(`turn request failed: ${status}`);
    this.status = status;
    this.code = code;
  }
}

function defaultTitle(messages: Message[]): string {
  const first = messages.find((message) => message.role === 'user')?.text.trim();
  if (!first) return 'Разговор';
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [topic, setTopic] = useState('');
  const [topicPending, setTopicPending] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [draft, setDraft] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [selectedMic, setSelectedMic] = useState('');
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [speakingIndex, setSpeakingIndex] = useState(-1);
  const [mouth, setMouth] = useState(0);

  const [token, setToken] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const [authProviders, setAuthProviders] = useState({ google: false, dev: false });
  const [loginOpen, setLoginOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState('');
  const [conversationsOpen, setConversationsOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);

  const [memories, setMemories] = useState<Fact[]>([]);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState<Record<string, string>>({});

  const [review, setReview] = useState<Review | null>(null);
  const [reviewPending, setReviewPending] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);

  const [stats, setStats] = useState<Stats | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [practice, setPractice] = useState<Practice | null>(null);
  const [practicePending, setPracticePending] = useState(false);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const stream = useRef<MediaStream | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const animationFrame = useRef(0);
  const previewTimer = useRef(0);
  const previewSequence = useRef(0);
  const speech = useRef<SpeechSynthesisUtterance | null>(null);
  const mouthTimer = useRef(0);
  const autoSpeakTimer = useRef(0);
  const boundarySeen = useRef(false);
  const tokenRef = useRef('');
  const authEpoch = useRef(0);
  const conversationEpoch = useRef(0);
  const savedMessageCount = useRef(0);
  const settingsRef = useRef<Settings>(defaultSettings);
  const settingsQueue = useRef<Promise<void>>(Promise.resolve());
  const audioUrls = useRef<Map<Blob, string>>(new Map());
  const playback = useRef<HTMLAudioElement | null>(null);

  const persona = personas[settings.persona];
  settingsRef.current = settings;

  useEffect(() => { tokenRef.current = token; }, [token]);

  useEffect(() => {
    const storedSettings = localStorage.getItem('buddy_settings');
    if (storedSettings) {
      try {
        setSettings({ ...defaultSettings, ...JSON.parse(storedSettings) as Settings });
      } catch { /* keep defaults */ }
    }
    setSelectedMic(localStorage.getItem('buddy_mic') ?? '');
    const storedToken = localStorage.getItem('buddy_token') ?? '';
    tokenRef.current = storedToken;
    setToken(storedToken);
    setHydrated(true);
  }, []);

  const api = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (tokenRef.current) headers.set('Authorization', `Bearer ${tokenRef.current}`);
    return fetch(path, { ...init, headers, credentials: 'include' });
  };

  const apiJSON = async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await api(path, init);
    if (!response.ok) throw new Error(`request failed: ${response.status}`);
    return response.json() as Promise<T>;
  };

  const applyUser = (next: User) => {
    setUser(next);
    settingsRef.current = next.settings;
    setSettings(next.settings);
    localStorage.setItem('buddy_settings', JSON.stringify(next.settings));
  };

  const loadMe = async () => {
    const epoch = authEpoch.current;
    try {
      let response = await api('/v1/me');
      if (epoch !== authEpoch.current) return false;
      if (response.status === 401 && tokenRef.current) {
        // A stale bearer token must not shadow a valid same-origin cookie.
        tokenRef.current = '';
        setToken('');
        localStorage.removeItem('buddy_token');
        response = await api('/v1/me');
        if (epoch !== authEpoch.current) return false;
      }
      if (!response.ok) return false;
      const result = await response.json() as { user: User };
      if (epoch !== authEpoch.current) return false;
      applyUser(result.user);
      return true;
    } catch {
      return false;
    }
  };

  const loadConversations = async () => {
    const epoch = authEpoch.current;
    try {
      const result = await apiJSON<{ conversations: ConversationSummary[] | null }>('/v1/conversations');
      if (epoch !== authEpoch.current) return;
      setConversations(result.conversations ?? []);
    } catch {
      if (epoch === authEpoch.current) setConversations([]);
    }
  };

  const loadMemories = async () => {
    const epoch = authEpoch.current;
    try {
      const result = await apiJSON<{ memories: Fact[] | null }>('/v1/memories');
      if (epoch !== authEpoch.current) return;
      const facts = result.memories ?? [];
      setMemories(facts);
      setMemoryDraft(Object.fromEntries(facts.map((fact) => [fact.id, fact.text])));
    } catch {
      if (epoch === authEpoch.current) {
        setMemories([]);
        setMemoryDraft({});
      }
    }
  };

  const loadProviders = async () => {
    try { setAuthProviders(await apiJSON<{ google: boolean; dev: boolean }>('/v1/auth/providers')); } catch { /* offline */ }
  };

  useEffect(() => {
    if (!hydrated) return;
    void (async () => {
      await loadProviders();
      if (await loadMe()) {
        await Promise.all([loadConversations(), loadMemories()]);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  useEffect(() => {
    if (!user) return;
    void Promise.all([loadConversations(), loadMemories()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    if (!token) return;
    localStorage.setItem('buddy_token', token);
  }, [token]);

  useEffect(() => {
    void collectMicrophones();
    const onChange = () => void collectMicrophones();
    navigator.mediaDevices?.addEventListener?.('devicechange', onChange);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', onChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => {
    stopMeter();
    stopSpeech();
    if (playback.current) {
      playback.current.pause();
      playback.current = null;
    }
    for (const url of audioUrls.current.values()) URL.revokeObjectURL(url);
    audioUrls.current.clear();
  }, []);

  const collectMicrophones = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMicrophones(devices.filter((device) => device.kind === 'audioinput'));
    } catch { /* the API may be unavailable before permission */ }
  };

  const stopMeter = () => {
    cancelAnimationFrame(animationFrame.current);
    audioContext.current?.close().catch(() => undefined);
    audioContext.current = null;
    setMicLevel(0);
  };

  const startMeter = (mediaStream: MediaStream) => {
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(mediaStream).connect(analyser);
      audioContext.current = context;
      void context.resume();
      const samples = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(samples);
        let energy = 0;
        for (let index = 0; index < samples.length; index += 1) {
          const value = (samples[index] - 128) / 128;
          energy += value * value;
        }
        const rms = Math.sqrt(energy / samples.length);
        setMicLevel(Math.min(1, rms * 4));
        animationFrame.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      setMicLevel(0);
    }
  };

  const clearPreview = () => {
    if (previewTimer.current) window.clearInterval(previewTimer.current);
    previewTimer.current = 0;
    previewSequence.current += 1;
    setDraft('');
  };

  const stopRecording = () => {
    const active = recorder.current;
    if (active?.state !== 'recording') return;
    const finish = () => {
      if (active.state !== 'recording') return;
      // Flush whatever has already been captured so a very short hold still
      // produces one data chunk before the recorder becomes inactive.
      try { active.requestData(); } catch { /* recorder may already be stopping */ }
      active.stop();
    };
    // A hold shorter than the first timeslice has no chunk yet. Wait for it
    // instead of sending an empty recording the user cannot recover.
    if (chunks.current.length === 0) window.setTimeout(finish, 180);
    else finish();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    clearPreview();
    const active = recorder.current;
    if (active?.state === 'recording') active.stop();
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    recorder.current = null;
    stopMeter();
    setStatus('ready');
    setNotice(message);
  };

  const sendPreview = async () => {
    if (!chunks.current.length || !recorder.current) return;
    const sequence = ++previewSequence.current;
    const form = new FormData();
    form.append('audio', new Blob(chunks.current, { type: recorder.current.mimeType || 'audio/webm' }), 'draft.webm');
    try {
      const response = await api('/v1/preview', { method: 'POST', body: form });
      if (!response.ok) return;
      const result = await response.json() as { text: string };
      if (sequence === previewSequence.current && recorder.current && !cancelled.current) {
        setDraft(result.text);
      }
    } catch { /* a draft is best effort */ }
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    stopSpeech();
    stopPlayback();
    setFailedTurn(null);
    const session = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token: session, fromSpace };
    try {
      const constraints: MediaStreamConstraints = {
        audio: selectedMic ? { deviceId: { exact: selectedMic } } : true,
        video: false,
      };
      let mediaStream: MediaStream;
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (error) {
        // A saved device id can disappear between sessions. Fall back to the
        // system default instead of blocking the recording entirely.
        if (!selectedMic) throw error;
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        setSelectedMic('');
        localStorage.removeItem('buddy_mic');
      }
      if (pendingStart.current?.token !== session || (fromSpace && !spaceHeld.current)) {
        mediaStream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      stream.current = mediaStream;
      void collectMicrophones();
      startMeter(mediaStream);
      const mediaRecorder = new MediaRecorder(mediaStream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data);
        if (!previewTimer.current) previewTimer.current = window.setInterval(() => void sendPreview(), 1200);
      };
      mediaRecorder.onerror = () => {
        mediaStream.getTracks().forEach((track) => track.stop());
        if (session !== sessionToken.current) return;
        sessionToken.current += 1;
        cancelled.current = true;
        if (recorder.current === mediaRecorder) recorder.current = null;
        if (stream.current === mediaStream) stream.current = null;
        clearPreview();
        stopMeter();
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        mediaStream.getTracks().forEach((track) => track.stop());
        if (session !== sessionToken.current) return;
        clearPreview();
        if (recorder.current === mediaRecorder) recorder.current = null;
        if (stream.current === mediaStream) stream.current = null;
        stopMeter();
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(250);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      if (pendingStart.current?.token !== session || session !== sessionToken.current) return;
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ к микрофону в настройках системы или браузера и попробуйте снова.');
    }
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages, level: Level = settings.level, who: Persona = settings.persona) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const epoch = conversationEpoch.current;
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history.map((message) => ({ role: message.role, text: message.text }))));
    form.append('level', level);
    form.append('persona', who);
    setStatus('waiting');
    setNotice('Buddy готовит ответ…');
    try {
      const response = await api('/v1/turns', { method: 'POST', body: form });
      if (conversationEpoch.current !== epoch) return;
      if (!response.ok) {
        let detail: { code?: string; transcript?: string; words?: Word[]; uncertain?: boolean } = {};
        try { detail = await response.json() as typeof detail; } catch { /* error body is optional */ }
        if (conversationEpoch.current !== epoch) return;
        const status = response.status;
        const unusable = status === 400 || status === 413 || status === 415 || status === 422;
        if (detail.transcript) {
          setFailedTurn({
            audio, history: [...history], level, persona: who, retryable: !unusable,
            transcript: detail.transcript, words: detail.words, uncertain: detail.uncertain,
          });
          setStatus('ready');
          setNotice('Транскрипт готов, но ответ не получен. Повторите отправку — записывать фразу заново не нужно.');
          return;
        }
        if (status === 401) {
          setFailedTurn({ audio, history: [...history], level, persona: who, retryable: true });
          setStatus('ready');
          setLoginOpen(true);
          setNotice('Сессия истекла. Войдите снова и повторите отправку.');
          return;
        }
        throw new TurnRequestError(status, detail.code ?? '');
      }
      const result = await response.json() as { transcript: string; reply: string; words?: Word[]; uncertain?: boolean };
      if (conversationEpoch.current !== epoch) return;
      const replyIndex = history.length + 1;
      setMessages((current) => [
        ...current,
        { role: 'user', text: result.transcript, words: result.words, uncertain: result.uncertain, audio },
        { role: 'buddy', text: result.reply, speaker: personas[who].name },
      ]);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
      if (user && settingsRef.current.memory) void loadMemories();
      if (settingsRef.current.voice && 'speechSynthesis' in window) {
        if (autoSpeakTimer.current) window.clearTimeout(autoSpeakTimer.current);
        autoSpeakTimer.current = window.setTimeout(() => {
          autoSpeakTimer.current = 0;
          if (conversationEpoch.current === epoch) speakText(result.reply, replyIndex);
        }, 150);
      }
    } catch (error) {
      if (conversationEpoch.current !== epoch) return;
      const status = error instanceof TurnRequestError ? error.status : 0;
      const code = error instanceof TurnRequestError ? error.code : '';
      const unusable = status === 400 || status === 413 || status === 415 || status === 422;
      const retryable = !unusable && (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500);
      setFailedTurn({ audio, history: [...history], level, persona: who, retryable });
      setStatus('ready');
      if (unusable) {
        setNotice('Не удалось разобрать запись. Запишите реплику заново.');
      } else if (code === 'rate_limited' || status === 429) {
        setNotice('Сервис временно ограничил запросы. Повторите отправку через несколько секунд.');
      } else if (status === 403) {
        setNotice('Сервер отклонил отправку записи. Проверьте доступ к сервису и повторите попытку.');
      } else if (status >= 400 && status < 500) {
        setNotice(`Сервер отклонил запрос (код ${status}). Проверьте настройки и запишите реплику заново.`);
      } else {
        setNotice('Не удалось отправить запись. Повторите отправку или запишите новую реплику.');
      }
    }
  };

  const suggestTopic = async () => {
    if (topicPending) return;
    const epoch = conversationEpoch.current;
    setTopicPending(true);
    try {
      const body: { previous: string; memories?: string[] } = { previous: topic };
      if (settings.memory && memories.length) body.memories = memories.map((fact) => fact.text);
      const result = await apiJSON<{ question: string }>('/v1/topics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (conversationEpoch.current !== epoch) return;
      setTopic(result.question);
      setNotice('Можно ответить на этот вопрос или начать со своей темы.');
    } catch {
      if (conversationEpoch.current === epoch) setNotice('Не удалось предложить тему. Попробуйте ещё раз.');
    } finally {
      setTopicPending(false);
    }
  };

  const copyMessage = async (message: Message) => {
    try {
      await navigator.clipboard.writeText(message.text);
      setNotice('Реплика скопирована.');
    } catch {
      setNotice('Не удалось скопировать реплику.');
    }
  };

  const exportConversation = () => {
    if (!messages.length) return;
    const lines = ['# Buddy — разговор', ''];
    for (const message of messages) {
      const author = message.role === 'user' ? 'Вы' : 'Buddy';
      lines.push(`**${author}:** ${message.text}`, '');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `buddy-conversation-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('Разговор сохранён в файл .md.');
  };

  const revokeMessageAudioUrls = () => {
    for (const url of audioUrls.current.values()) URL.revokeObjectURL(url);
    audioUrls.current.clear();
  };

  const resetConversationState = () => {
    conversationEpoch.current += 1;
    cancelRecording('');
    stopSpeech();
    stopPlayback();
    revokeMessageAudioUrls();
    setMessages([]);
    setFailedTurn(null);
    setTopic('');
    setTopicPending(false);
    setActiveConversationId('');
    setReview(null);
    setReviewOpen(false);
    setReviewPending(false);
    setPractice(null);
    setPracticePending(false);
    setSaveOpen(false);
    setDraft('');
    setStatus('ready');
    savedMessageCount.current = 0;
  };

  const changeSettings = (next: Partial<Settings>) => {
    const merged = { ...settingsRef.current, ...next };
    settingsRef.current = merged;
    setSettings(merged);
    localStorage.setItem('buddy_settings', JSON.stringify(merged));
    if (!user) return;
    const epoch = authEpoch.current;
    const tokenForSave = tokenRef.current;
    settingsQueue.current = settingsQueue.current.then(async () => {
      if (authEpoch.current !== epoch) return;
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (tokenForSave) headers.Authorization = `Bearer ${tokenForSave}`;
        const response = await fetch('/v1/me', {
          method: 'PUT', headers, body: JSON.stringify(merged), credentials: 'include',
        });
        if (!response.ok || authEpoch.current !== epoch) return;
        const result = await response.json() as { user: User };
        if (authEpoch.current === epoch) setUser(result.user);
      } catch { /* settings stay saved locally */ }
    });
  };

  const startNewConversation = () => {
    resetConversationState();
    setNotice('Новый разговор начат.');
  };

  const loginDev = async () => {
    if (!email.trim() || authBusy) return;
    setAuthBusy(true);
    try {
      const result = await apiJSON<{ token: string; user: User }>('/v1/auth/dev', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      const previousUserId = user?.id;
      authEpoch.current += 1;
      tokenRef.current = result.token;
      localStorage.setItem('buddy_token', result.token);
      setToken(result.token);
      if (previousUserId && previousUserId !== result.user.id) {
        // Never leave another account's conversation or panels on screen.
        resetConversationState();
        setConversations([]);
        setConversationsOpen(false);
        setMemories([]);
        setMemoryDraft({});
        setMemoryOpen(false);
        setStats(null);
        setStatsOpen(false);
      }
      applyUser(result.user);
      setLoginOpen(false);
      setEmail('');
      setNotice(`Вы вошли как ${result.user.name}.`);
    } catch {
      setNotice('Не удалось войти. Проверьте адрес и попробуйте снова.');
    } finally {
      setAuthBusy(false);
    }
  };

  const loginGoogle = () => {
    if (!authProviders.google) {
      setNotice('Вход через Google не настроен на этом сервере. Используйте локальный вход.');
      return;
    }
    window.location.href = '/v1/auth/google/start';
  };

  const logout = async () => {
    authEpoch.current += 1;
    const tokenForLogout = tokenRef.current;
    try {
      const headers: Record<string, string> = {};
      if (tokenForLogout) headers.Authorization = `Bearer ${tokenForLogout}`;
      await fetch('/v1/auth/logout', { method: 'POST', headers, credentials: 'include' });
    } catch { /* local logout still applies */ }
    resetConversationState();
    tokenRef.current = '';
    setToken('');
    localStorage.removeItem('buddy_token');
    setUser(null);
    setConversations([]);
    setConversationsOpen(false);
    setMemories([]);
    setMemoryDraft({});
    setMemoryOpen(false);
    setStats(null);
    setStatsOpen(false);
    setLoginOpen(false);
    setEmail('');
    setSaveBusy(false);
    settingsRef.current = defaultSettings;
    setSettings(defaultSettings);
    localStorage.removeItem('buddy_settings');
    setNotice('Вы вышли из аккаунта.');
  };

  const openConversation = async (id: string) => {
    cancelRecording('');
    stopSpeech();
    stopPlayback();
    const epoch = ++conversationEpoch.current;
    const auth = authEpoch.current;
    try {
      const result = await apiJSON<{ conversation: { persona: Persona; level: Level; messages: Message[]; review?: Review } }>(`/v1/conversations/${id}`);
      if (conversationEpoch.current !== epoch || authEpoch.current !== auth) return;
      revokeMessageAudioUrls();
      const loaded = result.conversation.messages.map((message, index) => ({
        ...message,
        audioUrl: message.hasAudio ? `/v1/conversations/${id}/audio/${index}` : undefined,
      }));
      const nextSettings = { ...settingsRef.current, persona: result.conversation.persona, level: result.conversation.level };
      settingsRef.current = nextSettings;
      setSettings(nextSettings);
      localStorage.setItem('buddy_settings', JSON.stringify(nextSettings));
      setMessages(loaded);
      setFailedTurn(null);
      setDraft('');
      setTopic('');
      setTopicPending(false);
      setPractice(null);
      setPracticePending(false);
      setActiveConversationId(id);
      savedMessageCount.current = loaded.length;
      setReview(result.conversation.review ?? null);
      setReviewOpen(Boolean(result.conversation.review));
      setReviewPending(false);
      setConversationsOpen(false);
      setSaveOpen(false);
      setStatus('ready');
      setNotice('Разговор загружен из аккаунта.');
    } catch {
      if (conversationEpoch.current === epoch && authEpoch.current === auth) setNotice('Не удалось открыть разговор.');
    }
  };

  const saveConversation = async () => {
    if (!messages.length || saveBusy) return;
    const snapshot = messages;
    const count = snapshot.length;
    const epoch = conversationEpoch.current;
    const auth = authEpoch.current;
    setSaveBusy(true);
    try {
      const payload = {
        title: defaultTitle(snapshot),
        persona: settingsRef.current.persona,
        level: settingsRef.current.level,
        messages: snapshot.map((message) => ({
          role: message.role,
          text: message.text,
          speaker: message.speaker,
          words: message.words,
          uncertain: message.uncertain,
          hasAudio: Boolean(message.audio) || Boolean(message.hasAudio),
        })),
        review: review ?? undefined,
      };
      const form = new FormData();
      form.append('conversation', JSON.stringify(payload));
      snapshot.forEach((message, index) => {
        if (message.audio && message.role === 'user') form.append(`audio-${index}`, message.audio, 'turn.webm');
      });
      const path = activeConversationId ? `/v1/conversations/${activeConversationId}` : '/v1/conversations';
      const result = await apiJSON<{ conversation: { id: string; messages: Message[] } }>(path, {
        method: activeConversationId ? 'PUT' : 'POST',
        body: form,
      });
      if (conversationEpoch.current !== epoch || authEpoch.current !== auth) return;
      savedMessageCount.current = count;
      setActiveConversationId(result.conversation.id);
      setMessages((current) => current.map((message, index) => {
        const stored = result.conversation.messages[index];
        const hasAudio = stored?.hasAudio ?? (message.hasAudio || Boolean(message.audio));
        return {
          ...message,
          hasAudio,
          audioUrl: hasAudio ? `/v1/conversations/${result.conversation.id}/audio/${index}` : message.audioUrl,
        };
      }));
      setSaveOpen(false);
      await loadConversations();
      setNotice('Разговор сохранён в аккаунте вместе с аудиозаписями.');
    } catch {
      if (authEpoch.current === auth && conversationEpoch.current === epoch) setNotice('Не удалось сохранить разговор.');
    } finally {
      setSaveBusy(false);
    }
  };

  const deleteConversation = async (id: string) => {
    const auth = authEpoch.current;
    try {
      const response = await api(`/v1/conversations/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('delete failed');
      if (authEpoch.current !== auth) return;
      if (activeConversationId === id) startNewConversation();
      await loadConversations();
      if (authEpoch.current === auth) setNotice('Разговор и его аудиозаписи удалены.');
    } catch {
      if (authEpoch.current === auth) setNotice('Не удалось удалить разговор.');
    }
  };

  const requestReview = async () => {
    if (!messages.length || reviewPending) return;
    const epoch = conversationEpoch.current;
    const auth = authEpoch.current;
    const canUseSaved = Boolean(activeConversationId) && savedMessageCount.current === messages.length;
    setReviewPending(true);
    try {
      let result: { review: Review };
      if (canUseSaved) {
        result = await apiJSON<{ review: Review }>(`/v1/conversations/${activeConversationId}/review`, { method: 'POST' });
      } else {
        result = await apiJSON<{ review: Review }>('/v1/review', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: messages.map((message) => ({ role: message.role, text: message.text, words: message.words, uncertain: message.uncertain })),
            memories: settings.memory ? memories.map((fact) => fact.text) : [],
          }),
        });
      }
      if (conversationEpoch.current !== epoch || authEpoch.current !== auth) return;
      setReview(result.review);
      setReviewOpen(true);
      setNotice('Разбор готов. Во время следующего разговора Buddy не будет перебивать исправлениями.');
    } catch {
      if (conversationEpoch.current === epoch && authEpoch.current === auth) {
        setNotice('Разбор сейчас недоступен. Он появится, когда сервер сможет обратиться к речевому сервису.');
      }
    } finally {
      setReviewPending(false);
    }
  };

  const stopPlayback = () => {
    if (playback.current) {
      playback.current.pause();
      playback.current = null;
    }
  };

  const audioUrlFor = (blob: Blob): string => {
    const existing = audioUrls.current.get(blob);
    if (existing) return existing;
    const url = URL.createObjectURL(blob);
    audioUrls.current.set(blob, url);
    return url;
  };

  const messageAudio = (index: number): string | undefined => {
    const message = messages[index];
    if (message?.audioUrl) return message.audioUrl;
    if (message?.audio) return audioUrlFor(message.audio);
    return undefined;
  };

  const playAudioSource = (source: string, startMs?: number, endMs?: number) => {
    stopPlayback();
    const audio = new Audio(source);
    playback.current = audio;
    const clear = () => {
      if (playback.current === audio) playback.current = null;
    };
    const fail = () => {
      if (playback.current !== audio) return;
      clear();
      setNotice('Не удалось воспроизвести запись.');
    };
    const start = startMs && startMs > 0 ? startMs / 1000 : 0;
    const end = endMs && endMs > 0 ? endMs / 1000 : 0;
    audio.onended = clear;
    audio.onerror = fail;
    if (end > start) {
      audio.ontimeupdate = () => {
        if (audio.currentTime >= end) {
          audio.pause();
          clear();
        }
      };
    }
    const play = () => {
      if (playback.current !== audio) return;
      if (start > 0) {
        try { audio.currentTime = start; } catch { /* the browser may not be ready to seek */ }
      }
      void audio.play().catch(fail);
    };
    if (start > 0 && audio.readyState < 1) audio.addEventListener('loadedmetadata', play, { once: true });
    else play();
  };

  const playMessage = (index: number) => {
    const source = messageAudio(index);
    if (!source) {
      setNotice('Аудиозапись доступна после сохранения разговора в аккаунт.');
      return;
    }
    playAudioSource(source);
  };

  const playCorrection = (correction: Correction) => {
    const source = messageAudio(correction.messageIndex);
    if (!source) {
      setNotice('Аудиозапись доступна после сохранения разговора в аккаунт.');
      return;
    }
    playAudioSource(source, correction.startMs, correction.endMs);
  };

  const startPractice = async (correction: Correction) => {
    if (practicePending) return;
    const epoch = conversationEpoch.current;
    const auth = authEpoch.current;
    setPracticePending(true);
    try {
      const result = await apiJSON<{ prompt: string }>('/v1/practice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: correction.category, quote: correction.quote }),
      });
      if (conversationEpoch.current !== epoch || authEpoch.current !== auth) return;
      setPractice({ category: correction.category, exercise: result.prompt, answer: '', feedback: '' });
      setNotice('Упражнение готово. Ответьте текстом и получите обратную связь.');
    } catch {
      if (conversationEpoch.current === epoch && authEpoch.current === auth) {
        setNotice('Не удалось подготовить упражнение.');
      }
    } finally {
      setPracticePending(false);
    }
  };

  const submitPractice = async () => {
    if (!practice || !practice.answer.trim() || practicePending) return;
    const current = practice;
    const epoch = conversationEpoch.current;
    const auth = authEpoch.current;
    setPracticePending(true);
    try {
      const result = await apiJSON<{ feedback: string }>('/v1/practice/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: current.category, exercise: current.exercise, answer: current.answer }),
      });
      if (conversationEpoch.current !== epoch || authEpoch.current !== auth) return;
      setPractice({ ...current, feedback: result.feedback });
    } catch {
      if (conversationEpoch.current === epoch && authEpoch.current === auth) {
        setNotice('Не удалось получить обратную связь.');
      }
    } finally {
      setPracticePending(false);
    }
  };

  const loadStats = async () => {
    const auth = authEpoch.current;
    try {
      const result = await apiJSON<{ stats: Stats }>('/v1/stats');
      if (authEpoch.current !== auth) return;
      setStats({ ...result.stats, categories: result.stats.categories ?? [] });
      setStatsOpen(true);
    } catch {
      if (authEpoch.current === auth) setNotice('Статистика доступна после входа в аккаунт.');
    }
  };

  const updateMemory = async (fact: Fact) => {
    const text = memoryDraft[fact.id] ?? fact.text;
    const auth = authEpoch.current;
    try {
      const result = await apiJSON<{ memories: Fact[] | null }>(`/v1/memories/${fact.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (authEpoch.current !== auth) return;
      setMemories(result.memories ?? []);
      setNotice('Запомненный факт обновлён.');
    } catch {
      if (authEpoch.current === auth) setNotice('Не удалось обновить факт.');
    }
  };

  const deleteMemory = async (fact: Fact) => {
    const auth = authEpoch.current;
    try {
      const result = await apiJSON<{ memories: Fact[] | null }>(`/v1/memories/${fact.id}`, { method: 'DELETE' });
      if (authEpoch.current !== auth) return;
      setMemories(result.memories ?? []);
      setNotice('Факт удалён и больше не будет использоваться.');
    } catch {
      if (authEpoch.current === auth) setNotice('Не удалось удалить факт.');
    }
  };

  const stopSpeech = () => {
    if (autoSpeakTimer.current) {
      window.clearTimeout(autoSpeakTimer.current);
      autoSpeakTimer.current = 0;
    }
    if (mouthTimer.current) window.clearInterval(mouthTimer.current);
    mouthTimer.current = 0;
    speech.current = null;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    setMouth(0);
    setSpeakingIndex(-1);
  };

  const startMouth = () => {
    if (mouthTimer.current) window.clearInterval(mouthTimer.current);
    boundarySeen.current = false;
    // Some platforms do not report word boundaries. Keep a subtle fallback,
    // but stop it as soon as real boundaries arrive so normal playback follows
    // the audible words rather than a fixed loop.
    mouthTimer.current = window.setInterval(() => {
      if (!boundarySeen.current) setMouth((value) => value > 0.25 ? 0.1 : 0.9);
    }, 120);
  };

  const speakText = (text: string, index: number) => {
    if (!('speechSynthesis' in window)) {
      setNotice('Озвучивание недоступно в этом окне.');
      return;
    }
    stopSpeech();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1;
    const isCurrent = () => speech.current === utterance;
    utterance.onstart = () => {
      if (!isCurrent()) return;
      setSpeakingIndex(index);
      startMouth();
    };
    utterance.onboundary = (event) => {
      if (!isCurrent()) return;
      boundarySeen.current = true;
      if (mouthTimer.current) {
        window.clearInterval(mouthTimer.current);
        mouthTimer.current = 0;
      }
      setMouth(((event.charIndex || 0) % 4 + 1) / 5);
    };
    utterance.onpause = () => {
      if (!isCurrent()) return;
      if (mouthTimer.current) window.clearInterval(mouthTimer.current);
      mouthTimer.current = 0;
      setMouth(0);
    };
    utterance.onresume = () => {
      if (isCurrent()) startMouth();
    };
    utterance.onend = () => {
      if (speech.current === utterance) stopSpeech();
    };
    utterance.onerror = () => {
      if (speech.current === utterance) stopSpeech();
    };
    speech.current = utterance;
    window.speechSynthesis.speak(utterance);
    setNotice('Озвучивается ответ Buddy. Начните запись, чтобы остановить.');
  };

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

  return <main className="shell" data-ready={hydrated ? 'true' : 'false'}>
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="header-actions">
        <label className="compact-select">Собеседник
          <select aria-label="Собеседник" value={settings.persona} onChange={(event) => changeSettings({ persona: event.target.value as Persona })}>
            {(Object.keys(personas) as Persona[]).map((key) => <option key={key} value={key}>{personas[key].name} — {personas[key].role}</option>)}
          </select>
        </label>
        <label className="compact-select">Сложность
          <select aria-label="Сложность речи" value={settings.level} onChange={(event) => changeSettings({ level: event.target.value as Level })}>
            <option value="simple">Простая</option>
            <option value="advanced">Сложная</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" aria-label="Озвучивать ответы" checked={settings.voice} onChange={(event) => changeSettings({ voice: event.target.checked })} /> Озвучивать ответы
        </label>
        {user && <button className="quiet" onClick={() => setConversationsOpen((open) => !open)}>Мои разговоры</button>}
        {user && <button className="quiet" onClick={() => void loadStats()}>Статистика</button>}
        {messages.length > 0 && <button className="quiet" onClick={() => void requestReview()} disabled={reviewPending}>{reviewPending ? 'Готовим разбор…' : 'Разбор'}</button>}
        {messages.length > 0 && <button className="quiet" onClick={exportConversation}>Скачать разговор</button>}
        {messages.length > 0 && <button className="quiet" onClick={startNewConversation}>Новый разговор</button>}
        {user
          ? <button className="quiet" onClick={() => setMemoryOpen((open) => !open)}>Память ({memories.length})</button>
          : <button className="quiet" onClick={() => setLoginOpen(true)}>Войти</button>}
        {user && <button className="quiet" onClick={() => void logout()}>Выйти</button>}
      </div>
    </header>

    {loginOpen && <section className="panel" aria-label="Вход в аккаунт">
      <h2>Вход в аккаунт</h2>
      <p>Аккаунт нужен, чтобы сохранять разговоры и аудиозаписи, продолжать их на другом устройстве и видеть статистику.</p>
      {authProviders.dev && <div className="row">
        <input aria-label="Электронная почта" type="email" placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
        <button onClick={() => void loginDev()} disabled={authBusy || !email.trim()}>Локальный вход</button>
      </div>}
      {authProviders.google && <button onClick={loginGoogle}>Войти через Google</button>}
      {!authProviders.google && <small>Google OAuth включается переменными GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET на сервере.</small>}
      <button className="quiet" onClick={() => setLoginOpen(false)}>Закрыть</button>
    </section>}

    {conversationsOpen && <section className="panel" aria-label="Сохранённые разговоры">
      <h2>Мои разговоры</h2>
      {conversations.length === 0 && <p>Сохранённых разговоров пока нет.</p>}
      <ul className="plain-list">
        {conversations.map((conversation) => <li key={conversation.id}>
          <button className="quiet" onClick={() => void openConversation(conversation.id)}>{conversation.title}</button>
          <small>{new Date(conversation.updatedAt).toLocaleString()} · {conversation.messageCount} реплик</small>
          <button className="copy" onClick={() => void deleteConversation(conversation.id)}>Удалить</button>
        </li>)}
      </ul>
      <button className="quiet" onClick={() => setConversationsOpen(false)}>Закрыть</button>
    </section>}

    {saveOpen && <section className="panel" aria-label="Сохранение разговора">
      <h2>Сохранить разговор в аккаунт?</h2>
      <p>В аккаунте на сервере сохраняются исходные аудиозаписи отправленных реплик, их транскрипты и ответы Buddy. После входа в тот же аккаунт на другом устройстве разговор будет доступен без ручного импорта.</p>
      <div className="row">
        <button onClick={() => void saveConversation()} disabled={saveBusy}>{saveBusy ? 'Сохраняем…' : 'Сохранить разговор и аудио'}</button>
        <button className="quiet" onClick={() => setSaveOpen(false)}>Отмена</button>
      </div>
    </section>}

    {memoryOpen && user && <section className="panel" aria-label="Память Buddy">
      <h2>Что Buddy помнит</h2>
      <p>Запоминаются только явно сообщённые факты и предпочтения. Догадок о вас Buddy не сохраняет.</p>
      {memories.length === 0 && <p>Пока ничего не запомнено. Скажите, например: «I enjoy hiking».</p>}
      <ul className="plain-list">
        {memories.map((fact) => <li key={fact.id}>
          <input aria-label={`Факт ${fact.text}`} value={memoryDraft[fact.id] ?? fact.text} onChange={(event) => setMemoryDraft({ ...memoryDraft, [fact.id]: event.target.value })} />
          <button className="copy" onClick={() => void updateMemory(fact)}>Сохранить</button>
          <button className="copy" onClick={() => void deleteMemory(fact)}>Удалить</button>
        </li>)}
      </ul>
      <label className="check"><input type="checkbox" checked={settings.memory} onChange={(event) => changeSettings({ memory: event.target.checked })} /> Запоминать факты между чатами</label>
      <button className="quiet" onClick={() => setMemoryOpen(false)}>Закрыть</button>
    </section>}

    {reviewOpen && review && <section className="panel review" aria-label="Разбор разговора">
      <h2>Разбор разговора</h2>
      {review.praise.length > 0 && <div>
        <h3>Что получилось</h3>
        {review.praise.map((note, index) => <p key={index}><q lang="en">{note.quote}</q> — {note.explanation}</p>)}
      </div>}
      <h3>Замечания</h3>
      {review.corrections.length === 0 ? <p>Ошибок не найдено — Buddy не придумывает примеры.</p> : <ul className="plain-list">
        {review.corrections.map((correction, index) => <li key={index} className="correction">
          <div><span className="tag">{correction.category}</span> <q lang="en">{correction.quote}</q> → <strong lang="en">{correction.correction}</strong></div>
          <p>{correction.explanation}</p>
          <small>
            Ваша реплика №{messages.slice(0, correction.messageIndex + 1).filter((message) => message.role === 'user').length}
            {correction.word ? ` · слово «${correction.word}»` : ''}
            {correction.startMs && correction.endMs
              ? ` · ${correction.startMs}–${correction.endMs} мс`
              : ' · границы слова ненадёжны, доступна вся реплика'}
          </small>
          {correction.uncertain && <small>Неуверенное распознавание: проверьте по аудио.</small>}
          <div className="row">
            <button className="copy" onClick={() => playCorrection(correction)}>{correction.startMs && correction.endMs ? 'Прослушать слово' : 'Прослушать реплику'}</button>
            <button className="copy" onClick={() => void startPractice(correction)} disabled={practicePending}>Тренировать</button>
          </div>
        </li>)}
      </ul>}
      <h3>Оценки по критериям</h3>
      <ul className="plain-list scores">
        {review.scores.map((score) => <li key={score.criterion}>
          <strong>{criteriaNames[score.criterion] ?? score.criterion}:</strong>{' '}
          {score.value === null || score.value === undefined ? 'Недостаточно данных' : `${score.value}/100`}
          {score.evidence && <q lang="en"> {score.evidence}</q>}
          {score.explanation && <small> {score.explanation}</small>}
        </li>)}
      </ul>
      <button className="quiet" onClick={() => setReviewOpen(false)}>Закрыть</button>
    </section>}

    {practice && <section className="panel practice" aria-label="Упражнение">
      <h2>Упражнение: {practice.category}</h2>
      <p lang="en">{practice.exercise}</p>
      <textarea aria-label="Ответ на упражнение" rows={3} value={practice.answer} onChange={(event) => setPractice({ ...practice, answer: event.target.value })} />
      {practice.feedback && <p className="feedback">{practice.feedback}</p>}
      <div className="row">
        <button onClick={() => void submitPractice()} disabled={practicePending || !practice.answer.trim()}>{practicePending ? 'Проверяем…' : 'Проверить'}</button>
        <button className="quiet" onClick={() => setPractice({ ...practice, answer: '', feedback: '' })}>Попробовать снова</button>
        <button className="quiet" onClick={() => setPractice(null)}>Закрыть</button>
      </div>
    </section>}

    {statsOpen && stats && <section className="panel" aria-label="Статистика ошибок">
      <h2>Статистика ошибок</h2>
      <p>Учтено разобранных разговоров: {stats.conversations}; слов пользователя: {stats.totalWords}.</p>
      {stats.categories.length === 0 && <p>Пока нет разобранных разговоров с ошибками.</p>}
      <ul className="plain-list">
        {stats.categories.map((category) => <li key={category.category}>
          <strong>{category.category}</strong>: {category.count} ошибок, {category.per100Words.toFixed(1)} на 100 слов
          <div className="row">
            {category.sources.map((source, index) => <button key={index} className="copy" onClick={() => void openConversation(source.conversationId)}>
              {source.title}: <q lang="en">{source.quote}</q>
            </button>)}
          </div>
        </li>)}
      </ul>
      <button className="quiet" onClick={() => setStatsOpen(false)}>Закрыть</button>
    </section>}

    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        <button className="quiet" onClick={() => void suggestTopic()} disabled={topicPending || status === 'waiting'}>{topic ? 'Другая тема' : 'Предложить тему'}</button>
        {topic && <p className="topic" lang="en">{topic}</p>}
        <p className="persona-hint"><span className="avatar" aria-hidden="true">{persona.avatar}</span> Сейчас с вами {persona.name}, {persona.role}. {persona.description}</p>
      </div> : messages.map((message, index) => {
        const speaker = personaForSpeaker(message.speaker, persona);
        return <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
          <div className="message-head">
            <div className="label">
              {message.role === 'user' ? 'Вы' : <><span className="avatar small" aria-hidden="true">{speaker.avatar}</span> {speaker.name}</>}
            </div>
            <div className="message-actions">
              {message.role === 'user' && (message.hasAudio || message.audio || message.audioUrl) && <button className="copy" onClick={() => playMessage(index)}>Прослушать</button>}
              {message.role === 'buddy' && <button className="copy" onClick={() => speakingIndex === index ? stopSpeech() : speakText(message.text, index)}>{speakingIndex === index ? 'Остановить' : 'Озвучить'}</button>}
              {message.role === 'buddy' && speakingIndex !== index && <button className="copy" onClick={() => speakText(message.text, index)}>С начала</button>}
              <button className="copy" onClick={() => void copyMessage(message)} aria-label={message.role === 'user' ? 'Копировать свою реплику' : 'Копировать ответ Buddy'}>Копировать</button>
            </div>
          </div>
          <div className="message-body">
            {message.role === 'buddy' && <div
              className={`avatar mouth ${speakingIndex === index ? 'speaking' : ''}`}
              data-speaking={speakingIndex === index ? 'true' : 'false'}
              style={{ '--mouth': mouth } as CSSProperties}
              aria-hidden="true"
            >{speaker.avatar}</div>}
            <p lang="en">{message.text}</p>
          </div>
        </article>;
      })}
      {failedTurn?.transcript && <article className="pending-transcript" data-testid="failed-transcript">
        <div className="message-head"><div className="label">Вы</div><small>транскрипт сохранён, ответ не получен</small></div>
        <p lang="en">{failedTurn.transcript}</p>
      </article>}
      {draft && <p className="draft" data-testid="draft"><span>Черновик</span> <span lang="en">{draft}</span></p>}
      {status === 'waiting' && <p className="waiting">Buddy готовит ответ…</p>}
    </section>

    <footer>
      <div className="mic-controls">
        <label className="compact-select">Микрофон
          <select aria-label="Микрофон" value={selectedMic} onChange={(event) => {
            setSelectedMic(event.target.value);
            localStorage.setItem('buddy_mic', event.target.value);
          }}>
            <option value="">Системный по умолчанию</option>
            {microphones.map((microphone, index) => <option key={microphone.deviceId || index} value={microphone.deviceId}>
              {microphone.label || `Микрофон ${index + 1}`}
            </option>)}
          </select>
        </label>
        <div className="meter" role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(micLevel * 100)}>
          <span style={{ width: `${Math.round(micLevel * 100)}%` }} />
        </div>
      </div>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.level, failedTurn.persona)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      {user && messages.length > 0 && <button className="quiet" onClick={() => setSaveOpen(true)}>Сохранить</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {!user && messages.length > 0 && <small>Войдите, чтобы сохранить аудиозаписи и продолжить разговор на другом устройстве.</small>}
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
