'use client';

import { useEffect, useRef, useState, useCallback } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Difficulty = 'simple' | 'advanced';
type PersonaId = 'buddy' | 'barista' | 'teacher';
type ReviewCriterion = { name: string; score: string; example: string; explanation: string };
type ReviewError = { category: string; quote: string; correction: string; explanation: string };
type ReviewResult = { criteria: ReviewCriterion[]; errors: ReviewError[]; wordCount: number };
type ErrorStat = { category: string; count: number; quotes: string[] };

const maxHistoryMessages = 100;

const PERSONAS: { id: PersonaId; name: string; description: string; avatar: string }[] = [
  { id: 'buddy', name: 'Buddy', description: 'Дружелюбный партнёр для практики', avatar: '🐻' },
  { id: 'barista', name: 'Alex', description: 'Бариста в кофейне', avatar: '☕' },
  { id: 'teacher', name: 'Ms. Rivera', description: 'Преподаватель разговорного английского', avatar: '📚' },
];

const STATS_KEY = 'buddy-error-stats';
const WORDS_KEY = 'buddy-user-words';

type StoredStats = { stats: ErrorStat[]; totalWords: number };

function loadStored(): StoredStats {
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (!raw) return { stats: [], totalWords: 0 };
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { stats: parsed, totalWords: Number(localStorage.getItem(WORDS_KEY) || 0) };
    return { stats: parsed.stats || [], totalWords: parsed.totalWords || 0 };
  } catch {
    return { stats: [], totalWords: 0 };
  }
}

function saveStored(data: StoredStats) {
  localStorage.setItem(STATS_KEY, JSON.stringify(data));
}

