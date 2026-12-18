'use client';

import { useEffect, useRef, useState } from 'react';

type CharacterId = 'buddy' | 'barista' | 'teacher';
type WordTiming = { word: string; startMs: number; endMs: number; reliable: boolean };
type Message = {
  role: 'user' | 'buddy';
  text: string;
  character?: CharacterId;
  audio?: Blob;
  words?: WordTiming[];
  transcriptionUncertain?: boolean;
};
type Status = 'ready' | 'recording' | 'transcribing' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Complexity = 'simple' | 'complex';
type PendingReply = { transcript: string; history: Message[]; complexity: Complexity; character: CharacterId };
type ReviewResult = {
  praise: { quote: string; explanation: string };
  mistakes: Array<{ quote: string; word: string; correction: string; explanation: string }>;
};
type MistakeLocation = {
  messageIndex: number;
  userTurn: number;
  word: string;
  startMs: number | null;
  endMs: number | null;
  boundariesReliable: boolean;
  uncertain: boolean;
  hasAudio: boolean;
};
type TextToken = { text: string; start: number; end: number };

const characters: Array<{ id: CharacterId; name: string; description: string }> = [
  { id: 'buddy', name: 'Buddy', description: 'Дружелюбный собеседник для практики на любые темы' },
  { id: 'barista', name: 'Бариста', description: 'Принимает заказ и болтает о кофе' },
  { id: 'teacher', name: 'Преподаватель', description: 'Помогает отработать фразы и подсказывает, как сказать' },
];

function characterFor(id: CharacterId | undefined) {
  return characters.find((item) => item.id === id) ?? characters[0];
}

const maxHistoryMessages = 100;
const noiseFloorDb = -55;
const draftIntervalMs = 1500;
const maxDraftsPerRecording = 3;
const rateLimitCooldownMs = 60_000;
const recorderTimesliceMs = 250;
const maxAttempts = 3;

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

// Keeps only alternating user/buddy messages so a failed reply never breaks
// the history accepted by the server on later turns.
function historyForReply(messages: Message[]): Message[] {
  const history: Message[] = [];
  for (const message of messages) {
    const expected = history.length % 2 === 0 ? 'user' : 'buddy';
    if (message.role === expected) history.push({ role: message.role, text: message.text });
  }
  return history;
}

function normalizeWithMap(text: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  let trailingSpace = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (/[\p{L}\p{N}']/u.test(ch)) {
      const lower = ch.toLowerCase();
      for (let j = 0; j < lower.length; j += 1) {
        norm += lower[j];
        map.push(i);
      }
      trailingSpace = false;
    } else if (!trailingSpace) {
      norm += ' ';
      map.push(i);
      trailingSpace = true;
    }
  }
  while (norm.endsWith(' ')) {
    norm = norm.slice(0, -1);
    map.pop();
  }
  return { norm, map };
}

