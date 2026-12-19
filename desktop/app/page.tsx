'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string; id: string };
type Status = 'ready' | 'recording' | 'waiting';
type Character = { id: string; name: string; description: string; avatar: string };
type ReviewData = { highlightQuote?: string; highlightNote?: string; findings: { category: string; quote: string; correction: string; explanation: string }[]; criteria: Record<string, { score: string; example?: string; explanation?: string; insufficient: boolean }> };
const characters: Character[] = [
  { id: 'buddy', name: 'Buddy', description: 'A friendly English conversation partner', avatar: '🐻' },
  { id: 'barista', name: 'Alex the barista', description: 'A coffee shop roleplay partner', avatar: '☕' },
  { id: 'teacher', name: 'Sam the teacher', description: 'A patient practice coach', avatar: '📚' },
];
const prompts = ['What is one small thing that made you smile recently?', 'If you could visit any English-speaking city, where would you go?', 'What do you like to do on a relaxing weekend?', 'What food would you recommend to a visitor?'];

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<{ audio: Blob; history: Message[]; retryable: boolean } | null>(null);
  const [theme, setTheme] = useState('');
  const [difficulty, setDifficulty] = useState<'simple' | 'advanced'>('simple');
  const [character, setCharacter] = useState(characters[0]);
  const [micList, setMicList] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState('');
  const [meter, setMeter] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [draft, setDraft] = useState('');
  const [review, setReview] = useState<ReviewData | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [exerciseCategory, setExerciseCategory] = useState('');
  const [exerciseAnswer, setExerciseAnswer] = useState('');
  const [exerciseFeedback, setExerciseFeedback] = useState('');
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const previousPrompt = useRef('');
  const audioContext = useRef<AudioContext | null>(null);
  const meterFrame = useRef<number | null>(null);
  const audioRef = useRef<MediaStream | null>(null);
  const maxHistoryMessages = 100;

  useEffect(() => {
    const saved = localStorage.getItem('buddy-conversations');
    if (saved) { try { const parsed = JSON.parse(saved) as Message[]; setMessages(parsed); } catch { /* ignore corrupt local cache */ } }
    const enumerate = async () => { try { const devices = await navigator.mediaDevices.enumerateDevices(); setMicList(devices.filter(d => d.kind === 'audioinput')); } catch { /* permission may not be granted yet */ } };
    void enumerate();
    const devicesChanged = () => { void enumerate(); };
    navigator.mediaDevices?.addEventListener?.('devicechange', devicesChanged);
    return () => { navigator.mediaDevices?.removeEventListener?.('devicechange', devicesChanged); if (meterFrame.current) cancelAnimationFrame(meterFrame.current); audioContext.current?.close(); speechSynthesis.cancel(); };
  }, []);
  useEffect(() => { localStorage.setItem('buddy-conversations', JSON.stringify(messages)); }, [messages]);

  const stopMeter = () => { if (meterFrame.current) cancelAnimationFrame(meterFrame.current); meterFrame.current = null; setMeter(0); void audioContext.current?.close(); audioContext.current = null; };
  const trackLevel = (stream: MediaStream) => {
    audioRef.current = stream;
    try { const context = new AudioContext(); audioContext.current = context; const analyser = context.createAnalyser(); analyser.fftSize = 512; context.createMediaStreamSource(stream).connect(analyser); const data = new Uint8Array(analyser.frequencyBinCount); const tick = () => { analyser.getByteTimeDomainData(data); let sum = 0; for (const n of data) sum += (n - 128) ** 2; setMeter(Math.min(100, Math.round(Math.sqrt(sum / data.length) * 1.4))); meterFrame.current = requestAnimationFrame(tick); }; void context.resume(); tick(); } catch { /* recording remains usable without the meter */ }
  };
  const stopRecording = () => { if (recorder.current?.state === 'recording') recorder.current.stop(); };
  const cancelRecording = (message: string) => { sessionToken.current += 1; pendingStart.current = null; cancelled.current = true; const active = recorder.current; if (active?.state === 'recording') active.stop(); active?.stream.getTracks().forEach(t => t.stop()); recorder.current = null; stopMeter(); setDraft(''); setStatus('ready'); setNotice(message); };
  const sendTurn = async (audio: Blob, history: Message[] = messages) => {
    if (!audio.size) { setStatus('ready'); setFailedTurn(null); setNotice('Не удалось записать звук. Попробуйте ещё раз.'); return; }
    const form = new FormData(); form.append('audio', audio, 'turn.webm'); form.append('history', JSON.stringify(history.map(({ role, text }) => ({ role, text })))); form.append('difficulty', difficulty); form.append('character', character.id); form.append('topic', theme);
    setStatus('waiting'); setDraft(''); setReview(null); setExerciseCategory(''); setExerciseFeedback('');
    try { const response = await fetch('/v1/turns', { method: 'POST', body: form }); if (!response.ok) { const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500; throw new Error(retryable ? 'temporary turn failure' : 'unusable recording'); }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages(current => [...current, { role: 'user', text: result.transcript, id: crypto.randomUUID() }, { role: 'buddy', text: result.reply, id: crypto.randomUUID() }]); setFailedTurn(null); setStatus('ready'); setNotice('Реплика обработана.');
    } catch (error) { const retryable = !(error instanceof Error && error.message === 'unusable recording'); setFailedTurn({ audio, history: [...history], retryable }); setStatus('ready'); setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.'); }
  };
  const startNewConversation = () => { setMessages([]); setFailedTurn(null); setTheme(''); setReview(null); setExerciseCategory(''); setExerciseFeedback(''); setNotice('Новый разговор начат.'); };
  const suggestTopic = () => { const options = prompts.filter(p => p !== previousPrompt.current); const prompt = options[Math.floor(Math.random() * options.length)] || prompts[0]; previousPrompt.current = prompt; setTheme(prompt); setNotice('Тема для разминки выбрана. Можно начать запись, не используя её.'); };
  const exportConversation = () => { const body = `# Разговор с ${character.name}\n\n` + messages.map(m => `**${m.role === 'user' ? 'Вы' : character.name}:** ${m.text}`).join('\n\n'); const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([body], { type: 'text/markdown;charset=utf-8' })); link.download = 'buddy-conversation.md'; link.click(); URL.revokeObjectURL(link.href); };
  const speak = (text: string) => { speechSynthesis.cancel(); setSpeaking(true); const utterance = new SpeechSynthesisUtterance(text); utterance.lang = 'en-US'; utterance.onend = () => setSpeaking(false); utterance.onerror = () => setSpeaking(false); speechSynthesis.speak(utterance); };
  const copy = async (text: string) => { try { await navigator.clipboard.writeText(text); setNotice('Реплика скопирована.'); } catch { setNotice('Не удалось скопировать: проверьте разрешение буфера обмена.'); } };
  const requestReview = async () => { setReviewLoading(true); setReview(null); try { const response = await fetch('/v1/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ history: messages.map(({ role, text }) => ({ role, text })) }) }); if (!response.ok) throw new Error('Review unavailable'); setReview(await response.json() as ReviewData); } catch { setNotice('Не удалось подготовить разбор. Попробуйте ещё раз.'); } finally { setReviewLoading(false); } };
  const submitExercise = async () => { if (!exerciseAnswer.trim() || !exerciseCategory) return; try { const response = await fetch('/v1/exercise', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ history: messages.map(({ role, text }) => ({ role, text })), category: exerciseCategory, answer: exerciseAnswer }) }); if (!response.ok) throw new Error(); const result = await response.json() as { feedback: string }; setExerciseFeedback(result.feedback); setExerciseAnswer(''); } catch { setExerciseFeedback('Не удалось получить обратную связь. Попробуйте снова.'); } };
  const exercisePrompt = /tense|grammar/i.test(exerciseCategory) ? 'Tell me what you did yesterday. Try to keep the events in the past.' : /vocab/i.test(exerciseCategory) ? 'Describe a familiar place using three specific, varied words.' : /coher/i.test(exerciseCategory) ? 'Tell a short story with a clear beginning, middle, and ending.' : 'Give a short answer about a recent experience, then add one supporting detail.';
  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) { if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.'); return; }
    const token = ++sessionToken.current; cancelled.current = false; pendingStart.current = { token, fromSpace };
    try { speechSynthesis.cancel(); setSpeaking(false); const stream = await navigator.mediaDevices.getUserMedia({ audio: micId ? { deviceId: { exact: micId } } : true, video: false }); try { setMicList((await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput')); } catch { /* device names may stay hidden */ } if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) { stream.getTracks().forEach(t => t.stop()); return; }
      pendingStart.current = null; trackLevel(stream); const mediaRecorder = new MediaRecorder(stream); chunks.current = []; mediaRecorder.ondataavailable = e => { if (e.data.size) chunks.current.push(e.data); }; mediaRecorder.onerror = () => { stream.getTracks().forEach(t => t.stop()); stopMeter(); recorder.current = null; setStatus('ready'); setNotice('Запись прервалась. Попробуйте ещё раз.'); };
      mediaRecorder.onstop = () => { stream.getTracks().forEach(t => t.stop()); stopMeter(); recorder.current = null; if (cancelled.current) return; const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' }); void sendTurn(audio); };
      recorder.current = mediaRecorder; mediaRecorder.start(250); setStatus('recording'); setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch { pendingStart.current = null; setStatus('ready'); setNotice('Не удалось включить микрофон. Разрешите Buddy доступ к микрофону и попробуйте снова.'); }
  };
  useEffect(() => { void fetch('/healthz').then(r => { if (!r.ok) throw new Error(); }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.')); }, []);
  useEffect(() => { const down = (e: KeyboardEvent) => { if (e.code !== 'Space' || e.repeat || spaceHeld.current || (e.target as HTMLElement)?.matches('button, input, textarea, select')) return; e.preventDefault(); spaceHeld.current = true; void startRecording(true); }; const up = (e: KeyboardEvent) => { if (e.code !== 'Space' || !spaceHeld.current) return; e.preventDefault(); spaceHeld.current = false; if (pendingStart.current?.fromSpace) { pendingStart.current = null; sessionToken.current += 1; return; } stopRecording(); }; const blur = () => { if (spaceHeld.current || pendingStart.current || recorder.current) { spaceHeld.current = false; cancelRecording('Запись отменена: окно Buddy больше не активно.'); } }; window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur); return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); }; });
  const historyFull = messages.length >= maxHistoryMessages;

  return <main className="shell">
    <header><h1 className="brand" aria-label="buddy" lang="en"><img src="/brand/bear.webp" width="51" height="56" alt="" /><img src="/brand/buddy.svg" width="116" height="40" alt="" /></h1>
      <button className="subtle" onClick={suggestTopic}>Предложить тему</button>{messages.length > 0 && <><button className="subtle" onClick={exportConversation}>Экспорт .md</button><button className="subtle" onClick={() => void requestReview()} disabled={reviewLoading || status !== 'ready'}>{reviewLoading ? 'Разбираю…' : 'Итоговый разбор'}</button></>}{historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="settings" aria-label="Настройки разговора"><label>Собеседник <select value={character.id} onChange={e => setCharacter(characters.find(c => c.id === e.target.value) || characters[0])}>{characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label><span className="persona">{character.avatar} {character.description}</span><label>Речь <select value={difficulty} onChange={e => setDifficulty(e.target.value as 'simple' | 'advanced')}><option value="simple">Простая</option><option value="advanced">Сложнее</option></select></label><label>Микрофон <select value={micId} onChange={e => setMicId(e.target.value)}><option value="">Системный по умолчанию</option>{micList.map((d, i) => <option key={d.deviceId || i} value={d.deviceId}>{d.label || `Микрофон ${i + 1}`}</option>)}</select></label></section>
    <section className="conversation" aria-live="polite">{messages.length === 0 ? <div className="empty"><p>Чтобы начать, скажите что-нибудь по-английски.</p>{theme && <p className="topic">Тема: {theme}</p>}</div> : messages.map(message => <article className={`message ${message.role}`} key={message.id}><div className="label">{message.role === 'user' ? 'Вы' : <>{character.avatar} {character.name}</>}</div><p lang="en">{message.text}</p><div className="actions"><button className="text-button" onClick={() => void copy(message.text)}>Копировать</button>{message.role === 'buddy' && <button className="text-button" onClick={() => speaking ? (speechSynthesis.cancel(), setSpeaking(false)) : speak(message.text)}>{speaking ? 'Остановить озвучивание' : '🔊 Озвучить'}</button>}</div></article>)}{status === 'recording' && draft && <article className="message user draft"><div className="label">Черновик распознавания</div><p lang="en">{draft}</p></article>}{status === 'waiting' && <p className="waiting">{character.name} готовит ответ…</p>}
      {review && <section className="review"><h2>Разбор разговора</h2>{review.highlightQuote && <p><strong>Удачно:</strong> “{review.highlightQuote}” — {review.highlightNote}</p>}{review.findings.map((finding, i) => <article className="finding" key={`${finding.category}-${i}`}><strong>{finding.category}</strong><p>“{finding.quote}” → “{finding.correction}”</p><p>{finding.explanation}</p><button className="text-button" onClick={() => { setExerciseCategory(finding.category); setExerciseFeedback(''); }}>Потренировать это</button></article>)}{review.findings.length === 0 && <p>Явных ошибок в разговоре не нашлось.</p>}<h3>Критерии</h3><div className="criteria">{Object.entries(review.criteria).map(([name, item]) => <article key={name}><strong>{name}</strong><p>{item.insufficient ? 'Недостаточно данных' : `${item.score}/5`}</p>{item.example && <p>“{item.example}”</p>}{item.explanation && <small>{item.explanation}</small>}</article>)}</div></section>}
      {exerciseCategory && <section className="exercise"><h3>Упражнение: {exerciseCategory}</h3><p>{exercisePrompt}</p><textarea value={exerciseAnswer} onChange={e => setExerciseAnswer(e.target.value)} aria-label="Ваш ответ для упражнения"/><button onClick={() => void submitExercise()} disabled={!exerciseAnswer.trim()}>Отправить ответ</button>{exerciseFeedback && <div className="feedback"><p>{exerciseFeedback}</p><button className="text-button" onClick={() => { setExerciseFeedback(''); setExerciseAnswer(''); }}>Повторить попытку</button></div>}</section>}
    </section>
    <footer><div className="meter" aria-label={`Уровень микрофона ${meter}%`}><span style={{ width: `${meter}%` }} /></div><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span><small>{notice}</small></footer>
  </main>;
}
