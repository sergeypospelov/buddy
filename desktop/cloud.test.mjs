import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.invalid';
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
const cloud = await import('./app/cloud.ts');

test('private recording round trip, reuse and deletion', async t => {
  const objects = new Map();
  let saved;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    const {pathname} = new URL(url);
    if (pathname === '/auth/v1/verify') return Response.json({access_token:'test',user:{id:'user',email:'user@example.org'}});
    assert.equal(options.headers.Authorization,'Bearer test');
    if (pathname === '/rest/v1/chats') {
      saved = options.method === 'DELETE' ? null : JSON.parse(options.body);
    } else if (options.method === 'DELETE') {
      for (const name of JSON.parse(options.body).prefixes) objects.delete(name);
    } else if (options.method === 'GET') {
      return new Response(objects.get(pathname.split('/recordings/')[1]));
    } else if (pathname.startsWith('/storage/v1/object/recordings/')) {
      objects.set(pathname.split('/recordings/')[1],options.body);
    } else assert.fail(pathname);
    return new Response(null,{status:204});
  });
  await cloud.login('user@example.org','123456');
  const chat = {id:'chat',messages:[{role:'user',text:'Hi',audio:new Blob(['original'])}]};
  await cloud.save(chat);
  assert.match(saved.messages[0].audio,/^user\/chat\//);
  const loaded = await cloud.restore(saved);
  assert.equal(await loaded.messages[0].audio.text(),'original');
  await cloud.save(loaded);
  assert.equal(objects.size,1);
  await assert.rejects(cloud.restore({...saved,id:'other'}));
  await cloud.remove(saved);
  assert.equal(objects.size,0);
  assert.equal(saved,null);
});

test('verify the email link only with the configured Supabase project', async t => {
  let calls = 0;
  t.mock.method(globalThis,'fetch',async (endpoint,options) => {
    calls++;
    assert.equal(endpoint,'https://test.invalid/auth/v1/verify');
    assert.deepEqual(JSON.parse(options.body),{token_hash:'example',type:'email'});
    return Response.json({access_token:'test',user:{id:'user',email:'user@example.org'}});
  });
  const signIn = link => cloud.login('user@example.org',link);
  const link = 'https://test.invalid/auth/v1/verify?token=example&type=magiclink&redirect_to=http://localhost:3000';
  await assert.rejects(signIn(link.replace('test.invalid','other.invalid')));
  await assert.rejects(signIn(link.replace('magiclink','recovery')));
  assert.equal(calls,0);
  await signIn(link);
  await signIn(link.replace('magiclink','signup'));
  assert.equal(calls,2);
  await assert.rejects(cloud.login('other@example.org',link));
});

test('Google uses a single-use verifier and discards an unsolicited callback', async t => {
  const values = new Map();
  let destination;
  globalThis.window = {};
  globalThis.location = {hash:'',pathname:'/',origin:'https://buddy.invalid', assign:href => {destination = new URL(href);}};
  globalThis.history = {replaceState:() => {}};
  globalThis.sessionStorage = {
    getItem:k => values.get(k), setItem:(k,v) => values.set(k,v), removeItem:k => values.delete(k)
  };
  t.after(() => { for (const k of ['window','location','history','sessionStorage']) delete globalThis[k]; });
  let calls = 0;
  t.mock.method(globalThis,'fetch',async (endpoint,options) => {
    calls++;
    assert.equal(endpoint,'https://test.invalid/auth/v1/token?grant_type=pkce');
    const data = JSON.parse(options.body);
    assert.equal(data.auth_code,'code1');
    assert.equal(data.code_verifier.length,43);
    return Response.json({access_token:'test',user:{id:'user',email:'user@example.org'}});
  });
  await cloud.startGoogle();
  assert.equal(destination.searchParams.get('provider'),'google');
  assert.equal(destination.searchParams.get('redirect_to'),'https://buddy.invalid/');
  assert.equal(destination.searchParams.get('code_challenge').length,43);
  location.search = '?code=code1';
  assert.equal(await cloud.googleReturn(),'user@example.org');
  await assert.rejects(cloud.googleReturn());
  assert.equal(calls,1);
});
