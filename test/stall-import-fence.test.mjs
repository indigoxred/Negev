import assert from 'node:assert/strict';
import test from 'node:test';
import {realpath,mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {observeImportPair} from '../src/availability/combined-import-activity.mjs';
import {observeStallImport} from '../src/availability/stall-import.mjs';
import {partitionOwnedPendingImports} from '../src/availability/partition-owned-pending-imports.mjs';

const target={anidbId:1,episodeIds:[3,4]};
const quiet={state:'quiet_observed',fingerprint:'f'.repeat(64)};
const success={state:'target_rechecked'};
const limiter={run:fn=>fn()};
test('two targets retain both import observations, distinguish causes and never infer a missing target',async()=>{
 for(const [manual,automated,expected] of [
  [{state:'busy',reason:'unrecognized_shoko_file'},quiet,13],
  [quiet,{state:'busy',reason:'pending_handoff_tree_changed'},26],
  [quiet,{state:'busy',reason:'target_pending_import'},27],
  [quiet,{state:'busy',reason:'queue_active'},28],
  [quiet,{state:'busy',reason:'inventory_changed'},29],
  [quiet,{state:'unavailable'},21]]){
   const r=await observeStallImport(target,()=>observeImportPair(limiter,()=>manual,()=>automated,true),()=>success);
   assert.equal(r.safetyCause,expected);
 }
 for(const [after,expected] of [[{...quiet,fingerprint:'a'.repeat(64)},105],
   [{...quiet,unrelatedPendingKeys:['new']},106],[{state:'busy',safetyCause:1},101],[quiet,undefined]]){
   let n=0;
   const r=await observeStallImport(target,(fingerprint,scope)=>{
     assert.equal(scope.episodeIds.length,2);assert.equal(scope.emptyRecovery,true);
     return n++?after:quiet;
   },()=>success);
   assert.equal(n,2); assert.equal(r.safetyCause,expected);
   assert.equal(r.state,expected?'held':success.state);
 }
});
test('installed automated collector fences a partly moved batch and a separate unrecognized release',async t=>{
 const {mkdir}=await import('node:fs/promises');
 const {readShokoImportActivity}=await import('../src/availability/shoko-import-activity.mjs');
 const root=await realpath(await mkdtemp(join(tmpdir(),'negev-settled-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const prefix='negev-2-'+'a'.repeat(16);
 const dir=join(root,'Negev',prefix);
 await mkdir(dir,{recursive:true});
 await writeFile(join(dir,'one.mkv'),'good');
 const s=await stat(join(dir,'one.mkv'),{bigint:true});
 const clock=Date.now()+90000000;
 const move={status:'published_observed',manifest:{attemptId:2,holdingPath:'/hold/'+prefix,torrentHash:'a'.repeat(40),
  files:[{name:'one.mkv',size:4,episodeIds:[9],mtimeNs:String(s.mtimeNs)},{name:'two.mkv',size:4,episodeIds:[10]}]}};
 const second='negev-3-'+'b'.repeat(16);
 await mkdir(join(root,'Negev',second));
 await writeFile(join(root,'Negev',second,'another.mkv'),'test');
 const other={status:'published_observed',manifest:{attemptId:3,holdingPath:'/hold/'+second,torrentHash:'b'.repeat(40),
  files:[{name:'another.mkv',size:4,episodeIds:[11]}]}};
 const r={ID:51,Size:4,SeriesIDs:[],Hashes:[{Type:'ED2K',Value:'a'.repeat(32)}],
  Locations:[{IsAccessible:true,RelativePath:'/Negev/'+second+'/another.mkv',ManagedFolderID:5}]};
 let verified=false,active=false,scheduled=0;
 const read=overrides=>readShokoImportActivity({target:{...target,emptyRecovery:true},apiKey:'test',baseUrl:'http://shoko.local',
  getHandoff:()=>null,getPureMove:id=>id===2?move:other,ownedSubtree:'Negev',importRoot:root,managedFolderId:5,now:()=>clock,
  verifyResidual:async(id,disk,file)=>verified&&id===2&&file.episodeIds[0]===9,withFingerprint:true,
  fetchImpl:async url=>Response.json(url.pathname.endsWith('Queue')?{WaitingCount:Number(active),BlockedCount:0,ScheduledCount:scheduled,
    TotalCount:Number(active),CurrentlyExecuting:[],Pools:[]}:{Total:1,List:[r]}),...overrides});
 assert.equal((await read()).reason,'pending_handoff_tree_changed');
 verified=true;
 assert.equal((await read({target})).state,'busy');
 assert.equal((await read()).state,'busy','a legacy residual must not be opened to waive a pending import');
 for(const id of [9,10,11])assert.equal((await read({target:{...target,emptyRecovery:true,episodeIds:[3,id]}})).state,'busy');
 scheduled=2;assert.equal((await read()).state,'busy');scheduled=0;
 active=true;assert.equal((await read()).state,'busy');
 active=false;verified=false;assert.equal((await read()).state,'busy');
});
