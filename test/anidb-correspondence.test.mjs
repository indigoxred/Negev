import assert from 'node:assert/strict';
import test from 'node:test';
import { createAniDbCorrespondence } from '../src/identity/anidb-correspondence.mjs';

const file = { name: '[Group] Example - 01 [AABBCCDD].mkv', size: 1000,
  episodeIds: [1001] };
const row = { anidb_file_id: 99, anidb_id: 42, anidb_episode_id: 1001,
  size: 1000, crc32: 'aabbccdd', ed2k: 'e'.repeat(32) };
const input = { anidbId: 42, torrentHash: 'a'.repeat(40), files: [file] };

test('advertised CRC and exact metainfo size establish likely correspondence only', async () => {
  let calls = 0;
  const inspect = createAniDbCorrespondence({ fetchImpl: async (url) => {
    calls++;
    assert.equal(url.origin, 'https://animap.id');
    assert.equal(url.searchParams.get('crc32'), 'AABBCCDD');
    assert.equal(url.searchParams.get('size'), '1000');
    return Response.json([row]);
  } });
  const result = await inspect(input);
  assert.equal(result.files[0].state, 'likely');
  assert.equal(result.files[0].basis, 'advertised_crc32_and_size');
  assert.equal(result.files[0].anidbFileId, 99);
  assert.equal(result.state, 'likely');
  assert.equal(calls, 1);
  assert.deepEqual(await inspect(input), result);
  assert.equal(calls, 1);
  // Cache raw evidence, never a verdict scoped to somebody else's title.
  assert.equal((await inspect({ ...input, anidbId: 43 })).state, 'unknown');
  assert.equal(calls, 1);
});

test('every selected pack file has its own evidence and partial evidence cannot label the pack', async () => {
  const inspect = createAniDbCorrespondence({ fetchImpl: async () => Response.json([row]) });
  const result = await inspect({ ...input, files: [file,
    { name: 'Example - 02.mkv', size: 2000, episodeIds: [1002] }] });
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.files.map((item) => item.state), ['likely', 'unknown']);
});

test('filename prediction is distinct from AniDB correspondence', async () => {
  const inspect = createAniDbCorrespondence({ fetchImpl: async () => {
    throw Error('no request without CRC');
  } });
  const result = await inspect({ ...input,
    files: [{ ...file, name: 'Example - 01.mkv' }], filenamePrediction: true });
  assert.equal(result.state, 'filename_prediction');
  assert.equal(result.files[0].state, 'filename_prediction');
});

for (const [name, rows] of Object.entries({ wrong_size: [{ ...row, size: 999 }],
  wrong_episode: [{ ...row, anidb_episode_id: 9999 }],
  wrong_anime: [{ ...row, anidb_id: 43 }], wrong_hash: [{ ...row, crc32: '11111111' }],
  ambiguous_file: [row, { ...row, anidb_file_id: 100 }], empty: [],
  invalid: [{ ...row, anidb_file_id: -1 }] })) {
  test(`${name} remains unknown, never blocks acquisition`, async () => {
    const inspect = createAniDbCorrespondence({ fetchImpl: async () => Response.json(rows) });
    assert.equal((await inspect(input)).state, 'unknown');
  });
}

test('prior exact history requires a computed hash confirmed for the same AniDB target', async () => {
  const inspect = createAniDbCorrespondence({
    readPreviouslyVerified: async () => ({ ed2k: 'e'.repeat(32), size: 1000 }),
    fetchImpl: async (url) => {
      assert.equal(url.searchParams.get('ed2k'), 'e'.repeat(32));
      return Response.json([row]);
    },
  });
  const result = await inspect(input);
  assert.equal(result.state, 'previously_verified');
  assert.equal(result.files[0].basis, 'previously_downloaded_ed2k_and_size');
});

test('provider failure, missing registration and prediction are not negative identity findings', async () => {
  for (const status of [404, 429, 500]) {
    let calls = 0;
    const inspect = createAniDbCorrespondence({ fetchImpl: async () => {
      calls++; return new Response(null, { status });
    } });
    assert.equal((await inspect(input)).state, 'unknown');
    assert.equal((await inspect(input)).state, 'unknown');
    assert.equal(calls, 1);
  }
});

