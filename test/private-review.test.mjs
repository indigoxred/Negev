import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateReview} from '../src/acquisition/private-review.mjs';

for(const mode of ['confirm','stale','logout','no seeders','conflict','wrong episode','provider','expired','substitution','other admin','double click']){
  test('verified replacement preview and confirmation / '+mode,async()=>{
    let calls=0, t=1, active=true, revision='a'.repeat(64), scheduled=0;
    const hash='b'.repeat(40);
    const ledger={
      privateImportReview:()=>({requestId:4,episodeId:55,anidbId:5,confirmation:revision,torrent:'e'.repeat(40)}),
      confirmPrivateRecovery:input=>{
        assert.equal(input.torrentHash,hash);assert.equal(input.actorId,2);assert.equal(input.confirmation,revision);
        scheduled++; revision=null;return {state:'search_scheduled'};
      },
    };
    const review=createPrivateReview({ledger,authorize:()=>true,now:()=>t,
      verifyScope:()=>mode!=='conflict',
      discover:()=>({state:'candidates',requestId:4,anidbId:5,items:[
        {title:'[SubsPlease] Test - 05 (1080p) [12345678].mkv',indexerId:1,guid:'hidden',seeders:mode==='no seeders'?0:7}]}),
      inspect:()=>({state:'preflight',requestId:4,anidbId:5,torrentHash:++calls===2&&mode==='substitution'?'d'.repeat(40):hash,
        episodeIds:[55],files:[{size:1024,episodeIds:[mode==='wrong episode'?54:55]}]}),
      registered:()=>mode==='provider'?null:'D'.repeat(32)});
    const input={attemptId:3,actorId:2,authorizeAction:()=>active,action:'preview',confirmation:revision};
    const p=await review(input);
    assert.equal(scheduled,0);
    if(['wrong episode','provider','no seeders'].includes(mode)){assert.equal(p.state,'held');return}
    assert.equal(p.state,'preview');assert.equal(p.hash,hash);assert.ok(!JSON.stringify(p).includes('hidden'));
    if(mode==='expired')t+=120001;
    if(mode==='stale')revision='c'.repeat(64);
    if(mode==='logout')active=false;
    const submit=()=>review({...input,action:'replace',actorId:mode==='other admin'?1:2,confirmation:p.confirmation});
    const results=await Promise.all(mode==='double click'?[submit(),submit()]:[submit()]);
    assert.equal(scheduled,['confirm','double click'].includes(mode)?1:0);
    assert.equal(results.filter(x=>x.state==='search_scheduled').length,scheduled);
    assert.equal((await submit()).state,'held');
  });
}
