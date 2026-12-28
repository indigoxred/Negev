import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {createUserService} from '../src/web/user-service.mjs';
import {createReadBudget} from '../src/web/public/catalogue-read-budget.mjs';
import {createApiClient} from '../src/web/public/api-client.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';

const origin='http://localhost:3000';
const url='/api/catalogue/search?q=local';
const live=url+'&library=1&live=1&page=1';
const visible='/api/catalogue/visible?view=discover&ids=13';
test('three tabs pace sustained automatic reads and reserve interactive capacity per account',async()=>{
  let time=1000;
  const data=new Map(),storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  let queue=Promise.resolve();
  const locks={request:(key,fn)=>{const p=queue.then(fn);queue=p.catch(()=>{});return p;}};
  const clocks={clock:()=>time,storage,locks,sleep:async ms=>{time+=ms}};
  const tabs=Array.from({length:3},()=>createReadBudget(clocks));
  for(let minute=0;minute<6;minute++){
    for(const member of [1,2]){
      const start=time;
      let reads=0;
      for(let turn=0;turn<6;turn++){
        time=start+turn*10000;
        const calls=await Promise.allSettled(tabs.flatMap(tab=>[1,2,3].map(()=>
          tab.reserve(member,'search',true,()=>true))));
        reads+=calls.filter(c=>c.status==='fulfilled').length;
      }
      assert.equal(reads,6);
      for(let i=0;i<12;i++)await tabs[i%3].reserve(member,'search',false,()=>true);
      assert.equal(time,start+50000);
      time=start;
    }
    time+=61000;
  }
  assert.ok(!JSON.stringify([...data]).includes('local'));
});

test('interactive duplicates coalesce, stale navigation drops and throttling survives a tab change',async()=>{
  let time=100000, count=0, status=200;
  const store=new Map(),storage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)};
  const make=()=>createApiClient({sessionResponses:createResponseEpoch(),state:{user:{id:1}},
    budget:createReadBudget({clock:()=>time,storage,sleep:async ms=>{if(time>130000)throw Error("sleep "+time);time+=ms}}),
    fetch:async()=>{count++;return Response.json({},{status,headers:{'Retry-After':status===429?'12':new Date(time+8000).toUTCString()}})}}).api;
  const a=make(),b=make();
  await Promise.all([a(url),a(url),a(url)]);
  assert.equal(count,1);
  await assert.rejects(a(url,{catalogueCurrent:()=>false}));
  assert.equal(count,1);
  for(const [code,delay] of [[429,12000],[503,8000]]){
    status=code;
    const before=time;
    await assert.rejects(a(live,{catalogueBackground:true}));
    const sent=count;
    await assert.rejects(b(live,{catalogueBackground:true}));
    assert.equal(count,sent);
    status=200;
    await b(url);
    assert.equal(time,before+delay);
  }
});