test('lookups and their body reads have a total deadline even if a provider never settles', async () => {
  const inspect = createAniDbCorrespondence({ maxElapsedMs: 40, timeoutMs: 20,
    fetchImpl: async () => new Promise(() => {}) });
  const start = performance.now();
  assert.equal((await inspect(input)).state, 'unknown');
  assert.ok(performance.now() - start < 500);
});

test('a stalled response body cannot exceed the lookup deadline', async () => {
  const inspect = createAniDbCorrespondence({ maxElapsedMs: 40, timeoutMs: 20,
    fetchImpl: async () => new Response(new ReadableStream({ start() {} })) });
  const start = performance.now();
  assert.equal((await inspect(input)).state, 'unknown');
  assert.ok(performance.now() - start < 500);
});

test('concurrent identical lookups share one request and excessive concurrency stays unknown', async () => {
  let calls = 0, release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const inspect = createAniDbCorrespondence({ fetchImpl: async () => {
    calls++; await blocked; return Response.json([row]);
  } });
  const first = inspect(input), second = inspect(input);
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  assert.deepEqual(await first, await second);
  assert.equal(calls, 1);
});

test('network budget leaves individual remaining files unknown, cache hits need no budget', async () => {
  let calls = 0;
  const inspect = createAniDbCorrespondence({ maxLookups: 1,
    fetchImpl: async () => { calls++; return Response.json([row]); } });
  const second = { ...file, name: 'Example - 02 [11223344].mkv', episodeIds: [1002] };
  const result = await inspect({ ...input, files: [file, second] });
  assert.equal(result.files[0].state, 'likely');
  assert.equal(result.files[1].state, 'unknown');
  assert.equal(calls, 1);
  await inspect(input);
  assert.equal(calls, 1);
});

test('bounded cache expires negatives and evicts old entries', async () => {
  let nowMs = 0, calls = 0;
  const inspect = createAniDbCorrespondence({ now: () => nowMs, maxCacheEntries: 1,
    fetchImpl: async () => { calls++; return new Response(null, { status: 404 }); } });
  await inspect(input); await inspect(input);
  assert.equal(calls, 1);
  nowMs += 5 * 60_000 + 1;
  await inspect(input);
  assert.equal(calls, 2);
  await inspect({ ...input, files: [{ ...file, name: 'Other [11223344].mkv' }] });
  await inspect(input);
  assert.equal(calls, 4);
});

test('registered identity retries a temporary catalogue outage without caching it as a miss', async () => {
  let calls = 0;
  const inspect = createAniDbCorrespondence({
    fetchImpl: async () => ++calls === 1 ? new Response(null, { status: 503 }) : Response.json([row]),
  });
  const request = { anidbId: 42, file, verify: async () => ({
    state: 'accepted', fileId: 99, isCorrupted: false, coverage: [{ start: 0, end: 100 }],
  }) };
  assert.deepEqual(await inspect.readRegisteredIdentity(request),
    { state: 'held', reason: 'provider_unavailable' });
  assert.equal(await inspect.readRegisteredIdentity(request), row.ed2k.toUpperCase());
  assert.equal(calls, 2);
});

test('a fresh identity fence cannot reuse either registry rows or a Shoko positive',async()=>{
  let reads=0, verified=0, rows=[row], accepted=true;
  const inspect=createAniDbCorrespondence({fetchImpl:async()=>{reads++;return Response.json(rows);}});
  const read=fresh=>inspect.readRegisteredIdentity({anidbId:42,file,fresh,verify:async()=>{
    verified++;
    return accepted?{state:'accepted',fileId:99,isCorrupted:false,coverage:[{start:0,end:100}]}:null;
  }});
  assert.equal(await read(false),row.ed2k.toUpperCase());
  accepted=false;
  assert.equal(await read(false),row.ed2k.toUpperCase());
  assert.equal(await read(true),null);
  assert.deepEqual([reads,verified],[2,2]);
  accepted=true;
  assert.equal(await read(true),row.ed2k.toUpperCase());
  rows=[];
  assert.equal(await read(true),null);
  rows=[{...row,ed2k:'a'.repeat(32)}];
  assert.equal(await read(true),'A'.repeat(32));
  assert.deepEqual([reads,verified],[5,4]);
});

