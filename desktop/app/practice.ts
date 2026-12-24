import { api } from './cloud';
export async function practice(task:string, input:unknown) {
  const r = await api('/v1/practice', {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({task,text:JSON.stringify(input)})});
  if (!r.ok) throw Error();
  return r.json();
}
