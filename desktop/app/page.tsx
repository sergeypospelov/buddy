'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };
type Companion = { id: string; name: string; description: string; avatar: string };

interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

declare const webkitSpeechRecognition: { new (): SpeechRecognition };
declare const SpeechRecognition: { new (): SpeechRecognition };

const maxHistoryMessages = 100;

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [topic, setTopic] = useState<string | null>(null);
  const [fetchingTopic, setFetchingTopic] = useState(false);
  const [level, setLevel] = useState<'simple' | 'advanced'>('simple');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [draft, setDraft] = useState<string>('');
  const [recordingDots, setRecordingDots] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [companions, setCompanions] = useState<Companion[]>([]);
  const [companionId, setCompanionId] = useState<string | null>(null);
  const [microphones, setMicrophones] = useState<{ deviceId: string; label: string }[]>([]);
  const [microphoneId, setMicrophoneId] = useState<string>('');
  const [speakingBuddyIndex, setSpeakingBuddyIndex] = useState<number | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const micFrame = useRef<number | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const speechRecognitionRef = useRef<any>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

  const stopMicLevelMonitoring = () => {
    if (micFrame.current) {
      cancelAnimationFrame(micFrame.current);
      micFrame.current = null;
    }
    const ac = audioContext.current;
    if (ac) {
      try { ac.close(); } catch { }
      audioContext.current = null;
    }
    analyser.current = null;
    setMicLevel(0);
  };

  const startMicLevelMonitoring = (stream: MediaStream) => {
    stopMicLevelMonitoring();
    try {
      const ac = new (window.AudioContext || (window as any).webkitAudioContext)();
      const analyserNode = ac.createAnalyser();
      analyserNode.fftSize = 256;
      const source = ac.createMediaStreamSource(stream);
      source.connect(analyserNode);
      audioContext.current = ac;
      analyser.current = analyserNode;
      const bufferLength = analyserNode.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);
      const measure = () => {
        if (!analyser.current) return;
        analyser.current.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
        const rms = sum / bufferLength / 255;
        setMicLevel(rms);
        micFrame.current = requestAnimationFrame(measure);
      };
      micFrame.current = requestAnimationFrame(measure);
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
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    const sr = speechRecognitionRef.current;
    if (sr) {
      try { sr.abort(); } catch { }
      speechRecognitionRef.current = null;
    }
    stopMicLevelMonitoring();
    stopSpeaking();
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
    form.append('level', level);
    form.append('companion', companionId || '');
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setDraft('');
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
    setTopic(null);
    setDraft('');
    setNotice('Новый разговор начат.');
  };

  const fetchTopic = async () => {
    if (fetchingTopic) return;
    setFetchingTopic(true);
    try {
      const response = await fetch('/v1/topic', { method: 'GET' });
      if (!response.ok) {
        setNotice('Не удалось получить тему. Попробуйте записать реплику сами.');
        return;
      }
      const result = await response.json() as { question: string };
      if (result.question) {
        setTopic(result.question);
        setNotice('Предложенная тема выше — можете ответить на неё или сказать что-то своё.');
      }
    } catch {
      setNotice('Не удалось получить тему. Попробуйте записать реплику сами.');
    } finally {
      setFetchingTopic(false);
    }
  };

  const copyMessage = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Текст скопирован в буфер обмена.');
      return;
    } catch {
      // Fallback для Electron / старых браузеров
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'absolute';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setNotice('Текст скопирован в буфер обмена.');
    } catch {
      setNotice('Не удалось скопировать текст.');
    }
  };

  const speakBuddy = (index: number, text: string) => {
    if (typeof window === 'undefined' || !window.speechSynthesis) {
      setNotice('Озвучивание недоступно в этом браузере.');
      return;
    }
    window.speechSynthesis.cancel();
    setSpeakingBuddyIndex(index);
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1;
    utterance.onend = () => {
      if (speakingBuddyIndex === index) {
        setSpeakingBuddyIndex(null);
      }
    };
    utterance.onerror = () => {
      if (speakingBuddyIndex === index) {
        setSpeakingBuddyIndex(null);
      }
    };
    window.speechSynthesis.speak(utterance);
  };

  const stopSpeaking = () => {
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    setSpeakingBuddyIndex(null);
  };

  const exportConversation = () => {
    if (messages.length === 0) return;
    const lines = messages.map((message, index) => {
      const author = message.role === 'user' ? 'Вы' : (selectedCompanion ? selectedCompanion.name : 'Buddy');
      return `**${index + 1}. ${author}:** ${message.text}`;
    });
    const mdContent = `# Разговор с Buddy\n\n${lines.join('\n\n')}\n`;
    const blob = new Blob([mdContent], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `buddy-conversation-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setNotice('Разговор экспортирован в .md файл.');
  };

  const toggleLevel = () => {
    setLevel((prev) => (prev === 'simple' ? 'advanced' : 'simple'));
    setNotice(`Сложность речи: ${level === 'simple' ? 'сложная' : 'простая'}`);
  };

  const fetchCompanions = async () => {
    try {
      const response = await fetch('/v1/companions', { method: 'GET' });
      if (!response.ok) return;
      const data = await response.json() as Companion[];
      if (data.length > 0) {
        setCompanions(data);
        setCompanionId(data[0].id);
      }
    } catch {
      // 컴аньоны не критичны — продолжим без выбора
    }
  };

  const selectCompanion = (id: string) => {
    setCompanionId(id);
    const c = companions.find((x) => x.id === id);
    if (c) setNotice(`Собеседник: ${c.name}`);
  };

  const selectMicrophone = (id: string) => {
    setMicrophoneId(id);
    const m = microphones.find((x) => x.deviceId === id);
    if (m) setNotice(`Микрофон: ${m.label}`);
  };

  const loadMicrophones = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      setMicrophones(inputs);
      if (inputs.length > 0 && !microphoneId) {
        setMicrophoneId(inputs[0].deviceId);
      }
    } catch {
      // не критично — запись будет работать с устройством по умолчанию
    }
  };

  const selectedCompanion = companions.find((c) => c.id === companionId);

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: microphoneId ? { exact: microphoneId } : undefined }, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;

      startMicLevelMonitoring(stream);

      const Sr = typeof window !== 'undefined' && ((window as any).webkitSpeechRecognition || (window as any).SpeechRecognition);
      if (Sr) {
        try {
          const sr = new (Sr as any)();
          sr.continuous = true;
          sr.interimResults = true;
          sr.lang = 'en-US';
          sr.onresult = (event: SpeechRecognitionEvent) => {
            let finalText = '';
            let interimText = '';
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const transcript = event.results[i][0].transcript;
              if (event.results[i].isFinal) {
                finalText += transcript + ' ';
              } else {
                interimText += transcript;
              }
            }
            if (finalText) {
              setDraft((prev) => prev + (prev && !prev.endsWith(' ') ? ' ' : '') + finalText.trim());
            } else if (interimText) {
              setDraft(interimText);
            }
          };
          sr.onerror = (event: any) => {
            setNotice('Черновик недоступен: ошибка распознавания речи.');
            console.error('SpeechRecognition error:', event);
          };
          sr.onend = () => { };
          sr.start();
          speechRecognitionRef.current = sr;
        } catch (e: any) {
          setNotice('Черновик недоступен: SpeechRecognition не стартовал (' + e.message + ').');
          console.error('SpeechRecognition start failed:', e);
        }
      } else {
        setNotice('Черновик недоступен: SpeechRecognition не поддерживается в этом браузере.');
      }

      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        const sr = speechRecognitionRef.current;
        if (sr) { try { sr.abort(); } catch { } speechRecognitionRef.current = null; }
        setDraft('');
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
        stopSpeaking();
      };

      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        const sr = speechRecognitionRef.current;
        if (sr) { try { sr.abort(); } catch { } speechRecognitionRef.current = null; }
        recorder.current = null;
        stopMicLevelMonitoring();
        if (cancelled.current) {
          setDraft('');
          return;
        }
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        setDraft('Распознавание…');
        setStatus('waiting');
        stopSpeaking();
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      setStatus('recording');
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
    void fetchCompanions();
    void loadMicrophones();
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
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
      {messages.length > 0 && (
        <>
          <button onClick={toggleLevel} disabled={status === 'waiting'}>
            Сложность: {level === 'simple' ? 'простая' : 'сложная'}
          </button>
          <button onClick={exportConversation} disabled={status === 'waiting'}>Экспорт разговора</button>
          {companions.length > 0 && (
            <select value={companionId ?? ''} onChange={(e) => selectCompanion(e.target.value)} disabled={status === 'waiting'} className="companion-select">
              {companions.map((c) => <option key={c.id} value={c.id}>{c.avatar} {c.name}</option>)}
            </select>
          )}
          {microphones.length > 0 && (
            <select value={microphoneId} onChange={(e) => selectMicrophone(e.target.value)} disabled={status === 'waiting'} className="microphone-select">
              {microphones.map((m) => <option key={m.deviceId} value={m.deviceId}>{m.label}</option>)}
            </select>
          )}
        </>
      )}
    </header>
    <section className="conversation" aria-live="polite">
      {status === 'recording' && (
        <div className="draft-block">
          <span className="draft-label">Черновик:</span>
          <span lang="en" className={draft ? '' : 'draft-dots'}>{draft || 'Запись идёт'}</span>
        </div>
      )}
      {messages.length === 0 ? (
        <>
          <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
          <button onClick={fetchTopic} disabled={fetchingTopic || status !== 'ready'}>
            {fetchingTopic ? 'Ищет тему…' : 'Предложить тему'}
          </button>
          {topic && <p className="topic">Предложенная тема: <span lang="en">{topic}</span></p>}
        </>
      ) : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="label">{message.role === 'user' ? 'Вы' : (selectedCompanion ? selectedCompanion.name : 'Buddy')}</div>{message.role === 'buddy' && <span className="buddy-avatar">{selectedCompanion?.avatar ?? '🤖'}</span>}<p lang="en">{message.text}</p><button className="copy-btn" onClick={() => void copyMessage(message.text)}>Копировать</button>{message.role === 'buddy' && <button className={`speak-btn${speakingBuddyIndex === index ? ' speaking' : ''}`} onClick={(e) => { e.stopPropagation(); void speakBuddy(index, message.text); }}>{speakingBuddyIndex === index ? 'Остановить' : 'Озвучить'}</button>}</article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{status === 'recording' && <div className="mic-meter"><div className="mic-meter-fill" style={{ width: `${Math.round(micLevel * 100)}%` }}></div></div>}{notice && <small>{notice}</small>}</footer>
  </main>;
}