test('fresh registry checks hold while the same key is in flight',async()=>{
  let complete;
  const inspect=createAniDbCorrespondence({fetchImpl:()=>new Promise(resolve=>{complete=resolve;})});
  const input={anidbId:42,file,verify:async()=>({state:'accepted',fileId:99,isCorrupted:false,coverage:[{start:0,end:100}]})};
  const first=inspect.readRegisteredIdentity(input);
  try{
    assert.deepEqual(await inspect.readRegisteredIdentity({...input,fresh:true}),{state:'held',reason:'provider_unavailable'});
  }finally{complete(Response.json([row]));}
  assert.equal(await first,row.ed2k.toUpperCase());
});

test('a missing registry record remains a cached definitive miss', async () => {
  let calls = 0;
  const inspect = createAniDbCorrespondence({ fetchImpl: async () => {
    calls++;
    return new Response(null, { status: 404 });
  } });
  const input = { anidbId: 42, file, verify: () => assert.fail('nothing to verify') };
  assert.equal(await inspect.readRegisteredIdentity(input), null);
  assert.equal(await inspect.readRegisteredIdentity(input), null);
  assert.equal(calls, 1);
});

test('a previously verified digest that now identifies another episode is a contradiction', async () => {
  const inspect = createAniDbCorrespondence({
    fetchImpl: async () => Response.json([{ ...row, anidb_episode_id: 9999 }]),
    readPreviouslyVerified: async () => ({ size: file.size, ed2k: row.ed2k }),
  });
  assert.equal((await inspect(input)).state, 'contradicted');
});

test('actual digest identity keeps unknown, ambiguous, unavailable and wrong results distinct', async () => {
  const expected = { animeId: 42, episodeIds: [1001], ed2k: row.ed2k.toUpperCase(), size: 1000 };
  for (const [rows, state] of [
    [[row], 'matching'],
    [[{ ...row, anidb_episode_id: 2001 }], 'rejected'],
    [[{ ...row, anidb_id: 43 }], 'rejected'],
    [[row, { ...row, anidb_file_id: 100 }], 'ambiguous'],
    [[], 'unknown'],
    [null, 'unavailable'],
  ]) {
    const inspect = createAniDbCorrespondence({
      fetchImpl: async () => rows === null ? new Response(null, { status: 503 }) : Response.json(rows),
    });
    assert.equal((await inspect.readActualIdentity(expected)).state, state);
  }
});

for(const length of [8,12,24])test('pack evidence accrues in bounded passes '+length,async()=>{
  let calls=0;
  const inspect=createAniDbCorrespondence({fetchImpl:async url=>{
    calls++;
    const crc32=url.searchParams.get('crc32');
    return Response.json([{...row,crc32,anidb_file_id:Number(crc32)+1,anidb_episode_id:Number(crc32)}]);
  }});
  const files=Array.from({length},(_,i)=>({...file,name:'Story ['+String(1001+i).padStart(8,'0')+'].mkv',episodeIds:[1001+i]}));
  for(let i=8;i<length+8;i+=8){
    const result=await inspect({...input,files});
    assert.equal(calls,Math.min(i,length));
    assert.equal(result.files.filter(f=>f.state==='likely').length,calls);
    assert.equal(result.state,calls===length?'likely':'partial');
    if(calls<length)assert.equal(result.files[calls].reason,'lookup_budget_exhausted');
  }
});

import {fullRegistration,packGrade,packDecision,chooseReleaseProposal} from '../src/acquisition/release-selection.mjs';

