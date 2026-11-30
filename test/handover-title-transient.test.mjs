import assert from 'node:assert/strict';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {createPlexAvailabilityService} from '../src/availability/plex-availability-service.mjs';
import {openTitleCheckLedger} from '../src/availability/title-check-ledger.mjs';
import {createTitleCheckWorker} from '../src/availability/title-check-worker.mjs';
const base=path.resolve('.superpowers/sdd/2026-12-01-handover-17/availability');
const results={};
import test from 'node:test';
test('transient GUID and exact-card failures retry while later title entries progress',async()=>{
for(const mode of ['guid503','exact503','empty','healthy']){
 const root=path.join(base,mode+'-'+Date.now());await mkdir(root,{recursive:true});await writeFile(path.join(root,'one.mkv'),'video');
 const dbPath=path.join(root,'state.sqlite');let clock=10,outage=true;const calls=[];
 const fetchImpl=async url=>{
  calls.push(url.pathname+url.search);
  if(url.pathname.endsWith('/all')){
   const id=url.searchParams.get('guid')?.endsWith('555')?500:501;
   if(id===500&&outage&&mode==='guid503')return new Response(null,{status:503});
   return Response.json({MediaContainer:{librarySectionID:102,offset:0,totalSize:id===500&&mode==='empty'?0:1,size:id===500&&mode==='empty'?0:1,Metadata:id===500&&mode==='empty'?[]:[{ratingKey:String(id),type:'episode',librarySectionID:102,guid:url.searchParams.get('guid')}]}});
  }
  const id=Number(url.pathname.split('/').at(-1));
  if(id===500&&outage&&mode==='exact503')return new Response(null,{status:503});
  return Response.json({MediaContainer:{size:1,Metadata:[{ratingKey:String(id),type:'episode',librarySectionID:102,guid:`tv.plex.agents.custom.shoko://episode/e${id+55}`,grandparentGuid:'tv.plex.agents.custom.shoko://show/99',Media:[{Part:[{id:id+400,size:5,file:'/plex/one.mkv'}]}]}]}});
 };
 const service=createPlexAvailabilityService({dbPath,shokoBaseUrl:'http://shoko/',shokoApiKey:'x',plexBaseUrl:'http://plex/',plexToken:'x',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/shoko',localRoot:root},plexMount:{appRoot:'/plex',localRoot:root},guidProbe:true,fetchImpl,now:()=>clock});
 const shoko=episodeId=>({state:'ok',complete:true,shokoEpisodeId:episodeId-446,shokoSeriesId:99,files:[{fileId:51,anidbFileId:800,ed2k:'a'.repeat(32),anidbId:42,episodeIds:[episodeId],coverage:[{episodeId,start:0,end:100}],size:5,sourcePaths:['/shoko/one.mkv']}]});
 const ledger=openTitleCheckLedger(dbPath);ledger.start({anidbId:42,nowMs:1});const observations=[];
 const worker=createTitleCheckWorker({ledger,now:()=>clock,loadDetail:async()=>({state:'details',anidbId:42,page:1,kind:'series',total:2,nextPage:null,episodes:[{id:1001},{id:1002}]}),observeTarget:async target=>{const result=await service.observeTarget(target,shoko(target.episodeId));observations.push({episodeId:target.episodeId,...result});return result;}});
 const ticks=[];for(let i=0;i<4;i++)ticks.push(await worker.runOnce());
 const before=ledger.getProgress({anidbId:42,nowMs:clock});outage=false;clock+=300001;const recoveryTicks=[];for(let i=0;i<4;i++)recoveryTicks.push(await worker.runOnce());
 const directAfterRecovery=await service.observeTarget({anidbId:42,episodeId:1001,kind:'series'},shoko(1001));
 results[mode]={observations,ticks,before,recoveryTicks,directAfterRecovery,calls};
 assert.equal(before.state,['guid503','exact503'].includes(mode)?'checking':'done');assert.equal(before.checkedCount,['guid503','exact503'].includes(mode)?1:2);assert.equal(observations[1].state,'available');assert.equal(observations[0].state,mode==='healthy'?'available':'unknown');assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).recentAvailableCount,mode==='empty'?1:2);assert.equal(recoveryTicks.some(x=>x.state==='target_checked'),['guid503','exact503'].includes(mode));
 if(mode!=='empty')assert.equal(directAfterRecovery.state,'available');
 ledger.close();service.close();await rm(root,{recursive:true,force:true});
}

});
