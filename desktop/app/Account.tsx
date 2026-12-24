import { useEffect, useState } from 'react';
import { startGoogle, googleReturn, rates, type Rate, historyList, login, logout, profile, remove, restore, save, saveProfile, sendCode, type Chat, type Settings } from './cloud';
import { criteria } from './review';
import { silence } from './playback';

export function Account({settings,change,chat,open,locked}: {
  settings:Settings; change:(value:Settings)=>void; chat:Chat; open:(chat?:Chat)=>void; locked:boolean;
}) {
  const [email,setEmail] = useState('');
  const [code,setCode] = useState('');
  const [signed,setSigned] = useState(false);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const [summary,setSummary] = useState<Rate[]>([]);
  const [list,setList] = useState<Awaited<ReturnType<typeof historyList>>>([]);
  async function run(action:()=>Promise<void>) {
    setBusy(true);
    setNotice('');
    try { await action(); }
    catch { setNotice('Ошибка запроса. Проверьте подключение и срок действия ссылки или войдите снова.'); }
    finally { setBusy(false); }
  }
  async function refresh() { setList(await historyList()); setSummary(await rates()); }
  async function complete(address:string) {
    setEmail(address);
    setSigned(true);
    const saved = await profile();
    if (saved) change(saved);
    await refresh();
  }
  async function google(action:Promise<string | undefined>) {
    await run(async () => {
      let address;
      try { address = await action; }
      catch { setNotice('Не удалось войти через Google. Попробуйте ещё раз или войдите по почте.'); return; }
      if (address) await complete(address);
    });
  }
  useEffect(() => {
    const action = googleReturn();
    if (action) void google(action);
  }, []);
  return <details open={!signed}>
    <summary>{signed ? email : 'Вход в аккаунт'}</summary>
    {signed && <button onClick={() => { silence(); void logout().catch(() => {}); location.reload(); }}>Выйти</button>}
    <fieldset disabled={busy || locked}>
      {!signed ? <div className="controls">
        <button type="button" onClick={() => void google(startGoogle())}>Войти через Google</button>
        <span>или</span>
        <input type="email" placeholder="Email" value={email} onChange={e => setEmail(e.target.value)}/>
        <button onClick={() => void run(async () => { await sendCode(email.trim()); setNotice('Откройте новое письмо. Скопируйте адрес ссылки Sign in или Confirm your email, не переходя по ней.'); })}>Получить письмо</button>
        <input type="password" autoComplete="off" placeholder="Ссылка или код из письма" aria-label="Ссылка или код из письма" value={code} onChange={e => setCode(e.target.value)}/>
        <button onClick={() => void run(async () => {
          setCode('');
          try { await login(email,code); }
          catch { setNotice('Проверьте адрес почты и скопируйте неиспользованную ссылку из последнего письма.'); return; }
          await complete(email.trim());
        })}>Войти</button>
      </div> : <>

        <p><label><input type="checkbox" checked={settings.memory} onChange={e =>
          change({...settings,memory:e.target.checked})}/> Запоминать сообщённые мной факты</label></p>
        {settings.facts.map((fact,i) => <div key={i}>
          <input value={fact} onChange={e => change({...settings,facts:settings.facts.map((f,j) => i===j ? e.target.value : f)})}/>
          <button onClick={() => change({...settings,facts:settings.facts.filter((_,j) => i!==j)})}>Удалить факт</button>
        </div>)}
        <button onClick={() => void run(async () => {await saveProfile(settings); setNotice('Настройки и факты сохранены.');})}>Сохранить настройки и факты</button>
        <p>При сохранении разговора сервер сохранит в вашем аккаунте исходные аудиозаписи отправленных реплик, транскрипты, ответы Buddy и готовый разбор.</p>
        <button disabled={!chat.messages.length} onClick={() => void run(async () => {
          await saveProfile(settings); await save(chat); await refresh(); setNotice('Разговор сохранён.');
        })}>Сохранить разговор</button>
        <button onClick={() => void run(refresh)}>Обновить историю</button>
        {list.map(item => <div className="controls" key={item.id}>
          <button onClick={() => void run(async () => open(await restore(item)))}>{item.messages[0]?.text.slice(0,55)}</button>
          <button onClick={() => void run(async () => {
            if (!confirm('Удалить разговор и его записи?')) return;
            await remove(item);
            if (chat.id === item.id) open();
            await refresh();
          })}>Удалить</button>
        </div>)}
        {list.some(c => c.review) && <section><h3>Ошибки в сохранённых разборах</h3>
          {summary.map(row => <details key={row.category}>
            <summary>{criteria[row.category as keyof typeof criteria]} · {row.occurrences} · {row.frequency.toFixed(2)} на 100 слов</summary>
            {row.examples.map((text,i) => <p key={i}>{text}</p>)}
          </details>)}
        </section>}
      </>}
    </fieldset>
    {notice}
  </details>;
}
