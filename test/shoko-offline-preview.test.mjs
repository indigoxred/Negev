import assert from 'node:assert/strict';
import test from 'node:test';
import { previewOfflineRelease } from '../src/identity/shoko-offline-preview.mjs';

const providerId = '9a2da41e-8f9b-4ddb-aec8-7213399d840e';
const filename = 'Example.S01E01.mkv';
const base = { baseUrl: 'http://shoko.internal:8111', apiKey: 'private-key',
  filename };
const provider = { ID: providerId, Name: 'Offline Importer', IsEnabled: true };

test('discovers the enabled Shoko Offline Importer and previews only a basename', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) return Response.json([provider]);
    return Response.json({ ProviderName: 'Offline Importer',
      ID: 'offline://42-1001', OriginalFilename: filename });
  };
  const result = await previewOfflineRelease({ ...base, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.release.ID, 'offline://42-1001');
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1].url).searchParams.get('id'),
    `search://${filename}`);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer private-key');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer private-key');
});

test('holds when the provider is disabled, absent, ambiguous or unavailable', async () => {
  for (const listing of [[], [{ ...provider, IsEnabled: false }],
    [provider, { ...provider, ID: '86d33f64-9dab-402f-a10a-3c1c3d67278d' }]]) {
    let calls = 0;
    assert.deepEqual(await previewOfflineRelease({ ...base,
      fetchImpl: async () => { calls++; return Response.json(listing); } }),
    { status: 0 });
    assert.equal(calls, 1);
  }
  assert.deepEqual(await previewOfflineRelease({ ...base,
    fetchImpl: async () => { throw Error('private-key in upstream error'); } }),
  { status: 0 });
});

test('returns a bounded empty preview without promoting it to a match', async () => {
  let calls = 0;
  const result = await previewOfflineRelease({ ...base,
    fetchImpl: async () => ++calls === 1 ? Response.json([provider])
      : new Response(null, { status: 204 }) });
  assert.deepEqual(result, { status: 204 });
});

test('rejects unsafe filename and URL before sending credentials', async () => {
  for (const changed of [{ filename: '../Example.mkv' },
    { filename: 'dir/Example.mkv' },
    { baseUrl: 'http://user:pass@shoko.internal:8111' }]) {
    await assert.rejects(() => previewOfflineRelease({ ...base, ...changed,
      fetchImpl: () => { throw Error('should not fetch'); } }), TypeError);
  }
});

test('one provider discovery per bounded operation, still checks every filename',async()=>{
  let lists=0,checks=0;
  const run=async (count,providerScope)=>{
    for(let n=0;n<count;n++){
      const result=await previewOfflineRelease({...base,filename:'Story '+n+'.mkv',providerScope,
        fetchImpl:async url=>{
          if(url.pathname.endsWith('/Provider')){lists++;return Response.json([provider]);}
          checks++;return Response.json({ID:'offline://42-1001'});
        }});
      assert.equal(result.status,200);
    }
  };
  await run(24,{});
  assert.deepEqual([lists,checks],[1,24]);
  await run(1,{});
  assert.deepEqual([lists,checks],[2,25]);
});

test('204 keeps provider discovery for this pass, errors and another scope rediscover', async()=>{
  let listings=0;
  const scope={};
  for(const [status,providerScope] of [[204,scope],[204,scope],[503,scope],[204,scope],[204,{}]]){
    const response=await previewOfflineRelease({...base,providerScope,fetchImpl:async url=>{
      if(url.pathname.endsWith('/Provider')){listings++;return Response.json([provider]);}
      return new Response(null,{status});
    }});
    assert.equal(response.status,status);
  }
  assert.equal(listings,3);
});

for(const route of ['list','preview'])test('respect explicit '+route+' cooldown across filenames, not other Shoko origins',async()=>{
 const calls=[];
 let time=1700000000000;
 const run=(name,host=route)=>previewOfflineRelease({...base,filename:name,baseUrl:'http://'+host+'.invalid',
   providerScope:{},now:()=>time,elapsed:()=>time,fetchImpl:async url=>{
     const current=url.pathname.endsWith('/Provider')?'list':'preview';
     calls.push(current);
     if(host===route && current===route && time===1700000000000)
       return new Response(null,{status:429,headers:{'Retry-After':route==='list'?'120':new Date(time+120000).toUTCString()}});
     return current==='list'?Response.json([provider]):new Response(null,{status:204});
   }});
 await run('one.mkv');
 const total=calls.length;
 time+=119999;
 const blocked=await run('two.mkv');
 assert.equal(calls.length,total);
 assert.equal(blocked.status,429);
 assert.equal((await run('three.mkv','other')).status,204);
 time++;
 assert.equal((await run('four.mkv')).status,204);
});

test('a wall-clock correction cannot shorten a server cooldown',async()=>{
 let wall=1720000000000,tick=1,calls=0;
 const run=()=>previewOfflineRelease({...base,baseUrl:'http://clock.invalid',filename,
   now:()=>wall,elapsed:()=>tick,fetchImpl:async()=>{
     calls++;
     return new Response(null,{status:503,headers:{'Retry-After':new Date(wall+120000).toUTCString()}});
   }});
 await run();
 wall-=1000;
 tick++;
 await run();
 wall+=999999;
 tick=120000;
 await run();
 assert.equal(calls,1);
 tick++;
 await run();
 assert.equal(calls,2);
});