function tokenizeWithPositions(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}']+/gu)) {
    tokens.push({ text: match[0].toLowerCase(), start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}

function alignWordTimings(text: string, words: WordTiming[] | undefined): Array<WordTiming | undefined> {
  const textTokens = tokenizeWithPositions(text);
  const timingTokens: Array<{ text: string; timing: WordTiming }> = [];
  for (const timing of words ?? []) {
    for (const token of tokenizeWithPositions(timing.word)) {
      timingTokens.push({ text: token.text, timing });
    }
  }
  const aligned: Array<WordTiming | undefined> = new Array(textTokens.length).fill(undefined);
  let next = 0;
  for (let i = 0; i < textTokens.length; i += 1) {
    if (next < timingTokens.length && timingTokens[next].text === textTokens[i].text) {
      aligned[i] = timingTokens[next].timing;
      next += 1;
      continue;
    }
    for (let k = next + 1; k < Math.min(timingTokens.length, next + 3); k += 1) {
      if (timingTokens[k].text === textTokens[i].text) {
        aligned[i] = timingTokens[k].timing;
        next = k + 1;
        break;
      }
    }
  }
  return aligned;
}

function locateMistake(mistake: { quote: string; word: string }, messages: Message[]): MistakeLocation | null {
  const quoteNorm = normalizeWithMap(mistake.quote).norm;
  const wordToken = tokenizeWithPositions(mistake.word)[0]?.text ?? normalizeWithMap(mistake.word).norm;
  let messageIndex = -1;
  let quoteStart = -1;
  let quoteEnd = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const normalized = normalizeWithMap(message.text);
    const at = quoteNorm ? normalized.norm.indexOf(quoteNorm) : -1;
    if (at >= 0) {
      messageIndex = i;
      quoteStart = normalized.map[at];
      quoteEnd = normalized.map[at + quoteNorm.length - 1] + 1;
      break;
    }
  }
  if (messageIndex < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.role !== 'user') continue;
      if (wordToken && tokenizeWithPositions(message.text).some((token) => token.text === wordToken)) {
        messageIndex = i;
        break;
      }
    }
  }
  if (messageIndex < 0) return null;
  const message = messages[messageIndex];
  const tokens = tokenizeWithPositions(message.text);
  let tokenIndex = -1;
  if (wordToken) {
    if (quoteStart >= 0) {
      tokenIndex = tokens.findIndex((token) => token.text === wordToken && token.end > quoteStart && token.start < quoteEnd);
    }
    if (tokenIndex < 0) tokenIndex = tokens.findIndex((token) => token.text === wordToken);
  }
  const timing = tokenIndex >= 0 ? alignWordTimings(message.text, message.words)[tokenIndex] : undefined;
  const boundariesReliable = Boolean(timing && timing.reliable && timing.endMs > timing.startMs && timing.startMs >= 0 && message.audio);
  let userTurn = 0;
  for (let i = 0; i <= messageIndex; i += 1) if (messages[i].role === 'user') userTurn += 1;
  return {
    messageIndex,
    userTurn,
    word: mistake.word,
    startMs: timing ? timing.startMs : null,
    endMs: timing ? timing.endMs : null,
    boundariesReliable,
    uncertain: message.transcriptionUncertain === true,
    hasAudio: Boolean(message.audio),
  };
}

