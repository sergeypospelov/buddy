import type { Message } from './conversation';
import type { Review } from './review';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
export const cloud = !!url && !!key;
let token = '';
let owner = '';
export function api(path:string, options:RequestInit) {
  if (!path.startsWith("/v1/")) throw Error();
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization','Bearer '+token);
  return fetch(path,{...options,headers});
}

async function request(path:string, method='GET', data?:unknown) {
  if (!url?.startsWith("https://") || !key?.startsWith('sb_publishable_')) throw Error();
  const response = await fetch(url+path,{
    method, cache:'no-store',
    headers:{apikey:key, 'Content-Type':'application/json', Prefer:'resolution=merge-duplicates',
      ...(token ? {Authorization:'Bearer '+token} : {})},
    body:data === undefined ? undefined : JSON.stringify(data)
  });
  if (!response.ok) throw Error();
  const body = await response.text();
  return body ? JSON.parse(body) : null;
}

export const sendCode = (email:string) => request('/auth/v1/otp','POST',{email});
export async function login(email:string,code:string) {
  const input = code.trim();
  const address = email.trim().toLowerCase();
  if (!address || !input) throw Error();
  let payload;
  if (/^\d+$/.test(input)) {
    payload = {email:address,token:input,type:'email'};
  } else {
    // Never navigate to a pasted URL or forward its redirect target.
    const link = new URL(input);
    const hash = link.searchParams.get('token');
    if (link.origin !== url || link.pathname !== '/auth/v1/verify' ||
        link.username || link.password || !hash ||
        !['magiclink','signup','email'].includes(link.searchParams.get('type') || '')) throw Error();
    payload = {token_hash:hash,type:'email'};
  }
  const result = await request('/auth/v1/verify','POST',payload);
  if (result.user?.email?.toLowerCase() !== address) throw Error();
  useSession(result);
}

function useSession(result: {access_token:string; user:{id:string;email:string}}) {
  if (!result.access_token || !result.user?.id || !result.user.email) throw Error();
  owner = result.user.id;
  token = result.access_token;
  return result.user.email;
}

declare global {
  interface Window { buddyGoogle?: (origin:string, challenge:string) => Promise<string> }
}

const verifierKey = 'buddy.google.pkce';
function base64url(bytes:Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

async function exchange(auth_code:string, code_verifier:string) {
  const result = await request('/auth/v1/token?grant_type=pkce','POST',{auth_code,code_verifier});
  return useSession(result);
}

export async function startGoogle() {
  if (!url || !cloud) throw Error();
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier));
  const challenge = base64url(new Uint8Array(digest));
  if (window.buddyGoogle) {
    const code = await window.buddyGoogle(url,challenge);
    return exchange(code,verifier);
  }
  const params = new URLSearchParams({
    provider:'google', redirect_to:location.origin+'/',
    code_challenge:challenge, code_challenge_method:'s256'
  });
  sessionStorage.setItem(verifierKey,verifier);
  location.assign(url+'/auth/v1/authorize?'+params);
}

export function googleReturn() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const error = params.has('error') || new URLSearchParams(location.hash.slice(1)).has('error');
  if (!code && !error) return;
  const verifier = sessionStorage.getItem(verifierKey);
  history.replaceState(null,'',location.pathname);
  sessionStorage.removeItem(verifierKey);
  if (!verifier || !code || error) return Promise.reject(new Error('Google sign-in cancelled'));
  return exchange(code,verifier);
}
export async function logout() {
  const revoke = request('/auth/v1/logout?scope=local','POST');
  owner = ''; token = '';
  await revoke;
}

export type Settings = {person:number; level:string; memory:boolean; facts:string[]};
export type Chat = {id:string; messages:Message[]; review?:Review};
type Saved = {id:string; messages:(Omit<Message,'audio'> & {audio?:string})[]; review?:Review};
export const profile = async ():Promise<Settings | undefined> =>
  (await request('/rest/v1/profiles?select=settings'))[0]?.settings;
export const saveProfile = (settings:Settings) => request('/rest/v1/profiles','POST',{owner,settings});
export const historyList = ():Promise<Saved[]> => request('/rest/v1/chats?select=id,messages,review&order=created_at.desc');
export type Rate = {category:string; occurrences:number; frequency:number; examples:string[]};
export const rates = ():Promise<Rate[]> => request('/rest/v1/error_rates');

const paths = new WeakMap<Blob,string>();
async function audioRequest(path:string, method:string, body?:Blob | string) {
  if (!url?.startsWith("https://") || !owner || !key || !token) throw Error();
  const response = await fetch(url+'/storage/v1/object/'+path, {
    method, cache:'no-store', body,
    headers: {apikey:key, Authorization:'Bearer '+token,
      'Content-Type':body instanceof Blob ? 'audio/webm' : 'application/json'}
  });
  if (!response.ok) throw Error();
  return response;
}
async function drop(names:string[]) {
  if (names.length) await audioRequest('recordings','DELETE',JSON.stringify({prefixes:names}));
}
export async function remove(chat:Saved) {
  const names = chat.messages.flatMap(m => m.audio ? [m.audio] : []);
  await drop(names);
  await request('/rest/v1/chats?id=eq.'+encodeURIComponent(chat.id),'DELETE');
}

export async function save(chat:Chat) {
  const messages:Saved['messages'] = [];
  const uploaded = new Map<Blob,string>();
  try {
    for (const {audio,...m} of chat.messages) {
      if (!audio) { messages.push(m); continue; }
      let name = paths.get(audio);
      if (!name) {
        name = owner+'/'+chat.id+'/'+crypto.randomUUID()+'.webm';
        await audioRequest('recordings/'+name,'POST',audio);
        uploaded.set(audio,name);
      }
      messages.push({...m,audio:name});
    }
    await request('/rest/v1/chats','POST',{owner,id:chat.id,messages,review:chat.review || null});
    uploaded.forEach((name,blob) => paths.set(blob,name));
  } catch (error) {
    await drop([...uploaded.values()]);
    throw error;
  }
}
export async function restore(chat:Saved):Promise<Chat> {
  const messages:Message[] = [];
  for (const {audio:name,...m} of chat.messages) {
    if (!name) { messages.push(m); continue; }
    if (!name.startsWith(owner+'/'+chat.id+'/') || !/^[a-f0-9-]+\.webm$/.test(name.split('/')[2]) || name.split('/').length !== 3) throw Error();
    const audio = await (await audioRequest('authenticated/recordings/'+name,'GET')).blob();
    paths.set(audio,name);
    messages.push({...m,audio});
  }
  return {...chat,messages};
}
