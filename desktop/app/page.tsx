'use client';

import { useEffect, useRef, useState } from 'react';
import PartnerAvatar from './PartnerAvatar';
import { initialSpeechMouthState, updateSpeechMouthState } from './speech-level.mjs';

type DialogueMessage = { role: 'user' | 'buddy'; text: string };
type Message = DialogueMessage & { id: string; partnerId?: string };
type Status = 'ready' | 'recording' | 'waiting';
type SpeechLevel = 'simple' | 'advanced';
type FailedReply = { transcript: string; history: DialogueMessage[]; level: SpeechLevel; partnerId: string };
type FailedRemoteTurn = { audio: Blob; history: DialogueMessage[]; level: SpeechLevel; partnerId: string; messageId: string; conversationId?: string };
type Partner = { id: string; name: string; description: string; avatar: string };
type AudioInput = Pick<MediaDeviceInfo, 'deviceId' | 'label'>;
type ReviewTurn = { message_id: string; role: 'user' | 'buddy'; text: string };
type AssessmentCriterion = {
  score?: number;
  status?: string;
  evidence?: { source_message_id: string; quote: string }[];
  explanation?: string;
};
type WordFeedback = {
  source_message_id: string;
  word: string;
  token_index: number;
  occurrence_index: number;
  start_ms?: number;
  end_ms?: number;
  full_turn: boolean;
  recognition_uncertain: boolean;
};
type Review = {
  positive_example: { source_message_id: string; quote: string; explanation: string };
  corrections: { id: string; source_message_id: string; quote: string; correction: string; explanation: string; category: string }[];
  assessment: { grammar: AssessmentCriterion; tense_consistency: AssessmentCriterion; vocabulary: AssessmentCriterion; coherence: AssessmentCriterion };
};
type PracticeFinding = { finding_id: string; source_message_id: string; category: string; quote: string; correction: string; explanation: string };
type PracticeFeedback = { target_skill: string; status: 'applied' | 'needs_practice'; evidence_quote: string; explanation: string };
type PracticeExercise = { exercise_id: string; target_skill: string; prompt: string; attempt: number };
type PracticeView = {
  finding: Review['corrections'][number];
  exercise_id?: string;
  target_skill?: string;
  prompt?: string;
  attempt: number;
  answer: string;
  feedback?: PracticeFeedback;
  can_retry?: boolean;
  loading: boolean;
  error?: string;
  retryKind?: 'exercise' | 'answer';
};
type AccountView = {
  id: string;
  email: string;
  display_name: string;
  response_difficulty: SpeechLevel;
  conversation_partner: string;
};
type SavedConversation = { id: string; title: string; updated_at: string; messages?: { id: string; role: 'user' | 'buddy'; text: string; has_audio?: boolean }[] };
type MemoryFact = { id: string; value: string; source_quote: string };
type ErrorStatistic = { category: string; finding_count: number; user_word_count: number; rate_per_100_words: number; rate_available: boolean };
type ErrorSource = { category: string; finding_id: string; conversation_id: string; source_message_id: string; quote: string };

declare global {
  interface Window {
    buddyAuth?: { signIn: () => Promise<void> };
  }
}

const assessmentCriteria = [
  ['grammar', 'Грамматика'],
  ['tense_consistency', 'Согласованность времён'],
  ['vocabulary', 'Словарный запас'],
  ['coherence', 'Связность речи'],
] as const;
const practiceTargets: Record<string, string> = {
  tense_consistency: 'Прошедшее время',
  grammar: 'Грамматическая форма',
  vocabulary: 'Выбор слов',
  coherence: 'Связность речи',
};

const maxHistoryMessages = 100;
const warmupQuestions = [
  'What do you enjoy doing on a quiet weekend?',
  'What is a place you would like to visit, and why?',
  'What kind of music do you like to listen to?',
  'What is something new you would like to learn?',
  'What is your favorite meal to share with friends?',
  'What makes a good day for you?',
  'Which book, film, or game would you recommend?',
  'What is one small thing that always makes you smile?',
];

function resampleTo16k(input: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === 16000) return input.slice();
  const ratio = sampleRate / 16000;
  const output = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < output.length; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const fraction = position - left;
    const right = Math.min(left + 1, input.length - 1);
    output[i] = input[left] * (1 - fraction) + input[right] * fraction;
  }
  return output;
}

