import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {paceListingSearch} from '../src/acquisition/discovery-budget.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';

const at=1_800_000_000_000;
function database(t,close=()=>{}){
  const dir=mkdtempSync(join(tmpdir(),'negev-listing-'));
  t.after(()=>{close();rmSync(dir,{recursive:true,force:true})});
  return join(dir,'ledger.sqlite');
}

// Separate Node processes deliberately share no promises, clocks or maps.
function encounter(dbPath,time,status=200,changed={}){
  const script=`
    import {openCandidateCheckCache} from './src/acquisition/candidate-check-cache.mjs';
    import {paceListingSearch} from './src/acquisition/discovery-budget.mjs';
    import {searchReleaseCandidates} from './src/acquisition/prowlarr-search.mjs';
    const [file,ms,status,changed]=JSON.parse(process.argv[1]);
    const now=()=>ms, cache=openCandidateCheckCache(file,{now});
    let calls=0;
    const search=paceListingSearch(searchReleaseCandidates,now,async()=>{},cache.listingCooldowns);
    const result=await search({baseUrl:'http://private-listing:9696/',apiKey:'synthetic-secret',
      query:'Synthetic private query',indexerIds:[7,3],...changed,fetchImpl:async()=>{
        calls++;
        return status===200 ? Response.json([]) :
          new Response(null,{status,headers:{'Retry-After':'120'}});
      }});
    cache.close();
    console.log(JSON.stringify({calls,...result}));`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,
    JSON.stringify([dbPath,time,status,changed])],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  return JSON.parse(child.stdout);
}
for(const status of [429,503])test('explicit '+status+' protects another listing after process exit',t=>{
  const path=database(t),first=encounter(path,at,status);
  assert.equal(first.calls,1);
  assert.equal(first.retryAtMs,at+120000);
  const other={query:'Other show',indexerIds:[3,7],apiKey:'rotated'};
  for(const delta of [-60000,0,119999]){
    const held=encounter(path,at+delta,200,other);
    assert.equal(held.calls,0);
    assert.equal(held.status,status);
    assert.equal(held.deferred,true);
    assert.equal(held.retryAtMs,first.retryAtMs);
  }
  for(const scope of [{baseUrl:'http://another:9696/'},{indexerIds:[3]},{categories:[5070]}])
    assert.equal(encounter(path,at+1,200,scope).calls,1);
  assert.equal(encounter(path,first.retryAtMs,200,other).state,'candidates');
  assert.equal(encounter(path,first.retryAtMs+1).calls,1);
  assert.doesNotMatch(readFileSync(path).toString('latin1'),/private-listing|synthetic-secret|private query|Other show|rotated/);
});
const scope={baseUrl:'http://private-listing:9696/',indexerIds:[3,7]};
test('an independent writer during the pacing gap must still prevent the wire call',async t=>{
  const path=database(t,()=>cache.close()),cache=openCandidateCheckCache(path);
  let ms=at,calls=0;
  const read=paceListingSearch(async()=>{calls++;return {state:'candidates',items:[]};},
    ()=>ms,async delay=>{
      const fail=encounter(path,ms+1,429);
      assert.equal(fail.retryAtMs,at+120001);
      ms+=delay;
    },cache.listingCooldowns);
  await read({...scope,indexerIds:[1]});
  const denied=await read(scope);
  assert.equal(calls,1);
  assert.equal(denied.retryAtMs,at+120001);
});

test('a second refusal extends the deadline and neither title eviction nor clock reversal shortens it',async t=>{
  const path=database(t);
  encounter(path,at,429);
  const extended=encounter(path,at+120000,503);
  assert.equal(extended.retryAtMs,at+240000);
  const cache=openCandidateCheckCache(path);
  try {cache.invalidateTitle(42)} finally {cache.close()}
  const rewind=encounter(path,at-86400000);
  assert.equal(rewind.calls,0);
  assert.equal(rewind.retryAfterMs,86400000);
  const held=encounter(path,at+239999);
  assert.equal(held.status,503);
  assert.equal(held.calls,0);
  assert.equal(held.retryAfterMs,1);
  assert.equal(encounter(path,at+240000).calls,1);
});

test('a failed deadline read is not permission to issue a listing call',async()=>{
  let calls=0;
  const read=paceListingSearch(async()=>{calls++},()=>at,async()=>{},
    {read(){throw Error('unavailable')}});
  assert.equal((await read(scope)).deferred,true);
  assert.equal(calls,0);
});

test('a rejected write keeps both the original deadline and same-process exclusion',async t=>{
  const path=database(t,()=>{db.close();cache.close()});
  const cache=openCandidateCheckCache(path),db=new DatabaseSync(path);
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON acquisition_listing_cooldowns BEGIN SELECT RAISE(ABORT,'blocked'); END");
  let calls=0;
  const read=paceListingSearch(async()=>{calls++;return {state:'unavailable',status:429,retryAfterMs:120000}},
    ()=>at,async()=>{},cache.listingCooldowns);
  assert.equal((await read(scope)).retryAtMs,at+120000);
  assert.equal((await read(scope)).deferred,true);
  assert.equal(calls,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM acquisition_listing_cooldowns').get().n,0);
});

test('ordinary local outages and unsupported retry headers do not become durable',async t=>{
  const path=database(t,()=>cache.close()),cache=openCandidateCheckCache(path);
  for(const status of [429,500,503]){
    let now=at;
    const read=paceListingSearch(searchReleaseCandidates,()=>now,async ms=>{now+=ms},cache.listingCooldowns);
    const input={...scope,apiKey:'test',query:'Example',fetchImpl:async()=>
      new Response(null,{status,headers:{'Retry-After':status===500?'120':'invalid'}})};
    for(let i=0;i<3;i++)await read(input);
    assert.equal((await read(input)).deferred,true);
    assert.equal(encounter(path,now+1).calls,1);
  }
});

test('queued callers share a single refusal and a success at the deadline is permitted',async t=>{
  const path=database(t,()=>cache.close());
  const cache=openCandidateCheckCache(path);
  let now=at,calls=0;
  const search=paceListingSearch(async()=>{
    calls++;
    return calls===1?{state:'unavailable',status:503,retryAfterMs:120000}:{state:'candidates',items:[]};
  },()=>now,async ms=>{now+=ms},cache.listingCooldowns);
  const [first,second]=await Promise.all([search(scope),search({...scope,indexerIds:[7,3]})]);
  assert.equal(first.retryAtMs,at+120000);
  assert.equal(second.deferred,true);
  assert.equal(calls,1);
  now=first.retryAtMs;
  assert.equal((await search(scope)).state,'candidates');
  assert.equal(calls,2);
});