function formatInterval(startMs: number, endMs: number): string {
  const unitMs = endMs < 60_000 ? 1000 : endMs < 3_600_000 ? 60_000 : 3_600_000;
  const unit = unitMs === 1000 ? 'с' : unitMs === 60_000 ? 'мин' : 'ч';
  const formatValue = (ms: number) => (Math.max(0, ms) / unitMs).toFixed(2).replace(/\.?0+$/, '').replace('.', ',');
  return `${formatValue(startMs)}–${formatValue(endMs)} ${unit}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function speechLevel(samples: Uint8Array): number {
  let sum = 0;
  for (const sample of samples) {
    const value = (sample - 128) / 128;
    sum += value * value;
  }
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0.01) return 0;
  return Math.min(1, rms * 4);
}

function Avatar({ character, open }: { character: CharacterId; open: number }) {
  const mouth = Math.max(0, Math.min(1, open));
  const mouthRy = 0.9 + mouth * 3.4;
  if (character === 'barista') {
    return <svg className="avatar" viewBox="0 0 44 44" width="36" height="36" aria-hidden="true" data-character="barista" data-mouth={mouth.toFixed(2)}>
      <path d="M8 44c1-8 6-12 14-12s13 4 14 12z" fill="#3e5b4b" />
      <path d="M18 33l4 6 4-6" fill="none" stroke="#f4e3cd" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="22" cy="19" r="13" fill="#e8b98d" />
      <path d="M9 17c0-8 6-12 13-12s13 4 13 12c-4-2-7-4-10-7-4 4-10 6-16 7z" fill="#4a2f21" />
      <circle cx="17" cy="19" r="1.8" fill="#24231f" />
      <circle cx="27" cy="19" r="1.8" fill="#24231f" />
      <path d="M16 25c2 2 4 3 6 3s4-1 6-3" fill="none" stroke="#402519" strokeWidth="1.6" strokeLinecap="round" />
      <ellipse cx="22" cy="26.5" rx="3.2" ry={mouthRy} fill="#402519" />
      {mouth > 0.15 && <ellipse cx="22" cy={26.5 + mouth * 1.4} rx={1.7 + mouth * 0.8} ry={Math.max(0.5, mouthRy - 1.2)} fill="#d57062" />}
    </svg>;
  }
  if (character === 'teacher') {
    return <svg className="avatar" viewBox="0 0 44 44" width="36" height="36" aria-hidden="true" data-character="teacher" data-mouth={mouth.toFixed(2)}>
      <path d="M8 44c1-8 6-12 14-12s13 4 14 12z" fill="#7a5c9e" />
      <circle cx="22" cy="19" r="13" fill="#c98f68" />
      <path d="M8 18c0-9 7-13 14-13s14 4 14 13c-3-4-6-6-9-6-4 0-6 2-10 2-4 0-6 1-9 4z" fill="#2f2a33" />
      <circle cx="30" cy="9" r="4.5" fill="#2f2a33" />
      <circle cx="16.5" cy="19" r="3.6" fill="none" stroke="#3a2d44" strokeWidth="1.5" />
      <circle cx="27.5" cy="19" r="3.6" fill="none" stroke="#3a2d44" strokeWidth="1.5" />
      <path d="M20.1 19h3.8" stroke="#3a2d44" strokeWidth="1.5" />
      <circle cx="16.5" cy="19" r="1.3" fill="#24231f" />
      <circle cx="27.5" cy="19" r="1.3" fill="#24231f" />
      <ellipse cx="22" cy="27" rx="3.2" ry={mouthRy} fill="#402519" />
      {mouth > 0.15 && <ellipse cx="22" cy={27 + mouth * 1.4} rx={1.7 + mouth * 0.8} ry={Math.max(0.5, mouthRy - 1.2)} fill="#d57062" />}
    </svg>;
  }
  return <svg className="avatar" viewBox="0 0 44 44" width="36" height="36" aria-hidden="true" data-character="buddy" data-mouth={mouth.toFixed(2)}>
    <circle cx="11" cy="12" r="7" fill="#9a6437" />
    <circle cx="11" cy="12" r="3.4" fill="#f0c9a0" />
    <circle cx="33" cy="12" r="7" fill="#9a6437" />
    <circle cx="33" cy="12" r="3.4" fill="#f0c9a0" />
    <circle cx="22" cy="24" r="16" fill="#b47a45" />
    <ellipse cx="22" cy="28" rx="9" ry="7" fill="#f4e3cd" />
    <ellipse cx="22" cy="24.5" rx="2.7" ry="2" fill="#3a2418" />
    <circle cx="16" cy="20" r="2.1" fill="#24231f" />
    <circle cx="16.7" cy="19.3" r="0.7" fill="#ffffff" />
    <circle cx="28" cy="20" r="2.1" fill="#24231f" />
    <circle cx="28.7" cy="19.3" r="0.7" fill="#ffffff" />
    <ellipse cx="22" cy="30" rx="3.6" ry={mouthRy} fill="#402519" />
    {mouth > 0.15 && <ellipse cx="22" cy={30 + mouth * 1.5} rx={1.9 + mouth * 0.9} ry={Math.max(0.5, mouthRy - 1.3)} fill="#d57062" />}
  </svg>;
}

function meterLevel(samples: Uint8Array): number {
  let sum = 0;
  for (const sample of samples) {
    const value = (sample - 128) / 128;
    sum += value * value;
  }
  const rms = Math.sqrt(sum / samples.length);
  if (rms === 0) return 0;
  const db = 20 * Math.log10(rms);
  if (db <= noiseFloorDb) return 0;
  return Math.min(100, Math.round(((db - noiseFloorDb) / -noiseFloorDb) * 100));
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [pendingReply, setPendingReply] = useState<PendingReply | null>(null);
  const [complexity, setComplexityState] = useState<Complexity>('simple');
  const complexityRef = useRef<Complexity>('simple');
  const setComplexity = (value: Complexity) => {
    complexityRef.current = value;
    setComplexityState(value);
  };
  const [character, setCharacterState] = useState<CharacterId>('buddy');
  const characterRef = useRef<CharacterId>('buddy');
  const setCharacter = (value: CharacterId) => {
    characterRef.current = value;
    setCharacterState(value);
  };
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [draft, setDraft] = useState('');
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const [mouthOpen, setMouthOpen] = useState(0);
  const [playingClip, setPlayingClip] = useState<{ index: number; startMs: number; endMs: number | null } | null>(null);
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const clipUrlRef = useRef<string | null>(null);
  const clipFrame = useRef<number | null>(null);
  const clipSession = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrl = useRef<string | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const mouthFrame = useRef<number | null>(null);
  const speechSession = useRef(0);
  const [level, setLevel] = useState(0);
  const [meterActive, setMeterActive] = useState(false);
  const meterCleanup = useRef<(() => void) | null>(null);
  const draftTimer = useRef<number | null>(null);
  const draftSending = useRef(false);
  const draftChunksSeen = useRef(0);
  const draftRequests = useRef(0);
  const draftCooldownUntil = useRef(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

  const stopMeter = () => {
    meterCleanup.current?.();
    meterCleanup.current = null;
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.2;
      const sourceNode = context.createMediaStreamSource(stream);
      sourceNode.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      let frame = 0;
      const tick = () => {
        analyser.getByteTimeDomainData(samples);
        setLevel(meterLevel(samples));
        frame = requestAnimationFrame(tick);
      };
      const tracks = stream.getAudioTracks();
      const onEnded = () => {
        stopMeter();
      };
      tracks.forEach((track) => track.addEventListener('ended', onEnded));
      void context.resume().catch(() => undefined);
      setLevel(0);
      setMeterActive(true);
      frame = requestAnimationFrame(tick);
      meterCleanup.current = () => {
        cancelAnimationFrame(frame);
        tracks.forEach((track) => track.removeEventListener('ended', onEnded));
        sourceNode.disconnect();
        void context.close().catch(() => undefined);
        setLevel(0);
        setMeterActive(false);
      };
    } catch {
      setLevel(0);
      setMeterActive(false);
    }
  };

  const stopDraftPolling = () => {
    if (draftTimer.current !== null) {
      window.clearInterval(draftTimer.current);
      draftTimer.current = null;
    }
  };

  const sendDraft = async () => {
    if (draftSending.current || cancelled.current || recorder.current?.state !== 'recording') return;
    if (draftRequests.current >= maxDraftsPerRecording) return;
    if (Date.now() < draftCooldownUntil.current) return;
    if (chunks.current.length === draftChunksSeen.current) return;
    const audio = new Blob(chunks.current, { type: recorder.current.mimeType || 'audio/webm' });
    if (!audio.size) return;
    draftChunksSeen.current = chunks.current.length;
    draftRequests.current += 1;
    draftSending.current = true;
    const token = sessionToken.current;
    try {
      const form = new FormData();
      form.append('audio', audio, 'turn.webm');
      const response = await fetch('/v1/draft', { method: 'POST', body: form });
      if (!response.ok) {
        // Live drafts are best-effort and share the transcription quota with the final turn.
        if (response.status === 429) {
          draftCooldownUntil.current = Date.now() + rateLimitCooldownMs;
          stopDraftPolling();
        } else if (response.status >= 500) {
          draftCooldownUntil.current = Date.now() + 5000;
        }
        return;
      }
      const result = await response.json() as { transcript: string };
      if (token === sessionToken.current && !cancelled.current && recorder.current?.state === 'recording') {
        setDraft(result.transcript);
      }
    } catch {
      // The live draft is best-effort: keep the previous text until the next update.
    } finally {
      draftSending.current = false;
    }
  };

  const startDraftPolling = () => {
    stopDraftPolling();
    const schedule = () => {
      draftTimer.current = window.setTimeout(() => { void poll(); }, draftIntervalMs);
    };
    const poll = async () => {
      if (cancelled.current || recorder.current?.state !== 'recording') return;
      await sendDraft();
      if (!cancelled.current && recorder.current?.state === 'recording' && draftRequests.current < maxDraftsPerRecording) schedule();
    };
    schedule();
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
    stopMeter();
    stopDraftPolling();
    setDraft('');
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    setStatus('ready');
    setNotice(message);
  };

  const transcribeAudio = async (audio: Blob): Promise<{ transcript: string; words: WordTiming[]; uncertain: boolean }> => {
    let rateLimited = false;
    for (let attempt = 1; ; attempt += 1) {
      const form = new FormData();
      form.append('audio', audio, 'turn.webm');
      let retryable = true;
      rateLimited = false;
      try {
        const response = await fetch('/v1/transcribe', { method: 'POST', body: form });
        if (response.ok) {
          const result = await response.json() as { transcript: string; words?: WordTiming[]; uncertain?: boolean };
          return {
            transcript: result.transcript,
            words: Array.isArray(result.words) ? result.words : [],
            uncertain: result.uncertain === true,
          };
        }
        rateLimited = response.status === 429;
        retryable = isRetryableStatus(response.status);
      } catch {
        retryable = true;
      }
      if (!retryable) throw new Error('unusable recording');
      if (attempt >= maxAttempts) throw new Error(rateLimited ? 'rate_limited' : 'temporary turn failure');
      await delay(attempt * (rateLimited ? 2000 : 500));
    }
  };

  const requestReply = async (history: Message[], transcript: string, mode: Complexity, speaker: CharacterId) => {
    setStatus('waiting');
    for (let attempt = 1; ; attempt += 1) {
      let retryable = true;
      try {
        const response = await fetch('/v1/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ history, transcript, complexity: mode, character: speaker }),
        });
        if (response.ok) {
          const result = await response.json() as { reply: string };
          setMessages((current) => [...current, { role: 'buddy', text: result.reply, character: speaker }]);
          setPendingReply(null);
          setNotice('Реплика обработана.');
          setStatus('ready');
          return;
        }
        retryable = isRetryableStatus(response.status);
      } catch {
        retryable = true;
      }
      if (!retryable || attempt >= maxAttempts) {
        setPendingReply({ transcript, history: [...history], complexity: mode, character: speaker });
        setNotice(`Не удалось получить ответ ${characterFor(speaker).name}. Нажмите «Повторить».`);
        setStatus('ready');
        return;
      }
      await delay(attempt * 500);
    }
  };

  const requestReview = async () => {
    const history = historyForReply(messages);
    if (reviewing || !history.some((message) => message.role === 'user')) return;
    setReviewing(true);
    setReviewError('');
    for (let attempt = 1; ; attempt += 1) {
      let retryable = true;
      try {
        const response = await fetch('/v1/review', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ history }),
        });
        if (response.ok) {
          const result = await response.json() as ReviewResult;
          setReview(result);
          setNotice('Разбор готов.');
          setReviewing(false);
          return;
        }
        retryable = isRetryableStatus(response.status);
      } catch {
        retryable = true;
      }
      if (!retryable || attempt >= maxAttempts) {
        setReviewError('Не удалось получить разбор. Попробуйте ещё раз.');
        setReviewing(false);
        return;
      }
      await delay(attempt * 500);
    }
  };

  const finishTurn = async (audio: Blob, history?: Message[]) => {
    const previous = history ?? historyForReply(messages);
    if (!audio.size) {
      setDraft('');
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    setPendingReply(null);
    setFailedTurn(null);
    setStatus('transcribing');
    try {
      const transcription = await transcribeAudio(audio);
      const transcript = transcription.transcript;
      setDraft('');
      setReview(null);
      setReviewError('');
      setMessages((current) => [...current, {
        role: 'user',
        text: transcript,
        audio,
        words: transcription.words,
        transcriptionUncertain: transcription.uncertain,
      }]);
      await requestReply(previous, transcript, complexityRef.current, characterRef.current);
    } catch (error) {
      setDraft('');
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      const rateLimited = error instanceof Error && error.message === 'rate_limited';
      setFailedTurn({ audio, history: [...previous], retryable });
      setStatus('ready');
      setNotice(rateLimited
        ? 'Groq временно ограничил распознавание речи. Подождите и нажмите «Повторить».'
        : retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const stopClip = () => {
    clipSession.current += 1;
    if (clipFrame.current !== null) {
      cancelAnimationFrame(clipFrame.current);
      clipFrame.current = null;
    }
    const audio = clipAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.onloadedmetadata = null;
      audio.pause();
      audio.src = '';
      clipAudioRef.current = null;
    }
    if (clipUrlRef.current) {
      URL.revokeObjectURL(clipUrlRef.current);
      clipUrlRef.current = null;
    }
    setPlayingClip(null);
  };

  const stopSpeaking = () => {
    stopClip();
    speechSession.current += 1;
    if (mouthFrame.current !== null) {
      cancelAnimationFrame(mouthFrame.current);
      mouthFrame.current = null;
    }
    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = '';
      audioRef.current = null;
    }
    if (audioUrl.current) {
      URL.revokeObjectURL(audioUrl.current);
      audioUrl.current = null;
    }
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context) void context.close().catch(() => undefined);
    setMouthOpen(0);
    setSpeakingIndex(null);
  };

  const speakMessage = async (text: string, index: number) => {
    if (speakingIndex === index) {
      stopSpeaking();
      return;
    }
    stopSpeaking();
    const session = speechSession.current;
    setSpeakingIndex(index);
    setMouthOpen(0);
    try {
      // Create the audio context during the click gesture so playback is not blocked.
      const context = new AudioContext();
      audioContextRef.current = context;
      void context.resume().catch(() => undefined);
      const response = await fetch('/v1/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) throw new Error('speak failed');
      const blob = await response.blob();
      if (session !== speechSession.current) return;
      const url = URL.createObjectURL(blob);
      audioUrl.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.35;
      const source = context.createMediaElementSource(audio);
      source.connect(analyser);
      analyser.connect(context.destination);
      const samples = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(samples);
        setMouthOpen(speechLevel(samples));
        mouthFrame.current = requestAnimationFrame(tick);
      };
      audio.onended = () => {
        if (session === speechSession.current) stopSpeaking();
      };
      audio.onerror = () => {
        if (session !== speechSession.current) return;
        stopSpeaking();
        setNotice('Не удалось озвучить реплику.');
      };
      await context.resume().catch(() => undefined);
      if (session !== speechSession.current) return;
      await audio.play();
      if (session !== speechSession.current) return;
      tick();
    } catch {
      if (session !== speechSession.current) return;
      stopSpeaking();
      setNotice('Не удалось озвучить реплику.');
    }
  };

  const playRecording = async (index: number, startMs: number, endMs: number | null) => {
    if (playingClip && playingClip.index === index && playingClip.startMs === startMs && playingClip.endMs === endMs) {
      stopClip();
      return;
    }
    const message = messages[index];
    if (!message?.audio) return;
    stopSpeaking();
    stopClip();
    const session = clipSession.current;
    setPlayingClip({ index, startMs, endMs });
    const url = URL.createObjectURL(message.audio);
    clipUrlRef.current = url;
    const audio = new Audio(url);
    clipAudioRef.current = audio;
    let started = false;
    const begin = async () => {
      if (started || session !== clipSession.current) return;
      started = true;
      try {
        if (startMs > 0) audio.currentTime = startMs / 1000;
        await audio.play();
      } catch {
        if (session === clipSession.current) {
          stopClip();
          setNotice('Не удалось воспроизвести запись.');
        }
        return;
      }
      if (session !== clipSession.current) return;
      const tick = () => {
        if (session !== clipSession.current) return;
        if (endMs !== null && audio.currentTime * 1000 >= endMs) {
          stopClip();
          return;
        }
        clipFrame.current = requestAnimationFrame(tick);
      };
      clipFrame.current = requestAnimationFrame(tick);
    };
    audio.onloadedmetadata = () => { void begin(); };
    audio.onended = () => { if (session === clipSession.current) stopClip(); };
    audio.onerror = () => {
      if (session !== clipSession.current) return;
      stopClip();
      setNotice('Не удалось воспроизвести запись.');
    };
    if (audio.readyState >= 1) {
      audio.onloadedmetadata = null;
      void begin();
    }
  };

  const copyMessage = async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(index);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedIndex(null), 2000);
    } catch {
      setNotice('Не удалось скопировать реплику. Попробуйте ещё раз.');
    }
  };

  const exportConversation = () => {
    const lines = ['# Разговор Buddy', ''];
    for (const message of messages) {
      lines.push(`**${message.role === 'user' ? 'Вы' : characterFor(message.character).name}:**`, message.text, '');
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'buddy-conversation.md';
    document.body.append(link);
    link.click();
    link.remove();
    // Revoking immediately can cancel the download in some engines.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const startNewConversation = () => {
    stopSpeaking();
    setMessages([]);
    setFailedTurn(null);
    setPendingReply(null);
    setReview(null);
    setReviewError('');
    setDraft('');
    setCopiedIndex(null);
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    // Buddy's voice must never leak into the microphone recording.
    stopSpeaking();
    const token = ++sessionToken.current;
    cancelled.current = false;
    setDraft('');
    draftChunksSeen.current = 0;
    draftRequests.current = 0;
    draftCooldownUntil.current = 0;
    pendingStart.current = { token, fromSpace };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stopMeter();
        stopDraftPolling();
        setDraft('');
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stopMeter();
        stopDraftPolling();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void finishTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(recorderTimesliceMs);
      startMeter(stream);
      startDraftPolling();
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      stopDraftPolling();
      setDraft('');
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    stopMeter();
    stopDraftPolling();
    stopSpeaking();
    stopClip();
  }, []);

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
  const busy = status === 'waiting' || status === 'transcribing';
  const hasUserMessage = messages.some((message) => message.role === 'user');

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="complexity" role="group" aria-label="Сложность речи">
        <button type="button" aria-pressed={complexity === 'simple'} onClick={() => setComplexity('simple')}>Простая речь</button>
        <button type="button" aria-pressed={complexity === 'complex'} onClick={() => setComplexity('complex')}>Сложная речь</button>
      </div>
      {hasUserMessage && <button type="button" className="export" onClick={() => void requestReview()} disabled={busy || reviewing}>{reviewing ? 'Готовим разбор…' : 'Разбор'}</button>}
      {messages.length > 0 && <button type="button" className="export" onClick={exportConversation}>Скачать .md</button>}
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="characters" aria-label="Выберите собеседника">
      {characters.map((item) => <button type="button" key={item.id} className="character" aria-pressed={character === item.id} onClick={() => setCharacter(item.id)}>
        <Avatar character={item.id} open={0} />
        <span className="character-text">
          <span className="character-name">{item.name}</span>
          <span className="character-description">{item.description}</span>
        </span>
      </button>)}
    </section>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 && !draft ? <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p> : messages.map((message, index) => {
        const name = message.role === 'user' ? 'Вы' : characterFor(message.character).name;
        return <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
          <div className="message-head">
            <div className="message-author">
              {message.role === 'buddy' && <Avatar character={message.character ?? 'buddy'} open={speakingIndex === index ? mouthOpen : 0} />}
              <div className="label">{name}</div>
            </div>
            <div className="message-actions">
              {message.role === 'buddy' && <button type="button" className="speak" onClick={() => void speakMessage(message.text, index)} aria-label={`Озвучить реплику ${name}`}>{speakingIndex === index ? 'Остановить' : 'Озвучить'}</button>}
              <button type="button" className="copy" onClick={() => void copyMessage(message.text, index)} aria-label={`Копировать реплику ${name}`}>{copiedIndex === index ? 'Скопировано' : 'Копировать'}</button>
            </div>
          </div>
          <p lang="en">{message.text}</p>
        </article>;
      })}
      {draft && <article className="message user draft"><div className="message-head"><div className="label">Вы</div><span className="draft-tag">черновик</span></div><p lang="en">{draft}</p></article>}
      {status === 'transcribing' && <p className="waiting">Распознаём речь…</p>}
      {status === 'waiting' && <p className="waiting">{characterFor(character).name} готовит ответ</p>}
      {review && <section className="review" aria-label="Итоговый разбор">
        <h2>Итоговый разбор</h2>
        <div className="review-praise">
          <h3>Удачная фраза</h3>
          <blockquote lang="en">{review.praise.quote}</blockquote>
          <p>{review.praise.explanation}</p>
        </div>
        <div className="review-mistakes">
          <h3>Ошибки</h3>
          {review.mistakes.length === 0 ? <p className="review-clear">Ошибок не найдено.</p> : <ul>
            {review.mistakes.map((mistake, index) => {
              const location = locateMistake(mistake, messages);
              const wordStart = location?.boundariesReliable ? location.startMs : null;
              const wordEnd = location?.boundariesReliable ? location.endMs : null;
              const clipActive = Boolean(location && playingClip
                && playingClip.index === location.messageIndex
                && playingClip.startMs === (wordStart ?? 0)
                && playingClip.endMs === (wordStart !== null ? wordEnd : null));
              return <li key={index} className="review-mistake" data-uncertain={location?.uncertain ? 'true' : undefined}>
                <p><span className="review-field">Исходная цитата:</span> <span lang="en">{mistake.quote}</span></p>
                {location && <p className="review-location">
                  Реплика {location.userTurn} · слово «{mistake.word}»
                  {wordStart !== null && wordEnd !== null
                    ? ` · ${formatInterval(wordStart, wordEnd)}`
                    : ' · границы слова ненадёжны'}
                </p>}
                {location?.uncertain && <p className="review-uncertain" role="note">Распознавание неуверенное — возможно, это ошибка распознавания, а не произношения.</p>}
                {location?.hasAudio && wordStart !== null && wordEnd !== null && <button
                  type="button"
                  className="speak clip"
                  data-start-ms={wordStart}
                  data-end-ms={wordEnd}
                  data-word={mistake.word}
                  data-message-index={location.messageIndex}
                  onClick={() => void playRecording(location.messageIndex, wordStart, wordEnd)}
                >{clipActive ? 'Остановить' : 'Прослушать слово'}</button>}
                {location?.hasAudio && (wordStart === null || wordEnd === null) && <button
                  type="button"
                  className="speak clip"
                  data-full-reply={location.messageIndex}
                  data-message-index={location.messageIndex}
                  onClick={() => void playRecording(location.messageIndex, 0, null)}
                >{clipActive ? 'Остановить' : 'Прослушать реплику'}</button>}
                <p><span className="review-field">Вариант исправления:</span> <span lang="en">{mistake.correction}</span></p>
                <p><span className="review-field">Объяснение:</span> {mistake.explanation}</p>
              </li>;
            })}
          </ul>}
        </div>
      </section>}
      {reviewError && <p className="review-error" role="alert">{reviewError}</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={busy || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button><span className={`meter${meterActive ? ' active' : ''}`} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={level} aria-valuetext={meterActive ? undefined : 'неактивна'}><span className="meter-fill" style={{ width: `${level}%` }} /></span>{failedTurn?.retryable && <button onClick={() => void finishTurn(failedTurn.audio, failedTurn.history)} disabled={busy}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={busy}>Записать заново</button>}{pendingReply && <button onClick={() => void requestReply(pendingReply.history, pendingReply.transcript, pendingReply.complexity, pendingReply.character)} disabled={busy}>Повторить</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
