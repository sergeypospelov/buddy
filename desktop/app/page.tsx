'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Before first send, audio and text will be sent to Groq.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [warmUpTopic, setWarmUpTopic] = useState<string | null>(null);
  const [character, setCharacter] = useState<Character>('default');
  const [difficulty, setDifficulty] = useState<Difficulty>('simple');
  const [reviewResult, setReviewResult] = useState<ReviewResult | null>(null);
  const [exercise, setExercise] = useState<{ mistake: { quote: string; correction: string; explanation: string }; prompt?: string; feedback?: string; canRetry?: boolean } | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>('');
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const [exerciseAnswer, setExerciseAnswer] = useState('');
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number>(0);
  const speechSynthRef = useRef<SpeechSynthesisUtterance | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

const maxHistoryMessages = 100;
const topicsUrl = '/v1/topics';

const characters: { id: Character; name: string; description: string; avatar: (size: number) => React.ReactNode }[] = [
  {
    id: 'default', name: 'Buddy', description: 'Default',
    avatar: (s) => <img src="/brand/bear.webp" width={s} height={s} alt="" style={{ borderRadius: '50%', objectFit: 'cover' }} />,
  },
  {
    id: 'barista', name: 'Emma (Barista)', description: 'Barista',
    avatar: (s) => (
      <svg width={s} height={s} viewBox="0 0 64 64" fill="none" aria-label="Barista avatar">
        <circle cx="32" cy="32" r="32" fill="#6F4E37" />
        <circle cx="32" cy="24" r="10" fill="#D4A574" />
        <circle cx="29" cy="22" r="1.5" fill="#333" />
        <circle cx="35" cy="22" r="1.5" fill="#333" />
        <path d="M26 16 Q32 12 38 16" stroke="#333" strokeWidth="1.5" fill="none" />
        <rect x="24" y="34" width="16" height="20" rx="2" fill="#FFF" />
        <rect x="26" y="40" width="12" height="2" rx="1" fill="#6F4E37" />
        <rect x="26" y="44" width="12" height="2" rx="1" fill="#6F4E37" />
        <ellipse cx="32" cy="38" rx="3" ry="2" fill="#D4A574" />
      </svg>
    ),
  },
  {
    id: 'teacher', name: 'Prof. Collins', description: 'Teacher',
    avatar: (s) => (
      <svg width={s} height={s} viewBox="0 0 64 64" fill="none" aria-label="Teacher avatar">
        <circle cx="32" cy="32" r="32" fill="#2E4057" />
        <circle cx="32" cy="24" r="10" fill="#F0D5B0" />
        <circle cx="29" cy="22" r="1.5" fill="#333" />
        <circle cx="35" cy="22" r="1.5" fill="#333" />
        <rect x="22" y="12" width="20" height="4" rx="2" fill="#555" />
        <rect x="22" y="12" width="14" height="4" rx="2" fill="#888" />
        <path d="M26 16 Q32 12 38 16" stroke="#333" strokeWidth="1.5" fill="none" />
        <rect x="22" y="34" width="20" height="18" rx="2" fill="#E8D5B7" />
        <rect x="24" y="38" width="6" height="4" fill="#FFF" stroke="#999" strokeWidth="0.5" />
        <rect x="34" y="38" width="6" height="4" fill="#FFF" stroke="#999" strokeWidth="0.5" />
        <rect x="24" y="44" width="6" height="4" fill="#FFF" stroke="#999" strokeWidth="0.5" />
        <rect x="34" y="44" width="6" height="4" fill="#FFF" stroke="#999" strokeWidth="0.5" />
        <circle cx="40" cy="16" r="5" fill="#E8D5B7" />
        <circle cx="40" cy="16" r="3" fill="#FFF" />
      </svg>
    ),
  },
];

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Character = 'default' | 'barista' | 'teacher';
type Difficulty = 'simple' | 'complex';

