'use client';

import { Account } from './Account';
import { practice } from './practice';
import { api, cloud, saveProfile, type Settings } from './cloud';
import { useEffect, useRef, useState } from 'react';

import { download, type Message } from './conversation';

import { Microphone } from './Microphone';

import { play, silence } from './playback';

import { ReviewPanel } from './ReviewPanel';
import type { Review } from './review';

const people = [
  {id: 'buddy', name: 'Buddy', avatar: '🐻', description: 'Друг для беседы'},
  {id: 'barista', name: 'Sam', avatar: '☕', description: 'Бариста принимает заказ'},
  {id: 'teacher', name: 'Emma', avatar: '👩‍🏫', description: 'Преподаватель помогает отработать фразы'},
];
const questions = ['What made you smile today?', 'Where would you like to travel?', 'What do you enjoy cooking?'];
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };

const maxHistoryMessages = 100;

export default function Home() {
  const [chatId,setChatId] = useState('');
  useEffect(() => setChatId(crypto.randomUUID()), []);
  const [memory,setMemory] = useState(false);
  const [facts,setFacts] = useState<string[]>([]);
  function change(settings:Settings) {
    setMemory(settings.memory); setFacts(settings.facts); setPerson(settings.person); setLevel(settings.level);
  }
  const [review,setReview] = useState<Review>();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Message | null>(null);
  const [device, setDevice] = useState('');
  const [streamInput, setStreamInput] = useState<MediaStream | null>(null);
  const [person, setPerson] = useState(0);
  const [level, setLevel] = useState('normal');
  const partner = people[person];
  const [topic, setTopic] = useState(-1);
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Во время записи фрагменты аудио передаются в Groq для черновика. После остановки отправляются запись и текст диалога.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);

  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    setDraft('');
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null; setStreamInput(null);
    setStatus('ready');
    setNotice(message);
  };

  const answer = async (turn: Message, history: Message[]) => {
    setPending(turn);
    setFailedTurn(null);
    setStatus('waiting');
    try {
      const response = await api('/v1/answer', {
        method: 'POST', headers: {'Content-Type':'application/json','X-Level':level,'X-Partner':partner.id},
        body: JSON.stringify({history:history.map(({role,text}) => ({role,text})), text:turn.text,facts:memory ? facts : []})
      });
      if (!response.ok) throw Error();
      const reply: string = await response.json();
      setMessages([...history, turn, {role:'buddy',text:reply,author:partner.name,avatar:partner.avatar}]);
      setPending(null);
      setNotice('Реплика обработана.');
      if (memory) {
        try {
          const found = await practice('facts',turn.text);
          if (!Array.isArray(found) || found.some(f => typeof f !== 'string')) throw Error();
          const updated = [...new Set([...facts,...found])].slice(0,50);
          await saveProfile({person,level,memory,facts:updated});
          setFacts(updated);
        } catch { setNotice('Реплика обработана, но память не обновилась.'); }
      }
    } catch { setNotice('Не удалось получить ответ. Повторите отправку.'); }
    finally { setStatus('ready'); }
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    setReview(undefined);
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history.map(({role,text}) => ({role,text}))));
    setStatus('waiting');
    try {
      const response = await api('/v1/turns', { method: 'POST', headers: {'X-Transcribe-Only':'1'}, body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply?: string; words?: Message['words'] };
      if (!result.reply) return answer({role:'user',text:result.transcript,audio,words:result.words},history);
      setMessages((current) => [...current, { role: 'user', text: result.transcript, audio }, { role: 'buddy', text: result.reply!, author: partner.name, avatar: partner.avatar }]);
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
    silence(); setPending(null); setChatId(crypto.randomUUID());
    setReview(undefined);
    setTopic(-1);
    setMessages([]);
    setFailedTurn(null);
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (pendingStart.current || pending || status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    silence();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: device ? { deviceId: {exact: device} } : true, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      const parts: Blob[] = [];
      let busy = false;
      mediaRecorder.ondataavailable = (event) => { if (!event.data.size) return;
        parts.push(event.data);
        if (busy || mediaRecorder.state !== 'recording' || token !== sessionToken.current) return;
        busy = true;
        void api('/v1/draft', {method:'POST', body:new Blob(parts)})
          .then(r => r.ok ? r.json() : '').then(text => {
            if (token === sessionToken.current && mediaRecorder.state === 'recording' && text) setDraft(text);
          }).catch(() => {}).finally(() => { busy = false; }); };
      mediaRecorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        if (token !== sessionToken.current) return;
        setDraft('');
        recorder.current = null; setStreamInput(null);
        setStatus('ready');
        sessionToken.current += 1;
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        if (token !== sessionToken.current) return;
        setDraft('');
        recorder.current = null; setStreamInput(null);
        if (cancelled.current) return;
        const audio = new Blob(parts, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(4000);
      setStreamInput(stream);
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон. В браузере разрешите доступ в настройках сайта и попробуйте снова.');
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
      {messages.length > 0 && <button onClick={() => download(messages)}>Скачать .md</button>}
      {(messages.length > 0 || pending) && <button disabled={status !== 'ready'} onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <div className="controls">
      <select aria-label="Собеседник" disabled={status !== 'ready'} value={person} onChange={e => setPerson(Number(e.target.value))}>
        {people.map((p,i) => <option key={p.id} value={i}>{p.avatar} {p.name} · {p.description}</option>)}
      </select>
      <select aria-label="Сложность" disabled={status !== 'ready'} value={level} onChange={e => setLevel(e.target.value)}>
        <option value="simple">Простая речь</option><option value="normal">Обычная речь</option><option value="advanced">Сложная речь</option>
      </select>
    </div>
    {cloud && <Account settings={{person,level,memory,facts}} change={change}
      locked={status !== 'ready' || !!pending} chat={{id:chatId,messages,review}}
      open={item => {
        startNewConversation();
        if (item) { setChatId(item.id); setMessages(item.messages); setReview(item.review); }
      }}/>}
    <Microphone device={device} select={setDevice} stream={streamInput} disabled={status !== 'ready'} />
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        {topic >= 0 && <p lang="en">{questions[topic]}</p>}
        <button onClick={() => setTopic((topic + 1) % questions.length)}>{topic < 0 ? 'Предложить тему' : 'Другой вопрос'}</button>
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="label">{message.role === 'user' ? 'Вы' : <>{message.avatar} {message.author || 'Buddy'}</>}</div><p lang="en">{message.text}</p>
        {message.role === 'buddy' && <>
          <span className="face" aria-hidden="true">• •<i id={'mouth-'+index}/></span>
          <button disabled={status !== 'ready'} onClick={() => void play(message.text, document.getElementById('mouth-'+index)).catch(() => setNotice('Для озвучивания нужен espeak-ng на сервере.'))}>Озвучить</button>
          <button onClick={silence}>Стоп</button>
        </>}
        {message.audio && <button disabled={status !== 'ready'} onClick={() => void play(message.audio!).catch(() => setNotice('Запись недоступна.'))}>Прослушать</button>}
        <button onClick={async () => {
          try {
            const copy = (window as Window & { buddyCopy?: (text: string) => Promise<void> }).buddyCopy;
            if (copy) await copy(message.text);
            else await navigator.clipboard.writeText(message.text);
            setNotice('Скопировано.');
          } catch { setNotice('Не удалось скопировать текст.'); }
        }}>Копировать</button>
      </article>)}
      {draft && <p>Черновик · {draft}</p>}
      {pending && <p>{pending.text}</p>}
      {pending && status === 'ready' && <button onClick={() => void answer(pending,messages)}>Повторить</button>}
      {status === 'waiting' && <p className="waiting">{pending ? 'Buddy готовит ответ…' : 'Ждём ответ Buddy…'}</p>}
    </section>
    {status === 'ready' && !pending && <ReviewPanel key={chatId} messages={messages} review={review} update={setReview}/>}
    <footer><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull || !!pending}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status !== 'ready'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