for(const n of [2,8,9,26])for(const collision of [true,false])
test('distinct file identities across cold and warm pages '+n+' collision='+collision,async()=>{
 const files=Array.from({length:n},(_,i)=>({name:'Example - '+(i+1)+' ['+(10000000+i)+'].mkv',size:82000000+i,episodeIds:[1001+i]}));
 let calls=0;
 const inspect=createAniDbCorrespondence({fetchImpl:async url=>{
   calls++;
   const i=Number(url.searchParams.get('size'))-82000000;
   return Response.json([{...row,anidb_file_id:collision?1000:1000+i,anidb_episode_id:1001+i,size:files[i].size,crc32:String(10000000+i)}]);
 }});
 for(let turn=0;turn<=Math.ceil(n/8);turn++){
   const correspondence=await inspect({...input,files});
   const preview={state:'preflight',episodeIds:files.flatMap(f=>f.episodeIds),completeSeason:true,files,torrentHash:input.torrentHash,correspondence};
   const a={candidate:{guid:'one',title:'[One] Example Complete [1080p]',seeders:5,size:1000,indexerId:1},preview};
   const b={candidate:{...a.candidate,guid:'two',title:'[Two] Example Complete [1080p]',seeders:70},
     preview:{...preview,torrentHash:'b'.repeat(40),correspondence:undefined}};
   assert.equal(fullRegistration(preview),!collision&&calls===n);
   assert.equal(packGrade(preview),collision?2:calls===n?6:5);
   assert.equal(packDecision(a,b)[0]>0,collision);
   assert.equal(chooseReleaseProposal([a,b]).selection.candidate.guid,collision?'two':'one');
   if(n===26&&!collision&&calls===n){
     const higher={...b,candidate:{...b.candidate,title:'[Two] Example Complete [1440p]',seeders:9}};
     assert.equal(packDecision(a,higher)[1],'resolution');
     // The ordinary comparator supplies the reference. Full registration
     // is allowed to beat it only inside the approved HD comparison.
     for(const ordering of [[a,higher],[higher,a]]){
       assert.equal(chooseReleaseProposal(ordering).selection.candidate.guid,'one');
       assert.equal(chooseReleaseProposal(ordering,{allowPreference:false}).selection.candidate.guid,'two');
     }
     const moreSupply={...higher,candidate:{...higher.candidate,seeders:10}};
     assert.equal(chooseReleaseProposal([a,moreSupply]).selection.candidate.guid,'two');
   }
 }
 assert.equal(calls,n);
});
test('one file can still cover two different episodes under one registration',async()=>{
 const inspect=createAniDbCorrespondence({fetchImpl:async()=>Response.json([row,{...row,anidb_episode_id:1002}])});
 const files=[{...file,episodeIds:[1001,1002]}];
 assert.equal(fullRegistration({files,correspondence:await inspect({...input,files})}),true);
});

for (const phase of ['before','during','current','last','expiry','empty','joined']) {
  test('registry observation time bounds '+phase,async()=>{
    let clock=100_000, calls=0, resume;
    const read=createAniDbCorrespondence({now:()=>clock,fetchImpl:async()=>{
      calls++;
      if (calls===1 && phase==='joined') await new Promise(resolve=>{resume=resolve;});
      if (calls===1 && phase==='during') clock--;
      return Response.json(calls===1 && phase!=='empty'?[row]:[]);
    }});
    const first=read(input);
    if (phase==='joined'){
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(typeof resume,'function');
      const second=read(input);
      await new Promise(resolve=>setImmediate(resolve));
      clock--;
      resume();
      assert.equal((await second).state,'unknown');
    }
    const result=await first;
    assert.equal(result.state,['joined','during','empty'].includes(phase)?'unknown':'likely');
    clock+=({before:-1,empty:-1,last:21_599_999,expiry:21_600_000})[phase]??0;
    const reused=['current','last'].includes(phase);
    assert.equal((await read(input)).state,reused?'likely':'unknown');
    assert.equal(calls,reused?1:2);
  });
}

