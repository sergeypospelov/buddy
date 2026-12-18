'use client';

import { useEffect, useRef, useState } from 'react';

type Message = { role: 'user' | 'buddy'; text: string };
type Status = 'ready' | 'recording' | 'waiting';
type SpeechLevel = 'simple' | 'advanced';
type FailedReply = { transcript: string; history: Message[]; level: SpeechLevel };
type AudioInput = Pick<MediaDeviceInfo, 'deviceId' | 'label'>;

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

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Речь распознаётся на устройстве. Текст диалога передаётся в Groq для генерации ответа. При первом запуске распознавания модель загружается один раз.');
  const [failedReply, setFailedReply] = useState<FailedReply | null>(null);
  const [copyNotice, setCopyNotice] = useState('');
  const [difficulty, setDifficulty] = useState<SpeechLevel>('simple');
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
  const recordingLevel = useRef<SpeechLevel>('simple');
  const meterContext = useRef<AudioContext | null>(null);
  const meterFrame = useRef<number | null>(null);
  const recognitionWorker = useRef<Worker | null>(null);
  const activeRecognitionSession = useRef<number | null>(null);
  const recognitionContext = useRef<AudioContext | null>(null);
  const recognitionSource = useRef<MediaStreamAudioSourceNode | null>(null);
  const recognitionProcessor = useRef<ScriptProcessorNode | null>(null);
  const recognitionSilencer = useRef<GainNode | null>(null);
  const recordingHistory = useRef<Message[]>([]);
  const finalized = useRef(false);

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
    if (!micOpen || status !== 'ready' || !selectedDeviceId || !selectedDeviceAvailable) return;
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

  const generateReply = async (transcript: string, history: Message[], level: SpeechLevel) => {
    setStatus('waiting');
    setWaitingText('Buddy готовит ответ…');
    try {
      const response = await fetch('/v1/replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history, transcript, level }),
      });
      if (!response.ok) throw new Error('reply generation failed');
      const result = await response.json() as { reply: string };
      setMessages((current) => [...current, { role: 'buddy', text: result.reply }]);
      setFailedReply(null);
      setTranscriptionFailed(false);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch {
      setFailedReply({ transcript, history: [...history], level });
      setStatus('ready');
      setNotice('Не удалось получить ответ Buddy. Повторите генерацию без новой записи.');
    }
  };

  const acceptTranscript = (transcript: string) => {
    const text = transcript.trim();
    setDraftText('');
    if (!text) {
      setStatus('ready');
      setTranscriptionFailed(true);
      setNotice('Не удалось разобрать запись. Запишите реплику заново.');
      return;
    }
    setTranscriptionFailed(false);
    const history = recordingHistory.current.map((message) => ({ ...message }));
    setMessages((current) => [...current, { role: 'user', text }]);
    setNotice('Buddy готовит ответ…');
    void generateReply(text, history, recordingLevel.current);
  };

  const retryReply = () => {
    if (!failedReply || status === 'waiting') return;
    void generateReply(failedReply.transcript, failedReply.history, failedReply.level);
  };

  const startNewConversation = () => {
    setMessages([]);
    setFailedReply(null);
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
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    if (!selectedDeviceAvailable) {
      setNotice('Выбранный микрофон недоступен. Выберите другое устройство.');
      return;
    }
    releasePreview();
    setMicOpen(false);
    const token = ++sessionToken.current;
    cancelled.current = false;
    finalized.current = false;
    setTranscriptionFailed(false);
    recordingLevel.current = difficulty;
    recordingHistory.current = messages.map((message) => ({ ...message }));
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

      const worker = recognitionWorker.current ?? new Worker(new URL('../workers/speech-recognition.worker.ts', import.meta.url), { type: 'module' });
      recognitionWorker.current = worker;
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
      pendingStart.current = null;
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

      const mediaRecorder = new MediaRecorder(stream);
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
          discardRecognition();
          setStatus('ready');
          setNotice('Не удалось записать звук. Попробуйте ещё раз.');
          return;
        }
        const activeWorker = recognitionWorker.current;
        if (!activeWorker) {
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
    } catch {
      if (token !== sessionToken.current) {
        discardRecognition();
        releaseRecording();
        return;
      }
      pendingStart.current = null;
      discardRecognition();
      releaseRecording();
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

  useEffect(() => () => {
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
      <label className="difficulty-control">Уровень ответов
        <select aria-label="Уровень речи Buddy" value={difficulty} onChange={(event) => setDifficulty(event.target.value as SpeechLevel)}>
          <option value="simple">Простой</option>
          <option value="advanced">Сложный</option>
        </select>
      </label>
      <button disabled={status === 'recording'} onClick={() => {
        const next = !micOpen;
        setMicOpen(next);
        if (next) void refreshDevices(true);
        else releasePreview();
      }}>{micOpen ? 'Скрыть микрофоны' : 'Настроить микрофон'}</button>
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
      <button onClick={exportConversation}>Экспортировать разговор</button>
    </header>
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
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="label">{message.role === 'user' ? 'Вы' : 'Buddy'}</div><p lang="en">{message.text}</p><button className="copy-message" onClick={() => void copyMessage(message.text)} aria-label="Скопировать реплику">Копировать</button></article>)}
      {draftText && <article className="draft-message" aria-label="Черновик распознавания"><div className="label">Черновик</div><p lang="en">{draftText}</p></article>}
      {status === 'waiting' && <p className="waiting">{waitingText}</p>}
    </section>
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull || !selectedDeviceAvailable}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{status === 'recording' && <button className="cancel-recording" onClick={() => cancelRecording('Запись отменена.')}>Отменить</button>}{failedReply && <button onClick={retryReply} disabled={status !== 'ready'}>Повторить генерацию</button>}{transcriptionFailed && <button onClick={() => { setTranscriptionFailed(false); setNotice('Запишите реплику заново.'); }}>Записать заново</button>}<div className="mic-meter" role="progressbar" aria-label="Уровень сигнала микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={meterLevel} data-active={meterLevel > 0}><div className="mic-meter-fill" style={{ width: `${meterLevel}%` }} /></div><span>{status === 'recording' ? 'Говорите по-английски. Черновик обновляется во время записи.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}{copyNotice && <small role="status">{copyNotice}</small>}</footer>
  </main>;
}