function isElectronClient(): boolean {
  return typeof window !== 'undefined' && (Boolean(window.buddyAuth) || /\bElectron\//.test(navigator.userAgent));
}

function isBrowserHTTPSMode(): boolean {
  return typeof window !== 'undefined' && !isElectronClient() && window.location.protocol === 'https:';
}

function isRemoteInsecureBrowser(): boolean {
  if (typeof window === 'undefined' || isElectronClient() || window.isSecureContext) return false;
  const host = window.location.hostname.toLowerCase();
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1';
}

function readCookie(name: string): string {
  if (typeof document === 'undefined') return '';
  const prefix = `${name}=`;
  const item = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return item ? decodeURIComponent(item.slice(prefix.length)) : '';
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [wordDisclosureId, setWordDisclosureId] = useState<string | null>(null);
  const [wordFeedbackByFinding, setWordFeedbackByFinding] = useState<Record<string, WordFeedback>>({});
  const [wordFeedbackLoadingId, setWordFeedbackLoadingId] = useState<string | null>(null);
  const [wordFeedbackError, setWordFeedbackError] = useState<Record<string, string>>({});
  const [practice, setPractice] = useState<PracticeView | null>(null);
  const [speechPlayingId, setSpeechPlayingId] = useState<string | null>(null);
  const [speechPendingId, setSpeechPendingId] = useState<string | null>(null);
  const [speechMouth, setSpeechMouth] = useState<{ messageId: string; level: number } | null>(null);
  const [speechErrors, setSpeechErrors] = useState<Record<string, string>>({});
  const [partners, setPartners] = useState<Partner[]>([]);
  const [selectedPartnerId, setSelectedPartnerId] = useState('teacher');
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Buddy готов к разговору.');
  const [failedReply, setFailedReply] = useState<FailedReply | null>(null);
  const [failedRemoteTurn, setFailedRemoteTurn] = useState<FailedRemoteTurn | null>(null);
  const [copyNotice, setCopyNotice] = useState('');
  const [difficulty, setDifficulty] = useState<SpeechLevel>('simple');
  const [account, setAccount] = useState<AccountView | null>(null);
  const [accountReady, setAccountReady] = useState(false);
  const [accountStatus, setAccountStatus] = useState<'loading' | 'signed-out' | 'signing-in' | 'signed-in'>('loading');
  const [accountNotice, setAccountNotice] = useState('');
  const [savedConversations, setSavedConversations] = useState<SavedConversation[]>([]);
  const [savedConversationID, setSavedConversationID] = useState<string | null>(null);
  const savedConversationRef = useRef<string | null>(null);
  const [saveDisclosureOpen, setSaveDisclosureOpen] = useState(false);
  const [memoryEnabled, setMemoryEnabled] = useState(false);
  const [memoryFacts, setMemoryFacts] = useState<MemoryFact[]>([]);
  const [memoryNotice, setMemoryNotice] = useState('');
  const [errorStatistics, setErrorStatistics] = useState<ErrorStatistic[]>([]);
  const [errorSources, setErrorSources] = useState<ErrorSource[]>([]);
  const [selectedErrorCategory, setSelectedErrorCategory] = useState('');
  const [browserMicRecovery, setBrowserMicRecovery] = useState(false);
  const [suggestedQuestion, setSuggestedQuestion] = useState('');
  const [micOpen, setMicOpen] = useState(false);
  const [devices, setDevices] = useState<AudioInput[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [deviceNotice, setDeviceNotice] = useState('');
  const [meterLevel, setMeterLevel] = useState(0);
  const [draftText, setDraftText] = useState('');
  const [waitingText, setWaitingText] = useState('Buddy готовит ответ…');
  const [transcriptionFailed, setTranscriptionFailed] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const recordingStream = useRef<MediaStream | null>(null);
  const previewStream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const previousQuestion = useRef('');
  const messageSequence = useRef(0);
  const recordingLevel = useRef<SpeechLevel>('simple');
  const recordingPartnerId = useRef('teacher');
  const speechBuffers = useRef(new Map<string, AudioBuffer>());
  const sourceAudioBuffers = useRef(new Map<string, AudioBuffer>());
  const sourceAudio = useRef(new Map<string, Blob>());
  const pendingRecordedAudio = useRef<Blob | null>(null);
  const speechContext = useRef<AudioContext | null>(null);
  const speechSource = useRef<AudioBufferSourceNode | null>(null);
  const speechAnalyser = useRef<AnalyserNode | null>(null);
  const speechAnalysisFrame = useRef<number | null>(null);
  const speechMouthSignal = useRef(initialSpeechMouthState());
  const speechRequest = useRef<AbortController | null>(null);
  const speechRequestToken = useRef(0);
  const speechDisclosureShown = useRef(false);
  const meterContext = useRef<AudioContext | null>(null);
  const meterFrame = useRef<number | null>(null);
  const recognitionWorker = useRef<Worker | null>(null);
  const activeRecognitionSession = useRef<number | null>(null);
  const recognitionContext = useRef<AudioContext | null>(null);
  const recognitionSource = useRef<MediaStreamAudioSourceNode | null>(null);
  const recognitionProcessor = useRef<ScriptProcessorNode | null>(null);
  const recognitionSilencer = useRef<GainNode | null>(null);
  const recordingHistory = useRef<DialogueMessage[]>([]);
  const finalized = useRef(false);
  const activeAccountID = useRef<string | null>(null);
  const privateDataRefreshToken = useRef(0);

  const clearAccountConversation = () => {
    privateDataRefreshToken.current += 1;
    setMessages([]);
    setReview(null);
    setReviewLoading(false);
    setReviewError('');
    setWordDisclosureId(null);
    setWordFeedbackByFinding({});
    setWordFeedbackLoadingId(null);
    setWordFeedbackError({});
    setPractice(null);
    setFailedReply(null);
    setFailedRemoteTurn(null);
    setSpeechErrors({});
    speechRequest.current?.abort();
    speechRequest.current = null;
    try { speechSource.current?.stop(); } catch { /* playback may already have ended */ }
    speechSource.current = null;
    speechBuffers.current.clear();
    sourceAudioBuffers.current.clear();
    sourceAudio.current.clear();
    setSavedConversations([]);
    setSavedConversationID(null);
    savedConversationRef.current = null;
    setMemoryEnabled(false);
    setMemoryFacts([]);
    setErrorStatistics([]);
    setErrorSources([]);
    setSaveDisclosureOpen(false);
    pendingRecordedAudio.current = null;
    setSpeechPlayingId(null);
    setSpeechPendingId(null);
    setSpeechMouth(null);
    setDifficulty('simple');
    setSelectedPartnerId('teacher');
    setSuggestedQuestion('');
    setTranscriptionFailed(false);
    messageSequence.current = 0;
  };

  const stopMeter = (updateState = true) => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    meterFrame.current = null;
    const context = meterContext.current;
    meterContext.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    if (updateState) setMeterLevel(0);
  };

  const monitorStream = (stream: MediaStream) => {
    stopMeter(false);
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      meterContext.current = context;
      const sample = () => {
        if (meterContext.current !== context || stream.getAudioTracks().every((track) => track.readyState !== 'live')) return;
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const value of samples) energy += value * value;
        const rms = Math.sqrt(energy / samples.length);
        const target = rms < 0.008 ? 0 : Math.min(100, Math.round(rms * 360));
        setMeterLevel((current) => target === 0 ? Math.max(0, current - 8) : Math.round(current * 0.35 + target * 0.65));
        meterFrame.current = requestAnimationFrame(sample);
      };
      void context.resume().then(() => {
        if (meterContext.current === context) meterFrame.current = requestAnimationFrame(sample);
      }).catch(() => {
        if (meterContext.current === context) {
          setMeterLevel(0);
          setDeviceNotice('Не удалось запустить измерение микрофона. Проверьте разрешение на аудио.');
        }
      });
    } catch {
      setMeterLevel(0);
      setNotice('Не удалось измерить уровень сигнала микрофона.');
    }
  };

  const releasePreview = () => {
    const stream = previewStream.current;
    previewStream.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    stopMeter();
  };

  const releaseRecording = () => {
    const stream = recordingStream.current;
    recordingStream.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    stopMeter();
  };

  const stopRecognitionCapture = () => {
    const processor = recognitionProcessor.current;
    recognitionProcessor.current = null;
    if (processor) {
      processor.onaudioprocess = null;
      try { processor.disconnect(); } catch { /* already disconnected */ }
    }
    const source = recognitionSource.current;
    recognitionSource.current = null;
    try { source?.disconnect(); } catch { /* already disconnected */ }
    const silencer = recognitionSilencer.current;
    recognitionSilencer.current = null;
    try { silencer?.disconnect(); } catch { /* already disconnected */ }
    const context = recognitionContext.current;
    recognitionContext.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
  };

  const discardRecognition = () => {
    const worker = recognitionWorker.current;
    if (worker) {
      const session = activeRecognitionSession.current;
      if (session !== null) worker.postMessage({ type: 'cancel', session });
    }
    activeRecognitionSession.current = null;
    stopRecognitionCapture();
    setDraftText('');
  };

  const refreshDevices = async (probePermission = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setDevices([]);
      setDeviceNotice('Браузер не предоставляет список микрофонов.');
      return;
    }
    let permissionDenied = false;
    if (probePermission) {
      try {
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        probe.getTracks().forEach((track) => track.stop());
      } catch {
        permissionDenied = true;
      }
    }
    try {
      const inputs = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === 'audioinput')
        .map((device) => ({ deviceId: device.deviceId, label: device.label }));
      setDevices(inputs);
      if (!selectedDeviceId && inputs[0]) setSelectedDeviceId(inputs[0].deviceId);
      setDeviceNotice(permissionDenied
        ? 'Нет разрешения на микрофон. Проверьте разрешения Buddy в настройках системы.'
        : selectedDeviceId && !inputs.some((device) => device.deviceId === selectedDeviceId) ? 'Выбранный микрофон отключён. Выберите другое устройство.'
        : inputs.length === 0 ? 'Доступные микрофоны не найдены.' : '');
    } catch {
      setDevices([]);
      setDeviceNotice('Не удалось получить список микрофонов. Проверьте разрешение на микрофон.');
    }
  };

  const selectedDeviceAvailable = !selectedDeviceId || devices.some((device) => device.deviceId === selectedDeviceId);

  useEffect(() => {
    if (isBrowserHTTPSMode() || isRemoteInsecureBrowser() || !micOpen || status !== 'ready' || !selectedDeviceId || !selectedDeviceAvailable) return;
    let disposed = false;
    const constraints: MediaStreamConstraints = {
      audio: { deviceId: { exact: selectedDeviceId } },
      video: false,
    };
    void navigator.mediaDevices.getUserMedia(constraints).then((stream) => {
      if (disposed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      previewStream.current = stream;
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (previewStream.current !== stream) return;
          releasePreview();
          setDeviceNotice('Выбранный микрофон отключён. Выберите другое устройство.');
          void refreshDevices(false);
        };
      });
      monitorStream(stream);
    }).catch(() => {
      setMeterLevel(0);
      setDeviceNotice('Не удалось открыть выбранный микрофон. Выберите другое устройство или проверьте разрешение.');
    });
    return () => {
      disposed = true;
      if (previewStream.current) releasePreview();
    };
  }, [micOpen, status, selectedDeviceId, selectedDeviceAvailable]);

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const changed = () => { void refreshDevices(false); };
    navigator.mediaDevices.addEventListener('devicechange', changed);
    return () => navigator.mediaDevices.removeEventListener('devicechange', changed);
  });

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    pendingRecordedAudio.current = null;
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    discardRecognition();
    releaseRecording();
    releasePreview();
    setStatus('ready');
    setNotice(message);
  };

  const createMessageId = () => {
    messageSequence.current += 1;
    return `message-${messageSequence.current}`;
  };

  const stopSpeechPlayback = () => {
    speechRequestToken.current += 1;
    speechRequest.current?.abort();
    speechRequest.current = null;
    if (speechAnalysisFrame.current !== null) cancelAnimationFrame(speechAnalysisFrame.current);
    speechAnalysisFrame.current = null;
    speechMouthSignal.current = initialSpeechMouthState();
    const source = speechSource.current;
    speechSource.current = null;
    if (source) {
      source.onended = null;
      try { source.stop(); } catch { /* the source may have ended */ }
      try { source.disconnect(); } catch { /* already disconnected */ }
    }
    const analyser = speechAnalyser.current;
    speechAnalyser.current = null;
    try { analyser?.disconnect(); } catch { /* already disconnected */ }
    setSpeechPlayingId(null);
    setSpeechPendingId(null);
    setSpeechMouth(null);
  };

  const playSpeech = async (messageId: string, text: string) => {
    stopSpeechPlayback();
    const token = ++speechRequestToken.current;
    setSpeechErrors((current) => {
      const next = { ...current };
      delete next[messageId];
      return next;
    });
    setSpeechPendingId(messageId);
    try {
      const context = speechContext.current ?? new AudioContext();
      speechContext.current = context;
      const resumeAudio = context.resume();
      let buffer = speechBuffers.current.get(messageId);
      if (!buffer) {
        if (!speechDisclosureShown.current) {
          setNotice('При первом озвучивании текст выбранного ответа будет передан облачному провайдеру ElevenLabs. Запись с микрофона не отправляется.');
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          speechDisclosureShown.current = true;
        }
        if (token !== speechRequestToken.current) return;
        const controller = new AbortController();
        speechRequest.current = controller;
        const response = await fetch('/v1/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal,
        });
        if (!response.ok) {
          const error = await response.json().catch(() => ({})) as { code?: string };
          if (error.code === 'tts_not_configured') throw new Error('not-configured');
          throw new Error('synthesis-failed');
        }
        const encoded = await response.arrayBuffer();
        buffer = await context.decodeAudioData(encoded.slice(0));
        if (token !== speechRequestToken.current) return;
        speechBuffers.current.set(messageId, buffer);
      }
      await resumeAudio;
      if (token !== speechRequestToken.current) return;
      const source = context.createBufferSource();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      source.buffer = buffer;
      source.connect(analyser);
      analyser.connect(context.destination);
      speechSource.current = source;
      speechAnalyser.current = analyser;
      source.onended = () => {
        if (speechSource.current !== source) return;
        if (speechAnalysisFrame.current !== null) cancelAnimationFrame(speechAnalysisFrame.current);
        speechAnalysisFrame.current = null;
        speechMouthSignal.current = initialSpeechMouthState();
        speechSource.current = null;
        speechAnalyser.current = null;
        try { source.disconnect(); } catch { /* already disconnected */ }
        try { analyser.disconnect(); } catch { /* already disconnected */ }
        setSpeechPlayingId(null);
        setSpeechMouth(null);
      };
      source.start(0);
      const samples = new Float32Array(analyser.fftSize);
      const samplePlayback = () => {
        if (speechSource.current !== source || speechAnalyser.current !== analyser) return;
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const value of samples) energy += value * value;
        const signal = updateSpeechMouthState(Math.sqrt(energy / samples.length), speechMouthSignal.current);
        speechMouthSignal.current = signal;
        setSpeechMouth({ messageId, level: signal.opening });
        speechAnalysisFrame.current = requestAnimationFrame(samplePlayback);
      };
      speechAnalysisFrame.current = requestAnimationFrame(samplePlayback);
      speechRequest.current = null;
      setSpeechPendingId(null);
      setSpeechPlayingId(messageId);
      setNotice('Воспроизводится выбранный ответ Buddy.');
    } catch (error) {
      if (token !== speechRequestToken.current) return;
      speechRequest.current = null;
      setSpeechPendingId(null);
      const message = error instanceof Error && error.message === 'not-configured'
        ? 'Озвучивание недоступно: облачный поставщик речи не настроен на сервере.'
        : 'Не удалось озвучить ответ. Проверьте подключение и повторите попытку.';
      setSpeechErrors((current) => ({ ...current, [messageId]: message }));
      setNotice(message);
    }
  };

  const generateReply = async (transcript: string, history: DialogueMessage[], level: SpeechLevel, partnerId: string) => {
    setStatus('waiting');
    setWaitingText('Buddy готовит ответ…');
    try {
      const response = await fetch('/v1/replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history, transcript, level, partner_id: partnerId }),
      });
      if (!response.ok) throw new Error('reply generation failed');
      const result = await response.json() as { reply: string };
      setMessages((current) => [...current, { id: createMessageId(), role: 'buddy', text: result.reply, partnerId }]);
      setFailedReply(null);
      setFailedRemoteTurn(null);
      setTranscriptionFailed(false);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch {
      setFailedReply({ transcript, history: [...history], level, partnerId });
      setStatus('ready');
      setNotice('Не удалось получить ответ Buddy. Повторите генерацию без новой записи.');
    }
  };

  const sendRemoteTurn = async (turn: FailedRemoteTurn) => {
    setStatus('waiting');
    setWaitingText('Отправляем запись на сервер Buddy…');
    try {
      const body = new FormData();
      body.append('audio', turn.audio, 'recording.webm');
      body.append('history', JSON.stringify(turn.history));
      body.append('level', turn.level);
      body.append('partner_id', turn.partnerId);
      const savedID = turn.conversationId ?? savedConversationRef.current;
      const response = await fetch(savedID ? `/v1/conversations/${encodeURIComponent(savedID)}/turns` : '/v1/turns', { method: 'POST', body, credentials: 'same-origin', ...(savedID ? { headers: { 'X-Buddy-CSRF': readCookie('buddy_csrf') } } : {}) });
      if (!response.ok) throw new Error('remote turn failed');
      const result = await response.json() as { transcript: string; reply: string; messages?: { id: string; role: 'user' | 'buddy'; text: string }[] };
      const transcript = result.transcript?.trim();
      const reply = result.reply?.trim();
      if (!transcript || !reply) throw new Error('remote turn response incomplete');
      const savedUser = result.messages?.find((message) => message.role === 'user');
      const savedBuddy = result.messages?.find((message) => message.role === 'buddy');
      if (savedUser) {
        sourceAudio.current.delete(turn.messageId);
        sourceAudio.current.set(savedUser.id, turn.audio);
      }
      setMessages((current) => [
        ...current.map((message) => message.id === turn.messageId && message.role === 'user' ? { ...message, id: savedUser?.id ?? message.id, text: transcript } : message),
        { id: savedBuddy?.id ?? createMessageId(), role: 'buddy', text: reply, partnerId: turn.partnerId },
      ]);
      if (account) void refreshPrivateData();
      setFailedRemoteTurn(null);
      setFailedReply(null);
      setTranscriptionFailed(false);
      setStatus('ready');
      setNotice('Реплика распознана и обработана на сервере Buddy.');
    } catch {
      setFailedRemoteTurn(turn);
      setStatus('ready');
      setNotice('Не удалось получить транскрипт и ответ от бэкенда. Повторите отправку записи.');
    }
  };

  const retryRemoteTurn = () => {
    if (!failedRemoteTurn || status === 'waiting') return;
    void sendRemoteTurn(failedRemoteTurn);
  };

  const acceptTranscript = (transcript: string) => {
    const text = transcript.trim();
    setDraftText('');
    if (!text) {
      pendingRecordedAudio.current = null;
      setStatus('ready');
      setTranscriptionFailed(true);
      setNotice('Не удалось разобрать запись. Запишите реплику заново.');
      return;
    }
    setTranscriptionFailed(false);
    const history = recordingHistory.current.map(({ role, text }) => ({ role, text }));
    setReview(null);
    setReviewError('');
    setFailedRemoteTurn(null);
    setWordFeedbackByFinding({});
    setWordFeedbackError({});
    setWordDisclosureId(null);
    setPractice(null);
    const messageId = createMessageId();
    const audio = pendingRecordedAudio.current;
    pendingRecordedAudio.current = null;
    if (audio?.size) sourceAudio.current.set(messageId, audio);
    setMessages((current) => [...current, { id: messageId, role: 'user', text }]);
    setNotice('Buddy готовит ответ…');
    if (window.location.protocol === 'https:' || savedConversationRef.current) {
      if (!audio?.size) {
        setStatus('ready');
        setNotice('Исходная запись недоступна для отправки на HTTPS-бэкенд. Запишите реплику заново.');
        return;
      }
      const turn = { audio, history, level: recordingLevel.current, partnerId: recordingPartnerId.current, messageId, conversationId: savedConversationRef.current ?? undefined };
      setFailedRemoteTurn(turn);
      void sendRemoteTurn(turn);
      return;
    }
    void generateReply(text, history, recordingLevel.current, recordingPartnerId.current);
  };

  const retryReply = () => {
    if (!failedReply || status === 'waiting') return;
    void generateReply(failedReply.transcript, failedReply.history, failedReply.level, failedReply.partnerId);
  };

  const requestReview = async () => {
    if (status !== 'ready' || failedReply || failedRemoteTurn || !messages.some((message) => message.role === 'buddy')) return;
    setReviewLoading(true);
    setReviewError('');
    try {
      const turns: ReviewTurn[] = messages.map(({ id, role, text }) => ({ message_id: id, role, text }));
      const savedID = savedConversationRef.current;
      const response = await fetch(savedID ? `/v1/conversations/${encodeURIComponent(savedID)}/review` : '/v1/reviews', {
        method: 'POST',
        headers: savedID ? { 'X-Buddy-CSRF': readCookie('buddy_csrf') } : { 'Content-Type': 'application/json' },
        ...(savedID ? {} : { body: JSON.stringify({ turns }) }),
      });
      if (!response.ok) throw new Error('review generation failed');
      setReview(await response.json() as Review);
      if (savedID) void refreshPrivateData();
      setNotice('Итоговый разбор готов.');
    } catch {
      setReviewError('Не удалось получить разбор. Разговор сохранён — попробуйте ещё раз.');
    } finally {
      setReviewLoading(false);
    }
  };

  const requestWordFeedback = async (item: Review['corrections'][number]) => {
    const audio = sourceAudio.current.get(item.source_message_id);
    const source = messages.find((message) => message.id === item.source_message_id && message.role === 'user');
    if (!audio || !source || wordFeedbackLoadingId) return;
    setWordFeedbackLoadingId(item.id);
    setWordFeedbackError((current) => ({ ...current, [item.id]: '' }));
    try {
      const body = new FormData();
      body.append('message_id', item.source_message_id);
      body.append('transcript', source.text);
      body.append('quote', item.quote);
      body.append('correction', item.correction);
      body.append('audio', audio, 'recording.webm');
      const response = await fetch('/v1/reviews/words', { method: 'POST', body });
      if (!response.ok) throw new Error('word feedback unavailable');
      const feedback = await response.json() as WordFeedback;
      if (feedback.source_message_id !== item.source_message_id) throw new Error('word feedback source mismatch');
      setWordFeedbackByFinding((current) => ({ ...current, [item.id]: feedback }));
      setWordDisclosureId(null);
    } catch {
      setWordFeedbackError((current) => ({ ...current, [item.id]: 'Не удалось привязать замечание к записи. Повторите попытку.' }));
    } finally {
      setWordFeedbackLoadingId(null);
    }
  };

  const toPracticeFinding = (item: Review['corrections'][number]): PracticeFinding => ({
    finding_id: item.id,
    source_message_id: item.source_message_id,
    category: item.category,
    quote: item.quote,
    correction: item.correction,
    explanation: item.explanation,
  });

  const startPractice = (item: Review['corrections'][number]) => {
    const finding = toPracticeFinding(item);
    setPractice({ finding: item, attempt: 1, answer: '', loading: true });
    void fetch('/v1/practice/exercises', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ finding }),
    }).then(async (response) => {
      if (!response.ok) throw new Error('exercise unavailable');
      const exercise = await response.json() as PracticeExercise;
      setPractice({ finding: item, ...exercise, attempt: exercise.attempt, answer: '', loading: false, can_retry: true });
    }).catch(() => {
      setPractice({ finding: item, attempt: 1, answer: '', loading: false, error: 'Не удалось подготовить упражнение. Исходный разбор сохранён.', retryKind: 'exercise' });
    });
  };

  const retryPracticeExercise = () => {
    const current = practice;
    if (!current || current.loading) return;
    const nextAttempt = current.exercise_id ? current.attempt + 1 : 1;
    const body = {
      finding: toPracticeFinding(current.finding),
      target_skill: current.target_skill,
      exercise_id: current.exercise_id,
      attempt: nextAttempt,
      previous_prompt: current.prompt,
    };
    setPractice({ ...current, loading: true, error: undefined, retryKind: undefined });
    void fetch('/v1/practice/exercises', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (response) => {
      if (!response.ok) throw new Error('exercise unavailable');
      const exercise = await response.json() as PracticeExercise;
      setPractice({ finding: current.finding, ...exercise, answer: '', loading: false, can_retry: true });
    }).catch(() => {
      setPractice({ ...current, loading: false, error: 'Не удалось подготовить следующую попытку. Повторите ещё раз.', retryKind: 'exercise' });
    });
  };

  const submitPracticeAnswer = () => {
    const current = practice;
    if (!current?.exercise_id || !current.target_skill || !current.prompt || !current.answer.trim() || current.loading) return;
    setPractice({ ...current, loading: true, error: undefined, retryKind: undefined });
    void fetch(`/v1/practice/exercises/${encodeURIComponent(current.exercise_id)}/attempts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        exercise_id: current.exercise_id,
        finding: toPracticeFinding(current.finding),
        target_skill: current.target_skill,
        prompt: current.prompt,
        attempt: current.attempt,
        answer: current.answer,
      }),
    }).then(async (response) => {
      if (!response.ok) throw new Error('answer unavailable');
      const result = await response.json() as { feedback: PracticeFeedback; can_retry: boolean };
      setPractice({ ...current, loading: false, feedback: result.feedback, can_retry: result.can_retry });
    }).catch(() => {
      setPractice({ ...current, loading: false, error: 'Не удалось проверить ответ. Ваш ответ сохранён в упражнении.', retryKind: 'answer' });
    });
  };

  const playSourceAudio = async (feedback: WordFeedback) => {
    const audio = sourceAudio.current.get(feedback.source_message_id);
    if (!audio) return;
    stopSpeechPlayback();
    const token = speechRequestToken.current;
    setSpeechPendingId(feedback.source_message_id);
    try {
      const context = speechContext.current ?? new AudioContext();
      speechContext.current = context;
      const resumeAudio = context.resume();
      let buffer = sourceAudioBuffers.current.get(feedback.source_message_id);
      if (!buffer) {
        buffer = await context.decodeAudioData((await audio.arrayBuffer()).slice(0));
        if (token !== speechRequestToken.current) return;
        sourceAudioBuffers.current.set(feedback.source_message_id, buffer);
      }
      await resumeAudio;
      if (token !== speechRequestToken.current) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      speechSource.current = source;
      setSpeechPendingId(null);
      setSpeechPlayingId(feedback.source_message_id);
      source.onended = () => {
        if (speechSource.current !== source) return;
        speechSource.current = null;
        try { source.disconnect(); } catch { /* already disconnected */ }
        setSpeechPlayingId(null);
      };
      if (feedback.full_turn || feedback.start_ms === undefined || feedback.end_ms === undefined) {
        source.start(0);
      } else {
        source.start(0, feedback.start_ms / 1000, (feedback.end_ms - feedback.start_ms) / 1000);
      }
    } catch {
      if (token === speechRequestToken.current) {
        setSpeechPendingId(null);
        setSpeechErrors((current) => ({ ...current, [feedback.source_message_id]: 'Не удалось воспроизвести исходную запись.' }));
      }
    }
  };

  const startNewConversation = () => {
    stopSpeechPlayback();
    speechBuffers.current.clear();
    sourceAudio.current.clear();
    sourceAudioBuffers.current.clear();
    pendingRecordedAudio.current = null;
    setWordFeedbackByFinding({});
    setWordFeedbackError({});
    setWordDisclosureId(null);
    setPractice(null);
    setSpeechErrors({});
    setMessages([]);
    setSavedConversationID(null);
    savedConversationRef.current = null;
    setReview(null);
    setReviewError('');
    setFailedReply(null);
    setFailedRemoteTurn(null);
    setSuggestedQuestion('');
    previousQuestion.current = '';
    setNotice('Новый разговор начат.');
  };

  const suggestQuestion = () => {
    const choices = warmupQuestions.filter((question) => question !== previousQuestion.current);
    const question = choices[Math.floor(Math.random() * choices.length)];
    previousQuestion.current = question;
    setSuggestedQuestion(question);
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || reviewLoading || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    if (!selectedDeviceAvailable) {
      setNotice('Выбранный микрофон недоступен. Выберите другое устройство.');
      return;
    }
    const browserMode = isBrowserHTTPSMode();
    if (isRemoteInsecureBrowser()) {
      setBrowserMicRecovery(false);
      setNotice('Для записи откройте Buddy по HTTPS. Браузер не разрешает микрофон на этом адресе.');
      return;
    }
    if (browserMode) {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setBrowserMicRecovery(false);
        setNotice('Для записи откройте Buddy по HTTPS в поддерживаемом браузере: доступ к микрофону здесь недоступен.');
        return;
      }
      if (typeof MediaRecorder === 'undefined' || typeof AudioContext === 'undefined') {
        setBrowserMicRecovery(false);
        setNotice('Этот браузер не поддерживает запись аудио. Откройте Buddy в актуальном браузере и попробуйте снова.');
        return;
      }
      const browserMimeType = ['audio/webm;codecs=opus', 'audio/webm'].find((type) => MediaRecorder.isTypeSupported(type));
      if (!browserMimeType) {
        setBrowserMicRecovery(false);
        setNotice('Этот браузер не может записать поддерживаемый аудиофайл. Откройте Buddy в актуальном браузере.');
        return;
      }
      setBrowserMicRecovery(false);
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setNotice('Браузер не предоставляет доступ к микрофону. Используйте поддерживаемый браузер.');
      return;
    }
    stopSpeechPlayback();
    releasePreview();
    setMicOpen(false);
    const token = ++sessionToken.current;
    pendingRecordedAudio.current = null;
    cancelled.current = false;
    finalized.current = false;
    setTranscriptionFailed(false);
    recordingLevel.current = difficulty;
    recordingPartnerId.current = selectedPartnerId;
    recordingHistory.current = messages.map(({ role, text }) => ({ role, text }));
    pendingStart.current = { token, fromSpace };
    try {
      const audio: boolean | MediaTrackConstraints = selectedDeviceId
        ? { deviceId: { exact: selectedDeviceId } }
        : true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      recordingStream.current = stream;
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (recordingStream.current !== stream) return;
          cancelRecording('Микрофон отключён. Запись отменена; выберите другое устройство.');
          void refreshDevices(false);
        };
      });
      monitorStream(stream);

      let activeWorker: Worker | null = null;
      if (!browserMode) {
        const worker = recognitionWorker.current ?? new Worker(new URL('../workers/speech-recognition.worker.ts', import.meta.url), { type: 'module' });
        recognitionWorker.current = worker;
        activeWorker = worker;
        activeRecognitionSession.current = token;
        worker.onmessage = (event: MessageEvent<{ type: string; text?: string; progress?: number }>) => {
        const message = event.data as { type: string; text?: string; progress?: number; session?: number };
        if (message.session !== sessionToken.current || cancelled.current) return;
        if (message.type === 'loading') {
          const progress = typeof message.progress === 'number' ? ` (${message.progress}%)` : '';
          setNotice(`Загружается локальная модель распознавания${progress}. Аудио остаётся на устройстве.`);
          return;
        }
        if (message.type === 'ready') {
          setNotice('Идёт запись. Аудио распознаётся на устройстве.');
          return;
        }
        if (message.type === 'partial') {
          setDraftText(message.text ?? '');
          return;
        }
        if (message.type === 'final') {
          if (finalized.current) return;
          finalized.current = true;
          activeRecognitionSession.current = null;
          acceptTranscript(message.text ?? '');
          return;
        }
        if (message.type === 'error') {
          cancelRecording(message.text || 'Локальное распознавание завершилось ошибкой. Попробуйте ещё раз.');
        }
        };
        worker.onerror = () => {
          if (recognitionWorker.current === worker) recognitionWorker.current = null;
          worker.terminate();
          cancelRecording('Не удалось запустить локальное распознавание. Попробуйте ещё раз.');
        };
        worker.postMessage({ type: 'start', session: token });

        const context = new AudioContext({ sampleRate: 16000 });
        recognitionContext.current = context;
        await context.resume();
        if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
          discardRecognition();
          releaseRecording();
          recordingStream.current?.getTracks().forEach((track) => track.stop());
          recordingStream.current = null;
          return;
        }
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(1024, 1, 1);
        const silencer = context.createGain();
        silencer.gain.value = 0;
        recognitionSource.current = source;
        recognitionProcessor.current = processor;
        recognitionSilencer.current = silencer;
        processor.onaudioprocess = (event) => {
          if (token !== sessionToken.current || cancelled.current || recognitionWorker.current !== worker) return;
          const samples = resampleTo16k(event.inputBuffer.getChannelData(0), context.sampleRate);
          if (samples.length) worker.postMessage({ type: 'audio', session: token, samples }, [samples.buffer]);
        };
        source.connect(processor);
        processor.connect(silencer);
        silencer.connect(context.destination);
      }
      pendingStart.current = null;
      const browserMimeType = browserMode ? ['audio/webm;codecs=opus', 'audio/webm'].find((type) => MediaRecorder.isTypeSupported(type)) : undefined;
      const mediaRecorder = browserMimeType ? new MediaRecorder(stream, { mimeType: browserMimeType }) : new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        cancelRecording('Запись прервалась. Попробуйте ещё раз.');
        releaseRecording();
        recorder.current = null;
      };
      mediaRecorder.onstop = () => {
        releaseRecording();
        stopRecognitionCapture();
        recorder.current = null;
        if (cancelled.current) {
          chunks.current = [];
          return;
        }
        const audioBlob = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        chunks.current = [];
        if (!audioBlob.size) {
          pendingRecordedAudio.current = null;
          discardRecognition();
          setStatus('ready');
          setNotice('Не удалось записать звук. Попробуйте ещё раз.');
          return;
        }
        if (browserMode) {
          const history = recordingHistory.current.map(({ role, text }) => ({ role, text }));
          const messageId = createMessageId();
          const turn: FailedRemoteTurn = { audio: audioBlob, history, level: recordingLevel.current, partnerId: recordingPartnerId.current, messageId, conversationId: savedConversationRef.current ?? undefined };
          sourceAudio.current.set(messageId, audioBlob);
          setReview(null);
          setReviewError('');
          setFailedReply(null);
          setWordFeedbackByFinding({});
          setWordFeedbackError({});
          setWordDisclosureId(null);
          setPractice(null);
          setMessages((current) => [...current, { id: messageId, role: 'user', text: 'Распознаём запись на сервере Buddy…' }]);
          setFailedRemoteTurn(turn);
          void sendRemoteTurn(turn);
          return;
        }
        pendingRecordedAudio.current = audioBlob;
        if (!activeWorker) {
          pendingRecordedAudio.current = null;
          setStatus('ready');
          setNotice('Локальное распознавание недоступно. Попробуйте начать запись заново.');
          return;
        }
        setWaitingText('Завершаем распознавание…');
        setStatus('waiting');
        setNotice('Завершаем распознавание речи…');
        activeWorker.postMessage({ type: 'finish', session: token });
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch (error) {
      if (token !== sessionToken.current) {
        discardRecognition();
        releaseRecording();
        return;
      }
      pendingStart.current = null;
      discardRecognition();
      releaseRecording();
      setStatus('ready');
      if (browserMode && error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
        setBrowserMicRecovery(true);
        setNotice('Браузер не разрешил микрофон. В настройках сайта разрешите доступ к микрофону для Buddy, затем повторите запись.');
      } else if (browserMode) {
        setBrowserMicRecovery(true);
        setNotice('Не удалось открыть микрофон. Проверьте разрешение и подключение устройства, затем повторите запись.');
      } else {
        setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
      }
    }
  };

  const loadAccount = async (): Promise<AccountView | null> => {
    const response = await fetch('/v1/account', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) {
      if (activeAccountID.current) clearAccountConversation();
      activeAccountID.current = null;
      setAccount(null);
      setAccountReady(false);
      setAccountStatus('signed-out');
      return null;
    }
    if (!response.ok) throw new Error('account unavailable');
    const restored = await response.json() as AccountView;
    if (!restored.id || !['simple', 'advanced'].includes(restored.response_difficulty)) throw new Error('invalid account response');
    if (activeAccountID.current && activeAccountID.current !== restored.id) clearAccountConversation();
    activeAccountID.current = restored.id;
    setDifficulty(restored.response_difficulty);
    setSelectedPartnerId(restored.conversation_partner);
    setAccount(restored);
    setAccountReady(true);
    setAccountStatus('signed-in');
    setAccountNotice('');
    void refreshPrivateData();
    return restored;
  };

  const refreshPrivateData = async () => {
    if (!activeAccountID.current) return;
    const token = ++privateDataRefreshToken.current;
    try {
      const [conversationsResponse, memoryResponse, statsResponse] = await Promise.all([
        fetch('/v1/conversations', { credentials: 'same-origin', cache: 'no-store' }),
        fetch('/v1/memory', { credentials: 'same-origin', cache: 'no-store' }),
        fetch('/v1/statistics/errors', { credentials: 'same-origin', cache: 'no-store' }),
      ]);
      if (token !== privateDataRefreshToken.current || !activeAccountID.current) return;
      if (conversationsResponse.ok) setSavedConversations(await conversationsResponse.json() as SavedConversation[]);
      if (memoryResponse.ok) {
        const state = await memoryResponse.json() as { enabled: boolean; facts: MemoryFact[] };
        setMemoryEnabled(state.enabled);
        setMemoryFacts(state.facts ?? []);
      }
      if (statsResponse.ok) setErrorStatistics(await statsResponse.json() as ErrorStatistic[]);
    } catch {
      setMemoryNotice('Не удалось обновить сохранённые данные. Проверьте подключение и повторите попытку.');
    }
  };

  const saveConversation = async () => {
    if (!account || !accountReady || messages.length < 2) return;
    try {
      const turns = await Promise.all(messages.map(async (message) => {
        if (message.role !== 'user') return { role: message.role, text: message.text };
        const recording = sourceAudio.current.get(message.id);
        if (!recording) throw new Error('missing source recording');
        const encoded = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error('recording read failed'));
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
          reader.readAsDataURL(recording);
        });
        return { role: message.role, text: message.text, audio_base64: encoded };
      }));
      const response = await fetch('/v1/conversations', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Buddy-CSRF': readCookie('buddy_csrf') },
        body: JSON.stringify({ title: messages.find((message) => message.role === 'user')?.text.slice(0, 80) ?? 'Разговор с Buddy', turns }),
      });
      if (!response.ok) throw new Error('conversation save failed');
      const saved = await response.json() as SavedConversation;
      const serverMessages = saved.messages ?? [];
      const nextMessages = messages.map((message, index) => {
        const savedMessage = serverMessages[index];
        if (!savedMessage) return message;
        if (message.role === 'user') {
          const audio = sourceAudio.current.get(message.id);
          sourceAudio.current.delete(message.id);
          if (audio) sourceAudio.current.set(savedMessage.id, audio);
        }
        return { ...message, id: savedMessage.id };
      });
      setMessages(nextMessages);
      setSavedConversationID(saved.id);
      savedConversationRef.current = saved.id;
      setSaveDisclosureOpen(false);
      setNotice('Разговор и исходные записи сохранены в аккаунте.');
      await refreshPrivateData();
    } catch {
      setNotice('Не удалось сохранить разговор и исходные записи. Проверьте подключение и попробуйте ещё раз.');
    }
  };

  const openSavedConversation = async (id: string) => {
    try {
      const response = await fetch(`/v1/conversations/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('conversation unavailable');
      const saved = await response.json() as SavedConversation;
      setMessages((saved.messages ?? []).map((message) => ({ id: message.id, role: message.role, text: message.text })));
      setSavedConversationID(saved.id);
      savedConversationRef.current = saved.id;
      setReview(null);
      setReviewError('');
      setPractice(null);
      setNotice('Сохранённый разговор открыт. Новые реплики продолжат его серверный контекст.');
    } catch {
      setAccountNotice('Не удалось открыть разговор. Обновите список и попробуйте снова.');
    }
  };

  const deleteSavedConversation = async (id: string) => {
    if (!window.confirm('Удалить разговор и сохранённые исходные аудиозаписи?')) return;
    try {
      const response = await fetch(`/v1/conversations/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Buddy-CSRF': readCookie('buddy_csrf') } });
      if (!response.ok) throw new Error('conversation delete failed');
      if (savedConversationRef.current === id) startNewConversation();
      await refreshPrivateData();
      setNotice('Разговор удалён. Доступ к его аудиозаписям отозван.');
    } catch {
      setAccountNotice('Не удалось удалить разговор. Попробуйте ещё раз.');
    }
  };

  const playSavedAudio = async (messageID: string, conversationID: string) => {
    if (!sourceAudio.current.has(messageID)) {
      try {
        const response = await fetch(`/v1/conversations/${encodeURIComponent(conversationID)}/messages/${encodeURIComponent(messageID)}/audio`, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new Error('audio unavailable');
        sourceAudio.current.set(messageID, await response.blob());
      } catch {
        setNotice('Не удалось загрузить исходную аудиозапись этого слова.');
        return;
      }
    }
    void playSourceAudio({ source_message_id: messageID, word: '', token_index: 0, occurrence_index: 0, full_turn: true, recognition_uncertain: false });
  };

  const updateMemoryEnabled = async (enabled: boolean) => {
    privateDataRefreshToken.current += 1;
    try {
      const response = await fetch('/v1/memory', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Buddy-CSRF': readCookie('buddy_csrf') }, body: JSON.stringify({ enabled }) });
      if (!response.ok) throw new Error('memory setting failed');
      const state = await response.json() as { enabled: boolean; facts: MemoryFact[] };
      setMemoryEnabled(state.enabled); setMemoryFacts(state.facts); setMemoryNotice(state.enabled ? 'Память включена.' : 'Память выключена; сохранённые факты не будут использоваться.');
    } catch { setMemoryNotice('Не удалось сохранить настройку памяти. Проверьте подключение и повторите попытку.'); }
  };

  const editMemoryFact = async (fact: MemoryFact) => {
    const value = window.prompt('Исправить запомненный факт', fact.value);
    if (value === null || !value.trim()) return;
    try {
      const response = await fetch(`/v1/memory/facts/${encodeURIComponent(fact.id)}`, { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Buddy-CSRF': readCookie('buddy_csrf') }, body: JSON.stringify({ value: value.trim() }) });
      if (!response.ok) throw new Error('memory fact update failed');
      await refreshPrivateData();
    } catch { setMemoryNotice('Не удалось исправить факт. Попробуйте ещё раз.'); }
  };

  const deleteMemoryFact = async (fact: MemoryFact) => {
    try {
      const response = await fetch(`/v1/memory/facts/${encodeURIComponent(fact.id)}`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Buddy-CSRF': readCookie('buddy_csrf') } });
      if (!response.ok) throw new Error('memory fact delete failed');
      setMemoryFacts((current) => current.filter((item) => item.id !== fact.id));
    } catch { setMemoryNotice('Не удалось удалить факт. Попробуйте ещё раз.'); }
  };

  const openErrorSources = async (category: string) => {
    setSelectedErrorCategory(category);
    try {
      const response = await fetch(`/v1/statistics/errors/${encodeURIComponent(category)}/sources`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('statistics unavailable');
      setErrorSources(await response.json() as ErrorSource[]);
    } catch { setErrorSources([]); }
  };

  const openErrorSource = async (source: ErrorSource) => {
    await openSavedConversation(source.conversation_id);
    window.setTimeout(() => {
      const element = document.querySelector(`[data-message-id="${CSS.escape(source.source_message_id)}"]`);
      element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      element?.classList.add('source-highlight');
      window.setTimeout(() => element?.classList.remove('source-highlight'), 1800);
    }, 100);
  };

  const saveAccountSettings = async (nextDifficulty: SpeechLevel, nextPartner: string) => {
    if (!account || !accountReady) return;
    const csrf = readCookie('buddy_csrf');
    if (!csrf) {
      setAccountNotice('Не удалось проверить сессию. Обновите страницу и войдите снова.');
      return;
    }
    try {
      const response = await fetch('/v1/account/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Buddy-CSRF': csrf },
        body: JSON.stringify({ response_difficulty: nextDifficulty, conversation_partner: nextPartner }),
      });
      if (response.status === 401) {
        await loadAccount();
        return;
      }
      if (!response.ok) throw new Error('settings update failed');
      setAccountNotice('Настройки аккаунта сохранены.');
    } catch {
      setAccountNotice('Не удалось сохранить настройки аккаунта. Проверьте подключение и повторите изменение.');
    }
  };

  const signIn = async () => {
    setAccountNotice('');
    setAccountStatus('signing-in');
    if (window.buddyAuth) {
      try {
        await window.buddyAuth.signIn();
        await loadAccount();
      } catch {
        setAccountStatus('signed-out');
        setAccountNotice('Не удалось войти. Проверьте подключение и попробуйте ещё раз.');
      }
      return;
    }
    if (isElectronClient()) {
      setAccountStatus('signed-out');
      setAccountNotice('Вход недоступен. Перезапустите приложение и попробуйте снова.');
      return;
    }
    window.location.assign('/v1/auth/login');
  };

  const signOut = async () => {
    if (!account) return;
    const csrf = readCookie('buddy_csrf');
    if (!csrf) {
      setAccountNotice('Не удалось завершить сессию. Обновите страницу и повторите выход.');
      return;
    }
    try {
      const response = await fetch('/v1/auth/logout', {
        method: 'POST', credentials: 'same-origin', headers: { 'X-Buddy-CSRF': csrf },
      });
      if (!response.ok && response.status !== 401) throw new Error('logout failed');
      clearAccountConversation();
      activeAccountID.current = null;
      setAccount(null);
      setAccountReady(false);
      setAccountStatus('signed-out');
      setAccountNotice('Вы вышли из аккаунта.');
    } catch {
      setAccountNotice('Не удалось выйти. Проверьте подключение и повторите попытку.');
    }
  };

  useEffect(() => {
    let disposed = false;
    void loadAccount().catch(() => {
      if (disposed) return;
      setAccount(null);
      setAccountReady(false);
      setAccountStatus('signed-out');
      setAccountNotice('Не удалось проверить аккаунт. Попробуйте обновить страницу.');
    });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (isBrowserHTTPSMode()) setNotice('Запись и обработка речи выполняются на HTTPS-бэкенде Buddy. Ключи речевых провайдеров остаются на сервере.');
    else if (window.location.protocol === 'https:') setNotice('Речь распознаётся на устройстве, ответ готовит HTTPS-бэкенд Buddy. Ключи речевых провайдеров остаются на сервере.');
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    let disposed = false;
    void fetch('/v1/partners').then((response) => {
      if (!response.ok) throw new Error('partner catalog unavailable');
      return response.json() as Promise<Partner[]>;
    }).then((profiles) => {
      if (!disposed) setPartners(profiles);
    }).catch(() => {
      if (!disposed) setNotice('Не удалось загрузить список собеседников. Перезапустите Buddy и попробуйте снова.');
    });
    return () => { disposed = true; };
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
      } else {
        releasePreview();
      }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const disposeSpeechPlayback = () => {
    speechRequestToken.current += 1;
    speechRequest.current?.abort();
    speechRequest.current = null;
    const activeSpeechSource = speechSource.current;
    speechSource.current = null;
    if (speechAnalysisFrame.current !== null) cancelAnimationFrame(speechAnalysisFrame.current);
    speechAnalysisFrame.current = null;
    speechMouthSignal.current = initialSpeechMouthState();
    if (activeSpeechSource) {
      activeSpeechSource.onended = null;
      try { activeSpeechSource.stop(); } catch { /* the source may have ended */ }
      try { activeSpeechSource.disconnect(); } catch { /* already disconnected */ }
    }
    speechAnalyser.current?.disconnect();
    speechAnalyser.current = null;
    speechBuffers.current.clear();
    sourceAudio.current.clear();
    sourceAudioBuffers.current.clear();
    pendingRecordedAudio.current = null;
    const playbackContext = speechContext.current;
    speechContext.current = null;
    if (playbackContext && playbackContext.state !== 'closed') void playbackContext.close().catch(() => undefined);
  };

  useEffect(() => {
    window.addEventListener('beforeunload', disposeSpeechPlayback);
    return () => {
      window.removeEventListener('beforeunload', disposeSpeechPlayback);
      disposeSpeechPlayback();
    recorder.current?.stream.getTracks().forEach((track) => track.stop());
    previewStream.current?.getTracks().forEach((track) => track.stop());
    if (recognitionWorker.current) {
      if (activeRecognitionSession.current !== null) recognitionWorker.current.postMessage({ type: 'cancel', session: activeRecognitionSession.current });
      recognitionWorker.current.terminate();
    }
    recognitionProcessor.current?.disconnect();
    recognitionSource.current?.disconnect();
    recognitionSilencer.current?.disconnect();
    const recognitionAudio = recognitionContext.current;
    if (recognitionAudio && recognitionAudio.state !== 'closed') void recognitionAudio.close().catch(() => undefined);
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current);
    const context = meterContext.current;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    };
  }, []);

  const historyFull = messages.length >= maxHistoryMessages;

  const copyMessage = async (text: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      setCopyNotice('Реплика скопирована.');
    } catch {
      setCopyNotice('Не удалось скопировать реплику.');
    }
  };

  const exportConversation = () => {
    let objectUrl: string | null = null;
    try {
      const markdown = [
        '# Разговор с Buddy',
        ...messages.map((message) => `## ${message.role === 'user' ? 'Вы' : 'Buddy'}\n\n${message.text}`),
      ].join('\n\n');
      const file = new Blob([`${markdown}\n`], { type: 'text/markdown;charset=utf-8' });
      objectUrl = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = 'buddy-conversation.md';
      document.body.append(link);
      link.click();
      link.remove();
      const downloadUrl = objectUrl;
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
      objectUrl = null;
      setNotice('Разговор экспортирован.');
    } catch {
      setNotice('Не удалось экспортировать разговор. Попробуйте ещё раз.');
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  };

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="account-controls" aria-label="Аккаунт" aria-busy={accountStatus === 'loading' || accountStatus === 'signing-in'}>
        {accountStatus === 'loading' ? <span>Проверяем аккаунт…</span> : account ? <>
          <span>{account.display_name || account.email}</span>
          <button type="button" onClick={() => void signOut()} disabled={status !== 'ready'}>Выйти</button>
        </> : <button type="button" onClick={() => void signIn()} disabled={accountStatus === 'signing-in' || status !== 'ready'}>{accountStatus === 'signing-in' ? 'Входим…' : 'Войти'}</button>}
        {accountNotice && <small role="status">{accountNotice}</small>}
      </div>
      {account && messages.length >= 2 && !savedConversationID && <button type="button" onClick={() => setSaveDisclosureOpen(true)}>Сохранить разговор</button>}
      {account && savedConversationID && <button type="button" onClick={() => void deleteSavedConversation(savedConversationID)}>Удалить сохранённый разговор</button>}
      <label className="difficulty-control">Уровень ответов
        <select aria-label="Уровень речи Buddy" value={difficulty} onChange={(event) => {
          const next = event.target.value as SpeechLevel;
          setDifficulty(next);
          void saveAccountSettings(next, selectedPartnerId);
        }}>
          <option value="simple">Простой</option>
          <option value="advanced">Сложный</option>
        </select>
      </label>
      <button disabled={status === 'recording'} onClick={() => {
        const next = !micOpen;
        setMicOpen(next);
        if (next) void refreshDevices(isElectronClient());
        else releasePreview();
      }}>{micOpen ? 'Скрыть микрофоны' : 'Настроить микрофон'}</button>
      {messages.length > 0 && <button onClick={startNewConversation}>Новый разговор</button>}
      {messages.length > 0 && <button onClick={() => void requestReview()} disabled={status !== 'ready' || Boolean(failedReply) || Boolean(failedRemoteTurn) || reviewLoading || !messages.some((message) => message.role === 'buddy')}>{reviewLoading ? 'Готовим разбор…' : review ? 'Обновить разбор' : 'Получить разбор'}</button>}
      <button onClick={exportConversation}>Экспортировать разговор</button>
    </header>
    {saveDisclosureOpen && <section className="private-panel save-disclosure" role="dialog" aria-modal="true" aria-label="Сохранение разговора">
      <h2>Сохранить разговор в аккаунте?</h2>
      <p>На сервере Buddy в вашем аккаунте будут сохранены исходные аудиозаписи отправленных реплик, их транскрипты и ответы Buddy. Вы сможете открыть и продолжить разговор на другом устройстве, а также удалить его вместе с аудиозаписями.</p>
      <button type="button" onClick={() => void saveConversation()}>Сохранить разговор и записи</button>
      <button type="button" onClick={() => setSaveDisclosureOpen(false)}>Не сохранять</button>
    </section>}
    {account && <section className="private-panel" aria-label="Сохранённые разговоры">
      <h2>История аккаунта</h2>
      {savedConversations.length === 0 ? <p>Сохранённых разговоров пока нет.</p> : <ul>{savedConversations.map((conversation) => <li key={conversation.id}>
        <button type="button" onClick={() => void openSavedConversation(conversation.id)} aria-current={savedConversationID === conversation.id ? 'true' : undefined}>{conversation.title || 'Разговор с Buddy'}</button>
        <button type="button" aria-label={`Удалить ${conversation.title || 'разговор'}`} onClick={() => void deleteSavedConversation(conversation.id)}>Удалить</button>
      </li>)}</ul>}
    </section>}
    {account && <section className="private-panel" aria-label="Память между чатами">
      <h2>Память между чатами</h2>
      <label><input type="checkbox" checked={memoryEnabled} onChange={(event) => void updateMemoryEnabled(event.target.checked)} /> Запоминать явно сообщённые факты и предпочтения</label>
      <p>Память выключена по умолчанию. Buddy сохраняет только факты с подтверждающей цитатой из вашей реплики.</p>
      {memoryFacts.map((fact) => <article className="memory-fact" key={fact.id}>
        <p><strong>{fact.value}</strong></p><blockquote lang="en">{fact.source_quote}</blockquote>
        <button type="button" onClick={() => void editMemoryFact(fact)}>Исправить</button>
        <button type="button" onClick={() => void deleteMemoryFact(fact)}>Удалить</button>
      </article>)}
      {memoryNotice && <small role="status">{memoryNotice}</small>}
    </section>}
    {account && <section className="private-panel" aria-label="Повторяющиеся ошибки">
      <h2>Повторяющиеся ошибки</h2>
      {!errorStatistics.some((item) => item.user_word_count > 0) ? <p>Статистика появится после разбора сохранённого разговора.</p> : <table>
        <thead><tr><th>Категория</th><th>Ошибок</th><th>На 100 слов</th></tr></thead>
        <tbody>{errorStatistics.map((item) => <tr key={item.category}><th><button type="button" onClick={() => void openErrorSources(item.category)}>{item.category}</button></th><td>{item.finding_count}</td><td>{item.rate_available ? item.rate_per_100_words.toFixed(1) : 'Недостаточно данных'}</td></tr>)}</tbody>
      </table>}
      {selectedErrorCategory && <div className="error-sources"><h3>Источники: {selectedErrorCategory}</h3>{errorSources.length === 0 ? <p>Для категории пока нет сохранённых замечаний.</p> : <ul>{errorSources.map((source) => <li key={`${source.conversation_id}-${source.finding_id}`}><button type="button" lang="en" onClick={() => void openErrorSource(source)}>{source.quote}</button></li>)}</ul>}</div>}
    </section>}
    <section className="partner-picker" aria-label="Выбор собеседника">
      <h2>С кем поговорим?</h2>
      <div className="partner-options">
        {partners.map((partner) => <button
          className={`partner-option${selectedPartnerId === partner.id ? ' selected' : ''}`}
          key={partner.id}
          type="button"
          aria-pressed={selectedPartnerId === partner.id}
          disabled={status !== 'ready'}
          onClick={() => {
            setSelectedPartnerId(partner.id);
            void saveAccountSettings(difficulty, partner.id);
          }}
        >
          <img src={partner.avatar} width="56" height="56" alt="" />
          <span className="partner-details"><strong>{partner.name}</strong><small>{partner.description}</small></span>
        </button>)}
      </div>
    </section>
    {(micOpen || status === 'recording') && <section className="microphone-panel" aria-label="Настройки микрофона">
      <label>Микрофон
      <select aria-label="Выбранный микрофон" value={selectedDeviceId} disabled={status === 'recording'} onChange={(event) => { setSelectedDeviceId(event.target.value); setDeviceNotice(''); }}>
          {devices.map((device, index) => <option value={device.deviceId} key={device.deviceId}>{device.label || `Микрофон ${index + 1}`}{device.deviceId === selectedDeviceId ? ' — выбран' : ''}</option>)}
        </select>
      </label>
      <span>{selectedDeviceId && selectedDeviceAvailable ? 'Измеряется выбранный микрофон' : 'Нет выбранного микрофона'}</span>
      {deviceNotice && <small role="status">{deviceNotice}</small>}
    </section>}
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty-state">
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        {suggestedQuestion && <aside className="topic-suggestion" aria-label="Вопрос для разминки"><span>Вопрос для разминки</span><p lang="en">{suggestedQuestion}</p></aside>}
        <button onClick={suggestQuestion}>{suggestedQuestion ? 'Другой вопрос' : 'Предложить вопрос'}</button>
      </div> : messages.map((message, index) => {
        const partner = message.role === 'buddy'
          ? partners.find((profile) => profile.id === (message.partnerId ?? 'teacher'))
          : undefined;
        return <article className={`message ${message.role}`} data-message-id={message.id} key={message.id}>
          {partner ? <div className="message-author"><PartnerAvatar partner={partner} mouthOpening={speechMouth?.messageId === message.id ? speechMouth.level : 0} /><span className="label">{partner.name}</span></div> : <div className="label">Вы</div>}
          <p lang="en">{message.text}</p>
          {message.role === 'user' && savedConversationID && <div className="message-actions"><button type="button" onClick={() => void playSavedAudio(message.id, savedConversationID)}>{speechPlayingId === message.id ? 'Остановить запись' : 'Прослушать исходную запись'}</button></div>}
          {message.role === 'buddy' && <div className="message-actions">
            <button
              className="speech-message"
              type="button"
              aria-label={speechPlayingId === message.id || speechPendingId === message.id ? 'Остановить озвучивание' : speechErrors[message.id] ? 'Повторить озвучивание' : 'Озвучить ответ'}
              aria-pressed={speechPlayingId === message.id}
              onClick={() => speechPlayingId === message.id || speechPendingId === message.id ? stopSpeechPlayback() : void playSpeech(message.id, message.text)}
            >
              {speechPlayingId === message.id || speechPendingId === message.id ? 'Остановить озвучивание' : speechErrors[message.id] ? 'Повторить озвучивание' : 'Озвучить'}
            </button>
            {speechErrors[message.id] && <small className="speech-error" role="alert">{speechErrors[message.id]}</small>}
          </div>}
          <button className="copy-message" onClick={() => void copyMessage(message.text)} aria-label="Скопировать реплику">Копировать</button>
        </article>;
      })}
      {draftText && <article className="draft-message" aria-label="Черновик распознавания"><div className="label">Черновик</div><p lang="en">{draftText}</p></article>}
      {status === 'waiting' && <p className="waiting">{waitingText}</p>}
    </section>
    {(review || reviewError) && <section className="review-panel" aria-label="Итоговый разбор" aria-live="polite">
      {reviewError && <p role="alert">{reviewError}</p>}
      {review && <>
        <h2>Итоговый разбор</h2>
        <article className="review-example">
          <h3>Удачная фраза</h3>
          <blockquote lang="en">{review.positive_example.quote}</blockquote>
          <p>{review.positive_example.explanation}</p>
        </article>
        <div className="review-corrections">
          <h3>Что можно улучшить</h3>
          {review.corrections.length === 0
            ? <p>Ошибок с надёжными примерами не найдено.</p>
            : review.corrections.map((item) => {
              const feedback = wordFeedbackByFinding[item.id];
              const hasSourceRecording = sourceAudio.current.has(item.source_message_id);
              return <article className="review-correction" key={item.id} data-finding-id={item.id}>
              <blockquote lang="en">{item.quote}</blockquote>
              <p lang="en"><strong>Вариант:</strong> {item.correction}</p>
              <p>{item.explanation}</p>
                {practiceTargets[item.category]
                  ? <button type="button" onClick={() => startPractice(item)} disabled={practice?.loading}>{practice?.finding.id === item.id ? 'Открыть упражнение' : 'Потренировать'}</button>
                  : <><button type="button" disabled aria-describedby={`practice-unavailable-${item.id}`}>Потренировать</button><small id={`practice-unavailable-${item.id}`}>Для этого типа замечаний пока нельзя определить одну цель упражнения.</small></>}
              {feedback ? <div className="word-feedback" data-source-message-id={feedback.source_message_id} data-token-index={feedback.token_index} data-occurrence-index={feedback.occurrence_index}>
                <p>{feedback.word ? <><strong>Слово:</strong> <span lang="en">{feedback.word}</span></> : <strong>Слово однозначно определить не удалось.</strong>}{feedback.full_turn ? ' · границы слова ненадёжны; доступна полная реплика.' : ` · вхождение ${feedback.occurrence_index + 1}, ${feedback.start_ms}–${feedback.end_ms} мс.`}</p>
                {feedback.recognition_uncertain && <p role="status">Распознавание слова неуверенное. Это не подтверждает ошибку произношения.</p>}
                <button type="button" onClick={() => speechPlayingId === feedback.source_message_id ? stopSpeechPlayback() : void playSourceAudio(feedback)} disabled={speechPendingId === feedback.source_message_id}>{speechPlayingId === feedback.source_message_id ? 'Остановить запись' : feedback.full_turn ? 'Прослушать реплику' : 'Прослушать слово'}</button>
              </div> : hasSourceRecording ? <>
                {wordFeedbackError[item.id] && <p role="alert">{wordFeedbackError[item.id]}</p>}
                {wordDisclosureId === item.id ? <div className="word-disclosure" role="group" aria-label="Разрешение на анализ записи">
                  <p>Для привязки замечания к слову выбранная исходная запись будет отправлена в Groq Whisper для анализа тайм-кодов. Передать эту запись?</p>
                  <button type="button" onClick={() => void requestWordFeedback(item)} disabled={wordFeedbackLoadingId === item.id}>{wordFeedbackLoadingId === item.id ? 'Анализируем…' : 'Отправить запись в Groq Whisper'}</button>
                  <button type="button" onClick={() => setWordDisclosureId(null)}>Не сейчас</button>
                </div> : <button type="button" onClick={() => setWordDisclosureId(item.id)} disabled={Boolean(wordFeedbackLoadingId)}>Привязать к слову в аудио</button>}
              </> : null}
            </article>;})}
        </div>
        <section className="review-assessment" aria-label="Оценка речи по критериям">
          <h3>Оценка речи по критериям</h3>
          <div className="assessment-criteria">
            {assessmentCriteria.map(([key, label]) => {
              const criterion = review.assessment[key];
              return <article className="assessment-criterion" key={key}>
                <h4>{label}</h4>
                {criterion?.status === 'insufficient_data' || !criterion?.score
                  ? <p>Недостаточно данных</p>
                  : <>
                    <p className="assessment-score">{criterion.score}/5</p>
                    {criterion.evidence?.map((evidence, index) => <blockquote key={`${evidence.source_message_id}-${index}`} data-source-message-id={evidence.source_message_id} lang="en">{evidence.quote}</blockquote>)}
                    <p>{criterion.explanation}</p>
                  </>}
              </article>;
            })}
          </div>
        </section>
      </>}
      {reviewError && <button type="button" onClick={() => void requestReview()} disabled={reviewLoading || status !== 'ready'}>Повторить разбор</button>}
    </section>}
    {practice && <section className="practice-panel" aria-label="Упражнение по замечанию" data-finding-id={practice.finding.id} data-exercise-id={practice.exercise_id} data-target-skill={practice.target_skill}>
      <h2>Упражнение по замечанию</h2>
      <p>Цель: {practiceTargets[practice.finding.category]}</p>
      <blockquote lang="en">{practice.finding.quote}</blockquote>
      {practice.prompt && <p className="practice-prompt" lang="en">{practice.prompt}</p>}
      {!practice.feedback && practice.exercise_id && <>
        <label htmlFor="practice-answer">Ваш ответ</label>
        <textarea id="practice-answer" value={practice.answer} onChange={(event) => setPractice((current) => current ? { ...current, answer: event.target.value } : current)} disabled={practice.loading} />
        <button type="button" onClick={submitPracticeAnswer} disabled={practice.loading || !practice.answer.trim()}>{practice.loading ? 'Проверяем…' : 'Отправить ответ'}</button>
      </>}
      {practice.feedback && <div className="practice-feedback" role="status" data-feedback-target={practice.feedback.target_skill}>
        <h3>{practice.feedback.status === 'applied' ? 'Цель использована' : 'Эту трудность стоит потренировать ещё'}</h3>
        <blockquote lang="en">{practice.feedback.evidence_quote}</blockquote>
        <p>{practice.feedback.explanation}</p>
      </div>}
      {practice.loading && <p className="practice-loading">Buddy готовит упражнение…</p>}
      {practice.error && <p role="alert">{practice.error}</p>}
      {practice.error && <button type="button" onClick={() => practice.retryKind === 'answer' ? submitPracticeAnswer() : retryPracticeExercise()} disabled={practice.loading}>{practice.retryKind === 'answer' ? 'Повторить проверку' : 'Повторить упражнение'}</button>}
      {practice.feedback && practice.can_retry && <button type="button" onClick={retryPracticeExercise} disabled={practice.loading}>{practice.loading ? 'Готовим повтор…' : 'Повторить попытку'}</button>}
    </section>}
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || reviewLoading || Boolean(failedRemoteTurn) || historyFull || !selectedDeviceAvailable}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{browserMicRecovery && isBrowserHTTPSMode() && <button type="button" onClick={() => void startRecording()} disabled={status !== 'ready' || !selectedDeviceAvailable}>Повторить после разрешения</button>}{status === 'recording' && <button className="cancel-recording" onClick={() => cancelRecording('Запись отменена.')}>Отменить</button>}{failedRemoteTurn && <button onClick={retryRemoteTurn} disabled={status !== 'ready'}>Повторить отправку</button>}{failedReply && <button onClick={retryReply} disabled={status !== 'ready'}>Повторить генерацию</button>}{transcriptionFailed && <button onClick={() => { setTranscriptionFailed(false); setNotice('Запишите реплику заново.'); }}>Записать заново</button>}<div className="mic-meter" role="progressbar" aria-label="Уровень сигнала микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={meterLevel} data-active={meterLevel > 0}><div className="mic-meter-fill" style={{ width: `${meterLevel}%` }} /></div><span>{status === 'recording' ? (isBrowserHTTPSMode() ? 'Говорите по-английски. Запись отправится на HTTPS-бэкенд Buddy.' : 'Говорите по-английски. Черновик обновляется во время записи.') : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}{copyNotice && <small role="status">{copyNotice}</small>}</footer>
  </main>;
}