test('registered approval cannot be reused before verification or stamped across a rewind', async()=>{
  let clock=100_000,checks=0,reads=0;
  const read=createAniDbCorrespondence({now:()=>clock,fetchImpl:async()=>{
    reads++;
    return Response.json([row]);
  }});
  const verify=async()=>{
    if(++checks===2)clock--;
    return {state:'accepted',fileId:99,isCorrupted:false,coverage:[{start:0,end:100}]};
  };
  const query=()=>read.readRegisteredIdentity({anidbId:42,file,verify});
  assert.equal(await query(),row.ed2k.toUpperCase());
  clock--;
  assert.equal((await query()).state,'held');
  assert.equal(await query(),row.ed2k.toUpperCase());
  assert.equal(await query(),row.ed2k.toUpperCase());
  assert.deepEqual([checks,reads],[3,3]);
});

test('rewind invalidates evidence but does not replenish provider admission',async()=>{
  let clock=100_000,reads=0;
  const inspect=createAniDbCorrespondence({now:()=>clock,fetchImpl:async()=>{
    reads++;
    return Response.json([row]);
  }});
  for(let i=0;i<60;i++){
    assert.equal((await inspect(input)).state,'likely');
    clock--;
  }
  assert.equal((await inspect(input)).state,'unknown');
  assert.equal(reads,60);
  clock=160_000;
  assert.equal((await inspect(input)).state,'likely');
  assert.equal(reads,61);
});

for (const interruption of ['outage', 'denied', 'later member', 'in flight']) {
  test('exact contradiction survives ' + interruption + ' without a repeat lookup', async () => {
    let at = 100, mode = 'good', calls = 0, finish, entered;
    const ready = new Promise(resolve => { entered = resolve; });
    const first = { ...file, name: 'Example 01.mkv' };
    const target = { ...input, files: [first], freshPrior: true };
    const inspect = createAniDbCorrespondence({ now: () => at, maxLookups: 1,
      readPreviouslyVerified: async ({ file: member }) => {
        if (member === first) return row;
        mode = 'bad';
        assert.equal((await inspect(target)).state, 'contradicted');
        return null;
      },
      fetchImpl: async () => {
        calls++;
        if (mode === 'wait') await new Promise(resolve => { finish = resolve; entered(); });
        if (mode === 'fail' || mode === 'wait') return new Response(null, { status: 503 });
        return Response.json([{ ...row, anidb_id: mode === 'bad' ? 43 : 42 }]);
      } });
    assert.equal((await inspect(target)).state, 'previously_verified');
    if (interruption === 'later member') {
      const last = { ...first, name: 'Example 02.mkv', episodeIds: [1002] };
      assert.equal((await inspect({ ...input, files: [first, last] })).state, 'contradicted');
    } else {
      mode = 'bad';
      assert.equal((await inspect(target)).state, 'contradicted');
      if (interruption === 'denied') {
        for (let i = 2; i < 60; i++) await inspect(target);
        assert.equal((await inspect(target)).state, 'contradicted');
        assert.equal(calls, 60);
      } else {
        mode = interruption === 'outage' ? 'fail' : 'wait';
        const pending = inspect(target);
        if (mode === 'wait') {
          await ready;
          const concurrent = inspect(target);
          finish();
          assert.equal((await concurrent).state, 'contradicted');
        }
        assert.equal((await pending).state, 'contradicted');
      }
    }
    at += 60001;
    mode = 'good';
    assert.equal((await inspect(target)).state, 'previously_verified');
  });
}

test('identity veto retains its original lifetime and cannot supply positive evidence', async () => {
  let at = 100, available = true;
  const inspect = createAniDbCorrespondence({ now: () => at, readPreviouslyVerified: async () => row,
    fetchImpl: async () => available ? Response.json([row]) : new Response(null, { status: 503 }) });
  const target = { ...input, files: [{ ...file, name: 'Example 01.mkv' }], freshPrior: true };
  assert.equal((await inspect(target)).state, 'previously_verified');
  available = false;
  assert.equal((await inspect(target)).state, 'unknown');
  const other = { ...target, anidbId: 43 };
  at += 6 * 3600000 - 1;
  assert.equal((await inspect(other)).state, 'contradicted');
  at++;
  assert.equal((await inspect(other)).state, 'unknown');
});