function mergeStats(prev: ErrorStat[], errors: ReviewError[]): ErrorStat[] {
  const map = new Map(prev.map((s) => [s.category, { ...s, quotes: [...s.quotes] }]));
  for (const e of errors) {
    const cat = e.category || 'other';
    const cur = map.get(cat) || { category: cat, count: 0, quotes: [] as string[] };
    cur.count += 1;
    if (e.quote && cur.quotes.length < 20) cur.quotes.push(e.quote);
    map.set(cat, cur);
  }
  return Array.from(map.values());
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [persona, setPersona] = useState<PersonaId>('buddy');
  const [topic, setTopic] = useState<string | null>(null);
  const [topicLoading, setTopicLoading] = useState(false);
  const [excludedTopics, setExcludedTopics] = useState<string[]>([]);
  const [micLevel, setMicLevel] = useState(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>('');
  const [draft, setDraft] = useState('');
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [errorStats, setErrorStats] = useState<ErrorStat[]>([]);
  const [showStats, setShowStats] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [totalWords, setTotalWords] = useState(0);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const levelRaf = useRef<number>(0);

  useEffect(() => {
    const stored = loadStored();
    setErrorStats(stored.stats);
    setTotalWords(stored.totalWords);
  }, []);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list.filter((d) => d.kind === 'audioinput');
      setDevices(inputs);
      if (!deviceId && inputs.length) setDeviceId(inputs[0].deviceId);
    } catch { /* ignore */ }
  }, [deviceId]);

  useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', () => void refreshDevices());
  }, [refreshDevices]);

  const stopLevelMonitor = () => {
    if (levelRaf.current) cancelAnimationFrame(levelRaf.current);
    levelRaf.current = 0;
    analyserRef.current = null;
    setMicLevel(0);
  };

  const startLevelMonitor = (stream: MediaStream) => {
    stopLevelMonitor();
    try {
      const ctx = audioCtxRef.current || new AudioContext();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyserRef.current = analyser;
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        setMicLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
        levelRaf.current = requestAnimationFrame(tick);
      };
      tick();
    } catch { /* optional */ }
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
    stopLevelMonitor();
    setDraft('');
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
    form.append('persona', persona);
    setStatus('waiting');
    setDraft('');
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
      setNotice('');
      setTopic(null);
    } catch (error) {
      const retryable = error instanceof Error && error.message === 'temporary turn failure';
      setFailedTurn({ audio, history, retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось получить ответ. Можно повторить отправку.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const startRecording = async (fromSpace = false) => {
    if (status === 'waiting' || status === 'recording') return;
    const token = ++sessionToken.current;
    pendingStart.current = { token, fromSpace };
    cancelled.current = false;
    setDraft('');
    try {
      const constraints: MediaStreamConstraints = {
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (pendingStart.current?.token !== token || cancelled.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      await refreshDevices();
      startLevelMonitor(stream);
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      const mediaRecorder = new MediaRecorder(stream, { mimeType });
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data);
        if (mediaRecorder.state === 'recording') setDraft((d) => d || '…');
      };
      mediaRecorder.onstop = () => {
        stopLevelMonitor();
        stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        if (cancelled.current || sessionToken.current !== token) {
          chunks.current = [];
          setDraft('');
          return;
        }
        const blob = new Blob(chunks.current, { type: mimeType });
        chunks.current = [];
        void sendTurn(blob);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(400);
      setStatus('recording');
      setNotice('');
      pendingStart.current = null;
    } catch {
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Нет доступа к микрофону. Разрешите запись в системе и попробуйте снова.');
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setReview(null);
    setTopic(null);
    setNotice('Новый разговор. История очищена.');
  };

  const requestTopic = async () => {
    setTopicLoading(true);
    try {
      const response = await fetch('/v1/topic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exclude: excludedTopics }),
      });
      if (!response.ok) throw new Error('topic failed');
      const data = await response.json() as { topic: string };
      setTopic(data.topic);
      setExcludedTopics((prev) => [...prev.slice(-8), data.topic]);
    } catch {
      const fallback = [
        'What did you do last weekend?',
        'Tell me about your favourite food.',
        'What are your plans for this evening?',
        'Describe a place you would like to visit.',
      ].filter((t) => !excludedTopics.includes(t));
      const pick = fallback[Math.floor(Math.random() * fallback.length)] || 'What makes you happy?';
      setTopic(pick);
      setExcludedTopics((prev) => [...prev.slice(-8), pick]);
    } finally {
      setTopicLoading(false);
    }
  };

  const copyMessage = async (text: string, index: number) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard API unavailable');
      }
      setCopiedId(index);
      setTimeout(() => setCopiedId(null), 1500);
      setNotice('');
    } catch {
      // Fallback: works in Electron when Clipboard API is blocked
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (!ok) throw new Error('execCommand failed');
        setCopiedId(index);
        setTimeout(() => setCopiedId(null), 1500);
        setNotice('');
      } catch {
        setNotice('Не удалось скопировать в буфер обмена. Выделите текст вручную.');
      }
    }
  };

  const exportMarkdown = () => {
    const currentPersona = PERSONAS.find((p) => p.id === persona)?.name || 'Buddy';
    const lines = messages.map((m) => {
      const author = m.role === 'user' ? 'You' : currentPersona;
      return `**${author}:** ${m.text}`;
    });
    const md = `# Buddy conversation\n\n${lines.join('\n\n')}\n`;
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'buddy-conversation.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  const requestReview = async () => {
    if (!messages.length) return;
    setReviewLoading(true);
    try {
      const response = await fetch('/v1/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: messages }),
      });
      if (!response.ok) throw new Error('review failed');
      const data = await response.json() as ReviewResult;
      setReview(data);
      const next = mergeStats(errorStats, data.errors || []);
      const words = totalWords + (data.wordCount || 0);
      setErrorStats(next);
      setTotalWords(words);
      saveStored({ stats: next, totalWords: words });
    } catch {
      setNotice('Не удалось получить разбор. Попробуйте позже.');
    } finally {
      setReviewLoading(false);
    }
  };

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      const tag = (event.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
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
  const currentPersona = PERSONAS.find((p) => p.id === persona) || PERSONAS[0];

  return (
    <main className="shell">
      <header>
        <h1 className="brand" aria-label="buddy" lang="en">
          <img src="/brand/bear.webp" width="51" height="56" alt="" />
          <img src="/brand/buddy.svg" width="116" height="40" alt="" />
        </h1>
        <div className="toolbar">
          {messages.length > 0 && (
            <>
              <button type="button" className="secondary" onClick={exportMarkdown}>Экспорт .md</button>
              <button type="button" className="secondary" onClick={() => void requestReview()} disabled={reviewLoading}>
                {reviewLoading ? 'Разбор…' : 'Оценки'}
              </button>
            </>
          )}
          <button type="button" className="secondary" onClick={() => setShowStats((v) => !v)}>Статистика</button>
          {(historyFull || messages.length > 0) && (
            <button type="button" onClick={startNewConversation}>Новый разговор</button>
          )}
        </div>
      </header>

      <div className="controls">
        <label>
          Собеседник
          <select value={persona} onChange={(e) => setPersona(e.target.value as PersonaId)} disabled={status !== 'ready'}>
            {PERSONAS.map((p) => (
              <option key={p.id} value={p.id}>{p.avatar} {p.name} — {p.description}</option>
            ))}
          </select>
        </label>
        <label>
          Сложность
          <select value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)} disabled={status !== 'ready'}>
            <option value="simple">Простая речь</option>
            <option value="advanced">Сложная речь</option>
          </select>
        </label>
        {devices.length > 1 && (
          <label>
            Микрофон
            <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)} disabled={status === 'recording'}>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>{d.label || `Микрофон ${d.deviceId.slice(0, 6)}`}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      <section className="conversation" aria-live="polite">
        {messages.length === 0 ? (
          <div className="empty-block">
            <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
            <div className="topic-box">
              {topic ? <p className="topic" lang="en">{topic}</p> : <p className="hint">Можно попросить тему для разминки.</p>}
              <button type="button" className="secondary" onClick={() => void requestTopic()} disabled={topicLoading}>
                {topicLoading ? '…' : topic ? 'Другая тема' : 'Предложить тему'}
              </button>
            </div>
          </div>
        ) : (
          messages.map((message, index) => (
            <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
              <div className="label-row">
                <div className="label">
                  {message.role === 'user' ? 'Вы' : (
                    <span>{currentPersona.avatar} {currentPersona.name}</span>
                  )}
                </div>
                <button type="button" className="copy" onClick={() => void copyMessage(message.text, index)}>
                  {copiedId === index ? 'Скопировано' : 'Копировать'}
                </button>
              </div>
              <p lang="en">{message.text}</p>
            </article>
          ))
        )}
        {status === 'recording' && draft && (
          <article className="message user draft">
            <div className="label">Вы (черновик)</div>
            <p lang="en">{draft}</p>
          </article>
        )}
        {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}

        {review && (
          <section className="review">
            <h2>Оценки по критериям</h2>
            <ul>
              {review.criteria?.map((c) => (
                <li key={c.name}>
                  <strong>{c.name}:</strong> {c.score}
                  {c.example && <div className="example" lang="en">«{c.example}»</div>}
                  <div className="expl">{c.explanation}</div>
                </li>
              ))}
            </ul>
            {review.errors?.length > 0 && (
              <>
                <h3>Замечания</h3>
                <ul>
                  {review.errors.map((e, i) => (
                    <li key={i}>
                      <strong>{e.category}</strong>: <span lang="en">«{e.quote}»</span>
                      {e.correction && <> → <span lang="en">{e.correction}</span></>}
                      <div className="expl">{e.explanation}</div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        )}

        {showStats && (
          <section className="review">
            <h2>Статистика ошибок</h2>
            {errorStats.length === 0 ? (
              <p>Пока нет разобранных ошибок. Запросите оценки после разговора.</p>
            ) : (
              <ul>
                {errorStats.map((s) => {
                  const words = Math.max(1, totalWords);
                  const rate = ((s.count / words) * 100).toFixed(1);
                  return (
                    <li key={s.category}>
                      <strong>{s.category}</strong>: {s.count} ошибок, ≈ {rate} на 100 слов
                      {s.quotes.length > 0 && (
                        <div className="example" lang="en">{s.quotes.slice(0, 3).map((q) => `«${q}»`).join(' · ')}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </section>

      <footer>
        <div className="mic-meter" aria-hidden="true">
          <div className="mic-meter-fill" style={{ transform: `scaleX(${status === 'recording' ? micLevel : 0})` }} />
        </div>
        <button
          className={status === 'recording' ? 'recording' : ''}
          onClick={() => (status === 'recording' ? stopRecording() : void startRecording())}
          disabled={status === 'waiting' || historyFull}
        >
          {status === 'recording' ? 'Остановить и отправить' : 'Записать'}
        </button>
        {failedTurn?.retryable && (
          <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>
            Повторить
          </button>
        )}
        {failedTurn && !failedTurn.retryable && (
          <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>
            Записать заново
          </button>
        )}
        <span>
          {status === 'recording'
            ? 'Говорите по-английски.'
            : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}
        </span>
        {notice && <small>{notice}</small>}
      </footer>
    </main>
  );
}
