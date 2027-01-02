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
function database(t){
  const dir=mkdtempSync(join(tmpdir(),'negev-listing-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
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