test('duplicate episode rows cannot clear an earlier exact conflict', async () => {
  const other = {...row, anidb_episode_id:1002};
  const target = {...input, freshPrior:true, files:[{...file, name:'Example 01.mkv'}]};
  let rows = [other];
  const read = createAniDbCorrespondence({readPreviouslyVerified:async()=>row,fetchImpl:async()=>Response.json(rows)});
  assert.equal((await read(target)).state,'contradicted');
  rows = [other,{...other,ed2k:other.ed2k.toUpperCase()}];
  assert.equal((await read(target)).state,'contradicted');
  rows = [row,other];
  assert.equal((await read(target)).state,'unknown');
  assert.equal((await read({...target,files:[{...file,episodeIds:[1001,1002]}]})).state,'previously_verified');
});

test('a first Start pin follows the current registry row without extra reads', async () => {
  let rows=[row], reads=0, current;
  const inspect=createAniDbCorrespondence({fetchImpl:async()=>{reads++;return Response.json(rows);}});
  const result=await inspect({...input,files:[{...file,registeredEd2k:row.ed2k}],
    checkRegistration:true,retainPin:check=>{current=check;}});
  assert.equal(result.registrationCheck,'same');
  assert.equal(current(),'same');
  for(const [change,expected] of [[{ed2k:'B'.repeat(32)},'changed'],[{anidb_file_id:100},'unknown'],
    [{anidb_episode_id:1002},'unknown'],[{ed2k:row.ed2k.toUpperCase()},'same']]){
    rows=[{...row,...change}];
    await inspect.readRegisteredIdentity({anidbId:42,file,fresh:true,verify:async()=>({state:'held'})});
    assert.equal(current(),expected);
  }
  assert.equal(reads,5);
});

for (const change of ['same', 'different', 'restore', 'outage', 'expired', 'other size', 'other episode', 'other series', 'ambiguous']) {
  test('pack registration at first Start follows a later CRC nomination: ' + change, async () => {
    let at = 10, reads = 0, current, rows = [row];
    const read = createAniDbCorrespondence({now: () => at, fetchImpl: async () => {
      reads++;
      return rows ? Response.json(rows) : new Response(null, {status:503});
    }});
    const selected = {...file, registeredEd2k:row.ed2k.toUpperCase()};
    const pack = {...input, checkRegistration:true, retainVeto:check => { current = check; },
      files:[{...selected,name:'Other [11223344].mkv',episodeIds:[1002]},selected]};
    await read(pack);
    assert.equal(current(),false);
    const refresh = () => read.readRegisteredIdentity({file, anidbId:42, fresh:true,
      verify:async () => ({state:'held'})});
    const alternative = {...row,ed2k:'B'.repeat(32)};
    if (change === 'other size') alternative.size++;
    if (change === 'other episode') alternative.anidb_episode_id++;
    if (change === 'other series') alternative.anidb_id++;
    rows = change === 'same' ? [row] : change === 'ambiguous' ? [row,alternative] : [alternative];
    await refresh();
    if (change === 'restore' || change === 'outage') {
      assert.equal(current(),true);
      rows = change === 'restore' ? [row] : null;
      await refresh();
    }
    if (change === 'expired') at += 6 * 3600000;
    const count = reads;
    assert.equal(current(),change === 'different' || change === 'outage');
    assert.equal(reads,count);
    if (change === 'different' || change === 'outage')
      assert.equal((await read(pack)).state,'contradicted');
  });
}