type ReviewResult = {
  good_phrases: { text: string; explanation: string }[];
  mistakes: { quote: string; correction: string; explanation: string }[];
  scores: {
    grammar: { score: number | null; example?: string; explanation?: string; note?: string };
    tenses: { score: number | null; example?: string; explanation?: string; note?: string };
    vocabulary: { score: number | null; example?: string; explanation?: string; note?: string };
    coherence: { score: number | null; example?: string; explanation?: string; note?: string };
  };
};
const stopSpeech = useCallback(() => {
    if (speechSynthRef.current) { window.speechSynthesis.cancel(); speechSynthRef.current = null; setSpeakingIndex(null); }
  }, []);
  const speakMessage = useCallback((text: string, index: number) => {
    stopSpeech();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.onend = () => { setSpeakingIndex(null); speechSynthRef.current = null; };
    speechSynthRef.current = utterance; setSpeakingIndex(index);
    window.speechSynthesis.speak(utterance);
  }, [stopSpeech]);
  const toggleSpeech = useCallback((text: string, index: number) => {
    if (speakingIndex === index) { stopSpeech(); } else { speakMessage(text, index); }
  }, [speakingIndex, stopSpeech, speakMessage]);
  const startMicLevelMonitor = useCallback((stream: MediaStream) => {
    const audioCtx = new AudioContext();
    audioContextRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256; source.connect(analyser);
    analyserRef.current = analyser;
    const buffer = new Uint8Array(analyser.frequencyBinCount);
    const update = () => {
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i++) { const value = (buffer[i] - 128) / 128; sum += value * value; }
      setMicLevel(Math.min(1, Math.sqrt(sum / buffer.length) * 3));
      rafRef.current = requestAnimationFrame(update);
    };
    rafRef.current = requestAnimationFrame(update);
  }, []);
  const stopMicLevelMonitor = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    if (audioContextRef.current) { audioContextRef.current.close(); audioContextRef.current = null; }
    analyserRef.current = null; setMicLevel(0);
  }, []);
  const copyMessage = useCallback(async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        ta.remove();
      } catch (e2) {
        console.error('copy failed (both methods)', e2);
        return;
      }
    }
    setCopiedIndex(index);
    setTimeout(() => setCopiedIndex(null), 2000);
  }, []);
  const exportConversation = useCallback(() => {
    const lines: string[] = ['# Conversation with Buddy', ''];
    for (const msg of messages) {
      lines.push('**' + (msg.role === 'user' ? 'You' : 'Buddy') + ':**');
      lines.push(msg.text); lines.push('');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'buddy-conversation.md'; a.click();
    URL.revokeObjectURL(url);
  }, [messages]);
  const fetchMicDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const ais = devices.filter(d => d.kind === 'audioinput');
      setMicDevices(ais);
      if (ais.length > 0 && !selectedMicId) setSelectedMicId(ais[0].deviceId);
    } catch { }
  }, [selectedMicId]);