test('installed routes reserve interactive searches and count actual provider transport separately',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'visible-budget-'));
  const dbPath=path.join(root,'state.sqlite');
  try{
    await writeFile(path.join(root,'anime-titles.dat.gz'),gzipSync('13|1|x-jat|Local Library Name\n'));
    const accounts=openAccountLedger(dbPath);
    const password='long-owner-passphrase';
    try{
      const admin=await accounts.bootstrapAdmin({username:'Owner',password});
      const {code}=accounts.createInvite({adminUserId:admin.id,expiresMs:Date.now()+600000});
      await accounts.registerInvite({code,username:'Other',password});
    }finally{accounts.close()}
    let time=Date.now(),throttled=false;
    const outgoing=[];
    const service=await createUserService({dbPath,dataDir:root,anidbTitleDump:true,shokoBaseUrl:'http://shoko:8111/',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,now:()=>time,fileProofLifetimeMs:1800000,
      plex:{plexBaseUrl:'http://plex:32400/',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/source-pure',localRoot:root}},
      fetchImpl:async input=>{
        const u=new URL(input);
        outgoing.push(u.host+u.pathname);
        if(throttled)return new Response(null,{status:429,headers:{'Retry-After':'30'}});
        if(u.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'synthetic-a'}});
        return new Response(null,{status:404});
      }});
    try{
      const login=async username=>{
        const result=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username,password}});
        assert.equal(result.statusCode,200);
        return result.headers['set-cookie'].split(';')[0];
      };
      const owner=await login('Owner'),tab=await login('Owner'),other=await login('Other');
      let calls=0;
      const get=(cookie,url,auto=false)=>{calls++;return service.app.inject({url,headers:{cookie,...auto?{'x-negev-refresh':'1'}:{}}})};
      await service.ensurePublicAvailabilityScope();
      const warm=await get(owner,url);
      assert.equal(warm.statusCode,200,warm.body);
      outgoing.length=0;
      calls=0;
      const batch=await Promise.all(Array.from({length:18},(_,i)=>get(i%2?owner:tab,live,true)));
      assert.equal(batch.filter(r=>r.statusCode===200).length,6,batch.map(r=>r.statusCode).join(','));
      assert.equal(batch.filter(r=>r.statusCode===429&&r.headers['retry-after']).length,12);
      for(let i=0;i<6;i++)assert.equal((await get(owner,visible,true)).statusCode,200);
      assert.equal((await get(other,live,true)).statusCode,200);
      for(let i=0;i<13;i++)assert.equal((await get(owner,url)).statusCode,200);
      assert.equal((await get(owner,url)).statusCode,429);
      assert.deepEqual(outgoing,[]);
      console.log('Warm index stress',JSON.stringify({calls,providerCalls:outgoing.length}));
      time+=310000;throttled=true;
      const failed=await Promise.all([get(other,live,true),get(other,live,true)]);
      assert.deepEqual(failed.map(r=>r.statusCode),[503,503]);
      assert.deepEqual(outgoing,['plex:32400/identity']);
      console.log('Cold throttled scope',JSON.stringify({calls:2,providerCalls:outgoing.length}));
    }finally{await service.close()}
  }finally{await rm(root,{recursive:true,force:true})}
});

test('a slow automatic Library read yields immediately to interactive pagination',async()=>{
  let started,release,signal;
  const ready=new Promise(resolve=>started=resolve);
  const client=createApiClient({state:{user:{id:1}},sessionResponses:createResponseEpoch(),
    budget:createReadBudget(),fetch:async(url,options)=>{
      if(!url.includes('live'))return Response.json({items:[21]});
      signal=options.signal;
      started();
      await new Promise(resolve=>release=resolve);
      return Response.json({items:[1]});
    }});
  const background=client.api('/api/library?live=1',{catalogueBackground:true}).catch(e=>e);
  await ready;
  const more=client.api('/api/library?after=20');
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(signal.aborted);
    assert.deepEqual(await more,{items:[21]});
    assert.match((await background).message,/superseded/);
  } finally {release();await Promise.allSettled([background,more]);}
});

test('unavailable episode page without Retry-After delays only automatic title reads',async()=>{
  let time=1000,calls=0;
  const client=createApiClient({state:{user:{id:1}},sessionResponses:createResponseEpoch(),
    budget:createReadBudget({clock:()=>time,sleep:async ms=>{time+=ms}}),
    fetch:async()=>Response.json({},{status:++calls===1?503:200})});
  const page='/api/catalogue/50?page=2';
  await assert.rejects(client.api(page));
  await assert.rejects(client.api(page,{catalogueBackground:true}));
  await client.api(page);
  assert.equal(time,1000);
  assert.equal(calls,2);
});

test('readable but unwritable storage preserves reservations and cooldown across recovery',async()=>{
 let now=1000,blocked=false;
 const map=new Map(),storage={getItem:key=>map.get(key),setItem(key,v){if(blocked)throw Error('quota');map.set(key,v)}};
 const budget=createReadBudget({clock:()=>now,storage,sleep:async ms=>{now+=ms}});
 const reserve=(id,auto=false)=>budget.reserve(id,'search',auto,()=>true);
 await reserve(1);blocked=true;
 for(let i=0;i<6;i++)await reserve(1,true);
 await assert.rejects(reserve(1,true),/deferred/);
 await budget.defer(1,'search','12',60000);
 blocked=false;
 await reserve(2);assert.equal(now,1000);
 await reserve(1);assert.equal(now,13000);
 assert.equal(JSON.parse(map.get('negev.read.v1.1.search')).starts.length,8);
});
