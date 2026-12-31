import test from 'node:test';
import assert from 'node:assert/strict';
import {createAniDbCorrespondence} from '../src/identity/anidb-correspondence.mjs';

const ed2k='A'.repeat(32);
const file={name:'Example - 01 [1234ABCD].mkv',size:500,episodeIds:[1]};
const row={anidb_file_id:4,anidb_id:42,anidb_episode_id:1,crc32:'1234ABCD',ed2k,size:500};
const accepted={state:'accepted',fileId:4,isCorrupted:false,coverage:[{start:0,end:100}]};
for(const mode of ['episode','anime','different size','different digest','failed refresh','corrected','during','expiry','before']){
  test('shared digest observation at registration and send: '+mode,async()=>{
    let now=1000,kind=mode,reads=0,checks=0,retain,veto;
    const reader=createAniDbCorrespondence({now:()=>now,
      readPreviouslyVerified:async({file,torrentHash})=>torrentHash.startsWith('1')
        ?{size:file.size,ed2k:mode==='different digest'?'B'.repeat(32):ed2k}:null,
      fetchImpl:async url=>{
        reads++;
        if(url.searchParams.has('crc32'))return Response.json([row]);
        if(kind==='failure')return new Response(null,{status:503});
        const changed={...row,ed2k:url.searchParams.get('ed2k'),size:Number(url.searchParams.get('size'))};
        if(kind==='anime')changed.anidb_id++;
        else if(kind!=='correct')changed.anidb_episode_id++;
        return Response.json([changed]);
      }});
    const witness=()=>reader({torrentHash:'1'.repeat(40),files:[{...file,size:mode==='different size'?501:500}],
      freshPrior:true,anidbId:42});
    const check=()=>reader.readRegisteredIdentity({file,anidbId:42,checkingPack:true,retainCheck:f=>{retain=f},
      verify:async()=>{checks++;if(mode==='during')await witness();return accepted}});
    if(mode==='before')await witness();
    const original=await check();
    if(['before','during'].includes(mode)){
      assert.notEqual(original,ed2k);
      assert.equal(checks,mode==='before'?0:1);
      return;
    }
    assert.equal(original,ed2k);
    await reader({torrentHash:'2'.repeat(40),files:[{...file,registeredEd2k:ed2k}],anidbId:42,
      checkRegistration:true,retainVeto:f=>{veto=f}});
    await witness();
    if(mode==='corrected'||mode==='failed refresh'){
      kind=mode==='corrected'?'correct':'failure';
      await witness();
    }
    const conflict=['episode','anime','failed refresh','expiry'].includes(mode);
    assert.equal(Boolean(retain()),!conflict);
    assert.equal(Boolean(veto?.()),conflict);
    const before=reads;
    assert.equal((await check())===ed2k,!conflict);
    assert.equal(reads,before);
    assert.equal(checks,1);
    if(mode==='expiry'){now+=21600000;assert.equal(veto(),false);assert.equal(await check(),ed2k)}
  });
}
for(const missing of [404,503]){
  test('saved digest check survives a missing CRC response '+missing,async()=>{
    let veto;
    const reader=createAniDbCorrespondence({
      readPreviouslyVerified:async({torrentHash})=>torrentHash.startsWith('1')?{size:file.size,ed2k}:null,
      fetchImpl:async url=>url.searchParams.has('crc32')?new Response(null,{status:missing}):
        Response.json([{...row,anidb_episode_id:2}])});
    const planned=()=>reader({anidbId:42,files:[{...file,registeredEd2k:ed2k}],torrentHash:'2'.repeat(40),
      checkRegistration:true,retainVeto:f=>{veto=f}});
    await planned();
    assert.equal(veto(),false);
    await reader({anidbId:42,files:[file],torrentHash:'1'.repeat(40),freshPrior:true});
    assert.equal(veto(),true);
    assert.equal((await planned()).state,'contradicted');
  });
}
for(const state of ['rejected','corrupt','partial','changed','accepted','held']){
  test('shared Shoko opposition recheck: '+state,async()=>{
    let checks=0,retain,reads=0;
    const reader=createAniDbCorrespondence({fetchImpl:async()=>{reads++;return Response.json([row])},
      verifyContradiction:async()=>({corrupt:{...accepted,isCorrupted:true},partial:{...accepted,coverage:[{start:1,end:100}]},
        changed:{...accepted,fileId:5},accepted}[state]??{state,reason:'wrong_identity'})});
    const check=()=>reader.readRegisteredIdentity({file,anidbId:42,retainCheck:f=>{retain=f},
      verify:async()=>{checks++;return checks===1?accepted:{state:'held'}}});
    assert.equal(await check(),ed2k);
    await reader({torrentHash:'0'.repeat(40),anidbId:42,files:[{...file,episodeIds:[2]}]});
    const keep=state==='accepted'||state==='held';
    assert.equal(Boolean(retain()),keep);
    assert.equal((await check())===ed2k,keep);
    assert.equal(checks,keep?1:2);
    assert.equal(reads,1);
  });
}

for(const mode of ['wrong','corrupt','partial','held','resolved','stale','other size','other digest','fresh']){
  test('a saved registration observes a sibling check during authorization: '+mode,async()=>{
    let now=0,revoked;
    const rejection={state:'rejected',reason:'wrong_identity'};
    const reader=createAniDbCorrespondence({now:()=>now,fetchImpl:async()=>Response.json([row]),
      verifyContradiction:async()=>({corrupt:{...accepted,isCorrupted:true},partial:{...accepted,coverage:[{start:0,end:5}]},
        held:{state:'held'}}[mode]??rejection)});
    const prove=result=>reader.readRegisteredIdentity({file,anidbId:42,fresh:true,verify:async()=>result});
    assert.equal(await prove(accepted),ed2k);
    const saved={...file,registeredEd2k:mode==='other digest'?'B'.repeat(32):ed2k,size:mode==='other size'?501:500};
    await reader({anidbId:42,files:[saved],checkRegistration:true,torrentHash:'1'.repeat(40),
      retainRevocation:check=>{revoked=check}});
    assert.equal(revoked(),false);
    now++;
    if(mode==='fresh')await prove(rejection);
    else await reader({anidbId:42,torrentHash:'0'.repeat(40),files:[{...file,episodeIds:[2]}]});
    if(mode==='resolved')assert.equal(await prove(accepted),ed2k);
    if(mode==='stale')now=60000;
    assert.equal(revoked(),['wrong','corrupt','partial','fresh'].includes(mode));
  });
}