const sendTurn = async (audio: Blob, history: Message[] = messages) => {
    if (!audio.size) { setStatus('ready'); setFailedTurn(null); setNotice('No audio captured.'); return; }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    if (character !== 'default') form.append('character', character);
    if (difficulty !== 'simple') form.append('level', difficulty);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const r = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(r ? 'temporary' : 'unusable');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((cur) => [...cur, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setFailedTurn(null); setStatus('ready'); setWarmUpTopic(null);
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable');
      setFailedTurn({ audio, history: [...history], retryable });
      setStatus('ready');
    }
  };
  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('History full. Start a new conversation.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    // Закрываем старую статистику — она больше не актуальна
    setReviewResult(null);
    setExercise(null);
    try {
      const constraints: MediaStreamConstraints = { audio: selectedMicId ? { deviceId: { exact: selectedMicId } } : true, video: false };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((t) => t.stop()); return;
      }
      pendingStart.current = null;
      startMicLevelMonitor(stream);
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      mediaRecorder.onerror = () => { stream.getTracks().forEach((t) => t.stop()); recorder.current = null; stopMicLevelMonitor(); setStatus('ready'); };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        recorder.current = null; stopMicLevelMonitor();
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      setStatus('recording');
    } catch { pendingStart.current = null; setStatus('ready'); }
  };
  const stopRecording = () => { stopSpeech(); if (recorder.current?.state === 'recording') recorder.current.stop(); };
  const cancelRecording = (message: string) => {
    sessionToken.current += 1; pendingStart.current = null; cancelled.current = true;
    const ar = recorder.current;
    if (ar?.state === 'recording') ar.stop();
    ar?.stream.getTracks().forEach((t) => t.stop());
    recorder.current = null; stopMicLevelMonitor(); setStatus('ready');
  };
  const startNewConversation = () => {
    setMessages([]); setFailedTurn(null); setWarmUpTopic(null); setReviewResult(null); setExercise(null);
  };
  const requestReview = useCallback(async () => {
    if (messages.length < 2) return;
    setNotice('Requesting review...');
    try {
      const response = await fetch('/v1/review', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.code || response.statusText);
      }
      setReviewResult(await response.json() as ReviewResult);
      setNotice('');
    } catch (e) {
      setNotice(`Review failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }, [messages]);
  const handleExercise = useCallback(async (mistake: { quote: string; correction: string; explanation: string }, userAnswer?: string) => {
    setNotice('Requesting exercise...');
    try {
      const response = await fetch('/v1/exercise', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(userAnswer ? { mistake, user_answer: userAnswer } : { mistake }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.code || response.statusText);
      }
      const data = await response.json();
      if (userAnswer) {
        setExercise(prev => prev ? { ...prev, feedback: data.feedback, canRetry: data.can_retry } : null);
      } else {
        setExercise({ mistake, prompt: data.prompt });
      }
      setNotice('');
    } catch (e) {
      setNotice(`Exercise failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }, []);
  const fetchTopic = useCallback(async () => {
    try {
      const response = await fetch(topicsUrl);
      if (!response.ok) return;
      setWarmUpTopic((await response.json() as { topic: string }).topic);
    } catch { }
  }, []);
useEffect(() => {
    void fetch('/healthz').then((r) => { if (!r.ok) throw new Error(); }).catch(() => setNotice('Server unavailable.'));
  }, []);
  useEffect(() => { void fetchTopic(); void fetchMicDevices(); }, [fetchTopic, fetchMicDevices]);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea')) return;
      event.preventDefault(); spaceHeld.current = true; void startRecording(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceHeld.current) return;
      event.preventDefault(); spaceHeld.current = false;
      if (pendingStart.current?.fromSpace) { pendingStart.current = null; sessionToken.current += 1; return; }
      stopRecording();
    };
    const blur = () => {
      if (spaceHeld.current || pendingStart.current || recorder.current) { spaceHeld.current = false; cancelRecording('Cancelled'); }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const historyFull = messages.length >= maxHistoryMessages;
  const currentCharacter = characters.find(c => c.id === character);
  const hasMessages = messages.length > 0;
  const canReview = messages.length >= 2 && !reviewResult;
return (
    <main className="shell">
      <header>
        <h1 className="brand" aria-label="buddy" lang="en">
          <span className="character-avatar">
            {currentCharacter?.avatar(51)}
          </span>
          <img src="/brand/buddy.svg" width="116" height="40" alt="" />
          {character !== 'default' && currentCharacter && (
            <span className="character-badge">{currentCharacter.name}</span>
          )}
        </h1>
        <div className="header-controls">
          <select value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)} title="Difficulty">
            <option value="simple">Simple</option>
            <option value="complex">Complex</option>
          </select>
          <select value={character} onChange={(e) => setCharacter(e.target.value as Character)} title="Character">
            {characters.map(c => (<option key={c.id} value={c.id}>{c.name}</option>))}
          </select>
          {hasMessages && <button onClick={exportConversation}>Export .md</button>}
          {historyFull && <button onClick={startNewConversation}>New conversation</button>}
        </div>
      </header>

      <section className="conversation" aria-live="polite">
        {!hasMessages ? (
          <>
            <p className="empty">Say something in English to start.</p>
            {warmUpTopic && (
              <div className="warmup">
                <p lang="en">{warmUpTopic}</p>
                <button onClick={fetchTopic}>Another question</button>
              </div>
            )}
          </>
        ) : messages.map((msg, idx) => (
          <article className={`message ${msg.role}`} key={`${msg.role}-${idx}`}>
            <div className="label">
              {msg.role === 'user' ? 'You' : (
                <>
                  <span className="msg-avatar">
                    {currentCharacter?.avatar(20)}
                  </span>
                  {currentCharacter?.name || 'Buddy'}
                </>
              )}
              <button className="copy-btn" onClick={() => copyMessage(msg.text, idx)}>
                {copiedIndex === idx ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p lang="en">{msg.text}</p>
            {msg.role === 'buddy' && (
              <button className="speech-btn" onClick={() => toggleSpeech(msg.text, idx)}>
                {speakingIndex === idx ? 'Stop' : 'Speak'}
              </button>
            )}
          </article>
        ))}
        {status === 'waiting' && <p className="waiting">Waiting for Buddy...</p>}
{reviewResult && (
        <section className="review-section">
          <h2>Review</h2>
          <div className="good-phrases">
            <h3>Good phrases</h3>
            {reviewResult.good_phrases.map((p, i) => (
              <div key={i} className="review-item">
                <p lang="en" className="quote">{p.text}</p>
                <p className="explanation">{p.explanation}</p>
              </div>
            ))}
          </div>
          <div className="mistakes">
            <h3>Mistakes</h3>
            {reviewResult.mistakes.map((m, i) => (
              <div key={i} className="review-item mistake-item">
                <p lang="en" className="quote">{m.quote}</p>
                <p className="correction">&rarr; {m.correction}</p>
                <p className="explanation">{m.explanation}</p>
                <button onClick={() => handleExercise(m)}>Practice</button>
              </div>
            ))}
          </div>
          <div className="scores">
            <h3>Scores</h3>
            {(['grammar','tenses','vocabulary','coherence'] as const).map(key => {
              const s = reviewResult.scores[key];
              const label = { grammar:'Grammar', tenses:'Tenses', vocabulary:'Vocabulary', coherence:'Coherence' }[key];
              return (
                <div key={key} className="score-item">
                  <strong>{label}: </strong>
                  {s.score !== null ? `${s.score}/5` : (s.note || '-')}
                  {s.example && <p className="example" lang="en">{s.example}</p>}
                  {s.explanation && <p className="explanation">{s.explanation}</p>}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {exercise && (
        <section className="exercise-section">
          <h3>Exercise</h3>
          {exercise.prompt && !exercise.feedback && (
            <>
              <p>{exercise.prompt}</p>
              <textarea value={exerciseAnswer} onChange={(e) => setExerciseAnswer(e.target.value)} rows={3} />
              <button onClick={() => handleExercise(exercise.mistake, exerciseAnswer)}>Check</button>
            </>
          )}
          {exercise.feedback && (
            <>
              <p className="feedback">{exercise.feedback}</p>
              {exercise.canRetry && (
                <>
                  <textarea value={exerciseAnswer} onChange={(e) => setExerciseAnswer(e.target.value)} rows={3} />
                  <button onClick={() => handleExercise(exercise.mistake, exerciseAnswer)}>Retry</button>
                </>
              )}
              <button onClick={() => setExercise(null)}>Close</button>
            </>
          )}
        </section>
      )}

      <footer>
        {status === 'recording' && (
          <div className="mic-level-bar">
            <div className="mic-level-fill" style={{ width: `${Math.max(2, micLevel * 100)}%` }} />
          </div>
        )}
        <div className="footer-controls">
          {micDevices.length > 1 && (
            <select value={selectedMicId} onChange={(e) => setSelectedMicId(e.target.value)} title="Microphone">
              {micDevices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>{d.label || `Mic ${d.deviceId.slice(0,8)}`}</option>
              ))}
            </select>
          )}
          <button className={status === 'recording' ? 'recording' : ''}
            onClick={() => status === 'recording' ? stopRecording() : void startRecording()}
            disabled={status === 'waiting' || historyFull}>
            {status === 'recording' ? 'Stop & send' : 'Record'}
          </button>
          {failedTurn?.retryable && (
            <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Retry</button>
          )}
          {failedTurn && !failedTurn.retryable && (
            <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Record again</button>
          )}
          {canReview && <button onClick={requestReview}>Get review</button>}
        </div>
        {notice && <small>{notice}</small>}
      </footer>
    </section>
    </main>
  );
}