for (const mode of ['outage before expiry','outage at expiry','empty after expiry','restored','duplicate','different CRC']) {
  test('a failed pack refresh cannot renew or suppress a digest veto: ' + mode, async () => {
    const ttl = 6 * 3600_000;
    let at = 1000, calls = 0, veto, rows = [row];
    const read = createAniDbCorrespondence({ now:()=>at, fetchImpl:async () => {
      calls++;
      return rows === null ? new Response(null,{status:503}) : Response.json(rows);
    }});
    const selected = {...file,registeredEd2k:row.ed2k.toUpperCase()};
    const pack = {...input,checkRegistration:true,retainVeto:f=>{veto=f},
      files:[selected,{...selected,name:'Example - 02.mkv',episodeIds:[1002]}]};
    const refresh = () => read.readRegisteredIdentity({file,anidbId:42,fresh:true,verify:async()=>({state:'held'})});
    await read(pack);
    rows = [{...row,ed2k:'A'.repeat(32),...(mode==='different CRC'?{crc32:'00000000'}:{})}];
    await refresh();
    assert.equal(veto(),mode!=='different CRC');
    at += ttl + (mode==='outage at expiry'?0:mode==='empty after expiry'?1:-1);
    rows = mode==='restored'?[row]:mode==='duplicate'?[row,row]:mode==='empty after expiry'?[]:null;
    await refresh();
    const expected = mode==='outage before expiry'||mode==='duplicate';
    const before = calls;
    assert.equal(veto(),expected);
    assert.equal(calls,before);
    at += 2;
    assert.equal(veto(),false);
    assert.equal(calls,before);
    assert.notEqual((await read(pack)).state,'contradicted');
  });
}

for (const mode of ['changed','corrected','revoked','other series','unselected','unpinned']) {
  test('selected extras share registration vetoes only: ' + mode, async () => {
    let conflict, revoked, checks = 0;
    const extra = { ...file, anidbId:42, registeredEd2k:row.ed2k.toUpperCase() };
    const saved = mode === 'other series' ? {...extra, anidbId:43} :
      mode === 'unpinned' ? {...extra, registeredEd2k:undefined} : extra;
    const planned = { ...input, anidbId:41, files:[{...file,name:'Other.mkv'}],
      checkRegistration:true, selectedBonuses:mode === 'unselected' ? [] : [saved],
      retainVeto:check => {conflict = check;}, retainRevocation:check => {revoked = check;} };
    let changed = true;
    const reader = createAniDbCorrespondence({fetchImpl:async () => {
      checks++;
      return Response.json([{...row, ed2k:changed && mode !== 'revoked' ? 'B'.repeat(32) : row.ed2k}]);
    }});
    const observe = () => reader.readRegisteredIdentity({anidbId:42, file, fresh:true, verify:async () =>
      mode === 'revoked' ? {state:'rejected',reason:'wrong_identity'} : {state:'held'}});
    const result = await reader(planned);
    assert.equal(result.files.length,1);
    assert.equal(checks,0);
    await observe();
    if (mode === 'corrected') {
      assert.equal(conflict(),true);
      changed = false;
      await observe();
    }
    assert.equal(Boolean(conflict?.()),mode === 'changed');
    assert.equal(Boolean(revoked?.()),mode === 'revoked');
    assert.equal((await reader(planned)).state === 'contradicted',mode === 'changed');
    assert.equal(checks,mode === 'corrected' ? 2 : 1);
  });
}

for (const mode of ['matching owner','opposing owner','excluded','other bytes','other size','later correction']) {
  test('a prior digest observation is scoped to a selected extra: '+mode,async()=>{
    let veto, calls=0, owner=mode==='matching owner'?42:41;
    const reader=createAniDbCorrespondence({
      readPreviouslyVerified:async ({torrentHash})=>torrentHash.startsWith('b')?{size:file.size,ed2k:row.ed2k}:null,
      fetchImpl:async()=>{calls++;return Response.json([{...row,anidb_id:owner}])}
    });
    const extra={...file,anidbId:42,size:mode==='other size'?1001:file.size,
      registeredEd2k:mode==='other bytes'?'F'.repeat(32):row.ed2k.toUpperCase()};
    const start={...input,anidbId:41,files:[{...file,name:'Main.mkv'}],checkRegistration:true,
      selectedBonuses:mode==='excluded'?[]:[extra],retainVeto:f=>{veto=f}};
    assert.equal((await reader(start)).files.length,1);
    const observe=()=>reader({...input,torrentHash:'b'.repeat(40),anidbId:owner,freshPrior:true});
    await observe();
    if(mode==='later correction'){
      assert.equal(veto(),true);
      owner=42;
      await observe();
    }
    const expected=mode==='opposing owner';
    assert.equal(Boolean(veto?.()),expected);
    assert.equal((await reader(start)).state==='contradicted',expected);
    assert.equal(calls,mode==='later correction'?2:1);
  });
}

for (const length of [8,9,16,17,24,26,30]) for (const changed of [false,true]) {
  test('pinned first Start checks a clean pack to its last member '+length+' changed='+changed, async()=>{
    let now = 1, reads = 0;
    const files = Array.from({length}, (_, i) => ({...file, registeredEd2k:row.ed2k,
      name:'Example ['+String(1001+i).padStart(8,'0')+'].mkv', episodeIds:[1001+i]}));
    const inspect = createAniDbCorrespondence({now:()=>now, fetchImpl:async url=>{
      reads++;
      const crc32=url.searchParams.get('crc32');
      return Response.json([{...row,crc32,anidb_file_id:Number(crc32)+1,anidb_episode_id:Number(crc32),
        ed2k:changed && Number(crc32)===1000+length ? 'b'.repeat(32) : row.ed2k}]);
    }});
    for (let offset=0;offset<length;offset+=8) {
      const result=await inspect({...input,files,checkRegistration:true});
      assert.equal(reads,Math.min(offset+8,length));
      if (offset+8<length) {
        assert.equal(result.state,'unavailable');
      } else assert.equal(result.state,changed?'contradicted':'likely');
      now+=60_000;
    }
  });
}

for (const pressure of [52,56,60]) test('shared minute leaves '+(60-pressure)+' reads for pinned first Start',async()=>{
  let now=1, calls=0;
  const member = n => ({...file, registeredEd2k:row.ed2k, episodeIds:[n],
    name:'Example ['+String(n).padStart(8,'0')+'].mkv'});
  const files=Array.from({length:9},(_,i)=>member(i+1001));
  const inspect=createAniDbCorrespondence({now:()=>now,fetchImpl:async url=>{
    calls++;
    const crc32=url.searchParams.get('crc32'), n=Number(crc32);
    return Response.json([{...row,crc32,anidb_file_id:n+1,anidb_episode_id:n,
      ed2k:n===1009?'b'.repeat(32):row.ed2k}]);
  }});
  for(let i=0;i<pressure;i++) await inspect({...input,files:[member(i+2001)]});
  const run=()=>inspect({...input,files,checkRegistration:true});
  assert.equal((await run()).state,'unavailable');
  assert.equal(calls,60);
  now+=60_000;
  if(pressure===60) {
    assert.equal((await run()).state,'unavailable');
    now+=60_000;
  }
  assert.equal((await run()).state,'contradicted');
  assert.equal(calls,pressure+files.length);
});

for (const count of [1,2,7,8]) test('saturated minute preserves unexamined pins on '+count+' files', async()=>{
  let now=1, calls=0;
  const inspect=createAniDbCorrespondence({now:()=>now,fetchImpl:async url=>{
    calls++;
    const crc32=url.searchParams.get('crc32'), n=Number(crc32);
    return Response.json([{...row,crc32,anidb_file_id:n+1,anidb_episode_id:n}]);
  }});
  const member=n=>({...file,name:'Example ['+String(n).padStart(8,'0')+'].mkv',
    episodeIds:[n], registeredEd2k:'f'.repeat(32)});
  for(let i=0;i<60;i++) await inspect({...input,files:[member(2001+i)]});
  const files=Array.from({length:count},(_,i)=>member(1001+i));
  assert.equal((await inspect({...input,files})).state,'unknown');
  assert.equal((await inspect({...input,files,checkRegistration:true})).state,'unavailable');
  assert.equal(calls,60);
  now+=60_000;
  assert.equal((await inspect({...input,files,checkRegistration:true})).state,'contradicted');
  assert.ok(calls<=60+count);
});
