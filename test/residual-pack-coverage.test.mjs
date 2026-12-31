import test from 'node:test';
import { createAniDbCorrespondence } from '../src/identity/anidb-correspondence.mjs';
import {residualPackChoice} from '../src/acquisition/release-selection.mjs';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {createAcquisitionPageWorker,openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';

async function acquire(f,at,attempt,limit=12) {
  for(let i=0;i<limit&&f.added.length<attempt;i++){
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try {
      f.setClock(at);
      const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:q=>f.run(q)});
      await worker.runOnce();
      at=Math.max(at+15000,queue.getResult(f.requestId)?.nextDueMs??0);
    } finally {queue.close()}
    f.reopen();
  }
  assert.equal(f.added.length,attempt);
  return at;
}
function pack(tag,first){
  const numbers=Array.from({length:6},(_,i)=>first+i);
  const name='[Cloud'+tag+'] Example';
  return {...release(tag,name+' S01 Complete Batch WEB 1080p',numbers,10),fileSize:1000,
    names:numbers.flatMap(n=>['.mkv','.en.ass'].map(ext=>name+' - '+String(n).padStart(2,'0')+ext))};
}
for(const prediction of [false,true])for(const extra of [false,true])for(const scenario of ['pending','reversed','partial','withdrawn','lower supply','different language','late proof','all proved',
 ...(extra?['other targets','other bytes','other sidecars','other source']:[])]){
 test('residual coverage after a completed delivery: '+scenario+' extra='+extra+' prediction='+prediction,async t=>{
  const items=[pack('A',4),pack('B',1),pack('C',7)];
  if(extra){
    const third=pack('D',scenario==='other targets'?6:7);
    if(scenario==='other bytes')third.fileSize=1001;
    if(scenario==='other sidecars')third.names=third.names.map(n=>n.replace('.en.ass','.es.ass'));
    if(scenario==='other source')third.title=third.title.replace(' WEB ',' ');
    items.push(third);
  }
  if(scenario==='lower supply')items[2].seeders=9;
  if(scenario==='different language')items[0].title+=' Japanese Audio';
  if(scenario==='reversed')items.reverse();
  let first=true;
  const f=await fixture(t,{native:true,completed:true,requested:Array.from({length:12},(_,i)=>i+1),
    episodes:12,items,prediction,
    inspectCorrespondence:createAniDbCorrespondence({fetchImpl:()=>{throw Error('offline');}}),
    visibleCandidate:c=>first?c.guid==='B':scenario!=='withdrawn'||!['C','D'].includes(c.guid)});
  f.detail.format='TV Series';
  const at=await acquire(f,NOW,1);
  await f.runStart(1);
  assert.deepEqual(f.started,['B']);
  f.finishDownload();
  assert.equal((await f.runCompletion(1)).state,'download_complete');
  first=false;
  f.reopen();
  if(scenario==='partial')for(const id of [1001,1002,1003])f.available.add(id);
  await acquire(f,at+120000,2);
  if(scenario==='late proof')f.available.add(1007);
  if(scenario==='all proved')for(let id=1007;id<=1012;id++)f.available.add(id);
  for(let i=0;i<2;i++){await f.runStart(2);f.reopen()}
  if(scenario==='all proved')return assert.deepEqual(f.started,['B']);
  const keep=scenario.startsWith('other ')||['lower supply','different language','withdrawn'].includes(scenario);
  assert.deepEqual(f.started,['B',keep?'A':'C']);
  const chosen=f.startPriorities[1].filter(file=>file.priority>0);
  const expected=Array.from({length:keep?3:6},(_,i)=>i+7).filter(n=>!f.available.has(1000+n));
  assert.deepEqual(chosen.map(file=>file.name.split(' - ')[1]).sort(),
    expected.flatMap(n=>['.mkv','.en.ass'].map(ext=>String(n).padStart(2,'0')+ext)).sort());
 });
}

for(const scenario of ['covered','gone','five','unseen','tail','tail short','mirror before','mirror after','mirror scope','mirror unknown','mirror subtitle','mirror only','predicted prefix','prefix mismatch','prefix tail','prefix drift','tail partial','bad tail','prior subset','partial','last subtitle','last title','last peers','late proof','all proved']){
 test('bounded residual choice with several equivalent offers: '+scenario,async t=>{
  const prefix=scenario.includes('prefix');
  const mirror=scenario.startsWith('mirror');
  const prior=scenario.startsWith('tail')||scenario==='prefix tail'?'Z':'B';
  const items=[pack('A',4),pack(prior,1),pack('C',7),pack('D',7)];
  if(mirror){
    const duplicate=scenario==='mirror before'?2:3;
    items[duplicate]=pack(items[duplicate].guid,scenario==='mirror scope'?5:4);
    if(scenario==='mirror subtitle')items[duplicate].names=items[duplicate].names.map(n=>n.replace('04.en.ass','04.fr.ass'));
    if(scenario==='mirror only')items[2]=pack('C',4);
  }else if(scenario!=='tail short')items.push(pack('E',7));
  if(scenario==='bad tail')items.at(-1).names=items.at(-1).names.map(name=>name.replace(' - 12',' - 12.5'));
  if(prefix || ['five','unseen'].includes(scenario))items.push(pack('F',7));
  if(scenario==='prefix drift')items.at(-1).names=items.at(-1).names.map(n=>n.replace('.en.ass','.fr.ass'));
  if(scenario==='prior subset')
    items[1].names.push('[CloudB] Example - 07.mkv','[CloudB] Example - 07.en.ass');
  const last=items.at(-1);
  if(scenario==='last subtitle')last.names=last.names.map(name=>name.replace('.en.ass','.es.ass'));
  if(scenario==='last title')last.title+=' [Dual Audio]';
  if(scenario==='last peers')last.seeders=9;
  let first=true;
  const f=await fixture(t,{native:true,completed:true,requested:Array.from({length:12},(_,i)=>i+1),
    episodes:12,items,prediction:mirror?scenario!=='mirror unknown':prefix && (name=>scenario==='prefix mismatch' && name.includes('CloudF')?{status:204}:true),
    inspectCorrespondence:createAniDbCorrespondence({fetchImpl:()=>{throw Error('offline');}}),
    visibleCandidate:c=>first?c.guid===prior:
      !['gone','five'].includes(scenario)||c.guid!=='B'});
  f.detail.format='TV Series';
  if(scenario==='prior subset')f.available.add(1007);
  const at=await acquire(f,NOW,1);
  await f.runStart(1);
  assert.deepEqual(f.started,[prior]);
  if(scenario==='prior subset')f.available.delete(1007);
  f.finishDownload();
  assert.equal((await f.runCompletion(1)).state,'download_complete');
  first=false;
  f.reopen();
  if(['partial','tail partial'].includes(scenario))f.available.add(1002);
  await acquire(f,at+120000,2,32);
  if(scenario==='late proof')f.available.add(1007);
  if(scenario==='all proved')for(let id=1007;id<=1012;id++)f.available.add(id);
  for(let i=0;i<2;i++){await f.runStart(2);f.reopen()}
  if(scenario==='all proved')return assert.deepEqual(f.started,[prior]);
  const keep=scenario.startsWith('last ')||['unseen','bad tail','prior subset','prefix mismatch','prefix drift','mirror scope','mirror unknown','mirror subtitle','mirror only'].includes(scenario);
  assert.deepEqual(f.started,[prior,keep?'A':scenario==='mirror before'?'D':'C']);
  const targets=Array.from({length:keep?3:6},(_,i)=>i+7).filter(n=>!f.available.has(1000+n));
  assert.deepEqual(f.startPriorities[1].filter(file=>file.priority>0).map(file=>file.name.split(' - ')[1]).sort(),
    targets.flatMap(n=>['.mkv','.en.ass'].map(ext=>String(n).padStart(2,'0')+ext)).sort());
 });
}

function remainder(tag,from,owned=[]){
 const item=pack(tag,from);
 const mappingFiles=item.names.filter(n=>n.endsWith('.mkv')).map((name,i)=>({name,size:1000,episodeIds:[from+i]}));
 const files=mappingFiles.filter(f=>!owned.includes(f.episodeIds[0]));
 const subtitles=item.names.filter(n=>n.endsWith('.ass')).map(name=>({name,size:1000}));
 const candidate={...item,size:12000};
 return {candidate,preview:{identityTitle:'Example',state:'preflight',torrentHash:tag.repeat(40),
   files,mappingFiles,subtitles,episodeIds:files.flatMap(f=>f.episodeIds),activeEpisodeIds:owned,
   shokoPreview:'uncertain',correspondence:{files:files.map(f=>({...f,state:'unknown',reason:'no_advertised_checksum'}))}}};
}
for(const change of ['same','duplicate','outage','limited','contrary','changed','registered','claimed','missed']){
 test('a third inspected pack must independently match the full remainder '+change,()=>{
   const a=remainder('A',4,[4,5,6]),b=remainder('B',7),c=remainder('C',7);
   const p=c.preview;
   if(change==='duplicate')p.torrentHash=b.preview.torrentHash;
   if(change==='outage')p.correspondence.files[0].reason='provider_unavailable';
   if(change==='limited')p.correspondence.files[0].reason='lookup_budget_exhausted';
   if(change==='contrary')p.shokoPreviewConflict='wrong_episode';
   if(change==='changed'){p.files.at(-1).size++;p.files.at(-2).size--}
   if(change==='registered')p.correspondence.files[0].state='likely';
   if(change==='claimed')p.activeEpisodeIds=[7];
   if(change==='missed')c.missed=true;
   assert.equal(residualPackChoice(a,[a,b,c],[4,5,6,7,8,9,10,11,12]),change==='same'?b:a);
 });
}

for(const length of [6,14,50,51])for(const drift of ['same','missing','uncertain','sidecar','size']){
 test('complete predicted remainder comparison '+length+' '+drift,()=>{
   const old=remainder('A',4,[4,5,6]);
   const offers=[old,...Array.from({length:length-1},(_,i)=>remainder('B'+i,7))];
   for(const [index,{preview}] of offers.entries()){
     preview.torrentHash=index.toString(16).padStart(40,'0');
     preview.shokoPreview='exact';
     for(const row of preview.correspondence.files)Object.assign(row,{
       state:'filename_prediction',basis:'shoko_filename_prediction',registration:'unknown'});
   }
   const tail=offers.at(-1).preview;
   if(drift==='missing')tail.correspondence.files.pop();
   if(drift==='uncertain')tail.shokoPreview='uncertain';
   if(drift==='sidecar')tail.subtitles.at(-1).size++;
   if(drift==='size')tail.files[0].size++;
   const choice=residualPackChoice(old,offers,[7,8,9,10,11,12]);
   assert.equal(choice.candidate.guid,drift==='same'&&length<=50?'B0':'A');
 });
}

for(const drift of ['none','claimed','bytes','sidecar','evidence','id','partial','window','hash']){
 test('repeated partial requires the same omitted evidence '+drift,()=>{
   const a=remainder('A',4,[4,5,6]),b=remainder('B',4,[4,5,6]),c=remainder('C',7);
   for(const item of [a,b,c]){
     const p=item.preview;
     p.shokoPreview='exact';
     item.untrimmed=remainder(item.candidate.guid,item===c?7:4).preview;
     for(const source of [p,item.untrimmed])for(const row of source.correspondence.files)
       Object.assign(row,{state:'filename_prediction',basis:'shoko_filename_prediction',registration:'unknown'});
   }
   if(drift==='claimed')b.preview.activeEpisodeIds[0]=1;
   if(drift==='bytes'){
     for(const rows of [b.untrimmed.files,b.untrimmed.correspondence.files,b.preview.mappingFiles]){
       rows[0].size++;rows[1].size--;
     }
   }
   if(drift==='sidecar')b.preview.subtitles[0].size++;
   if(drift==='evidence')b.untrimmed.correspondence.files[1].state='unknown';
   if(drift==='id')[b.untrimmed.files[0].episodeIds,b.untrimmed.files[1].episodeIds]=[[5],[4]];
   if(drift==='partial')b.preview.episodeIds[0]=10;
   if(drift==='hash')b.preview.torrentHash=a.preview.torrentHash;
   const winner=residualPackChoice(a,[a,b,c],[7,8,9,10,11,12],drift!=='window');
   assert.equal(winner.candidate.guid,drift==='none'?'C':'A');
 });
}

for(const variant of ['shared','last','both','reverse','short','bare','complete','separated','size','sub','source','quality','seeders','edition','unknown','late']){
 test('fully inspected residual pack alongside singles: '+variant,async t=>{
  const items=[pack('A',4),pack('B',1),pack('C',7)];
  const qualifier={short:' Batch',bare:'',complete:' Complete',separated:' - Batch'}[variant];
  if(qualifier!==undefined)for(const pack of items)pack.title=pack.title.replace(' Complete Batch',qualifier);
  for(const number of (variant==='both'?[7,12]:[variant==='last'?12:7])){
    const one=pack('T'+number,number);
    one.names=one.names.slice(0,2);
    one.title=one.title.replace(' Complete Batch','E'+String(number).padStart(2,'0'));
    if(variant==='size')one.fileSize++;
    if(variant==='sub')one.names[1]=one.names[1].replace('.en.', '.fr.');
    if(variant==='source')one.title=one.title.replace('WEB','BD');
    if(variant==='quality')one.title=one.title.replace('1080p','720p');
    if(variant==='seeders')one.seeders--;
    if(variant==='edition')one.title+=' [v2]';
    items.push(one);
  }
  if(variant==='reverse')items.reverse();
  let first=true;
  const f=await fixture(t,{native:true,completed:true,requested:Array.from({length:12},(_,i)=>i+1),
    episodes:12,items,prediction:variant!=='unknown',
    inspectCorrespondence:createAniDbCorrespondence({fetchImpl:()=>{throw Error('offline');}}),
    visibleCandidate:c=>!first||c.guid==='B'});
  f.detail.format='TV Series';
  const at=await acquire(f,NOW,1);
  await f.runStart(1);
  f.finishDownload();
  assert.equal((await f.runCompletion(1)).state,'download_complete');
  first=false;
  f.reopen();
  await acquire(f,at+120000,2);
  if(variant==='late')f.available.add(1007);
  for(let i=0;i<2;i++){await f.runStart(2);f.reopen()}
  const full=qualifier!==undefined || ['shared','last','both','reverse','late'].includes(variant);
  assert.deepEqual(f.started,['B',full?'C':'A']);
  const numbers=Array.from({length:full?6:3},(_,i)=>i+7).filter(n=>!f.available.has(n+1000));
  assert.deepEqual(f.startPriorities[1].filter(r=>r.priority>0).map(r=>r.name.split(' - ')[1]).sort(),
    numbers.flatMap(n=>['.mkv','.en.ass'].map(ext=>String(n).padStart(2,'0')+ext)).sort());
 });
}

for(const mode of ['missing','claimed','mixed','mirror','withdrawn','late','unknown','drift','gap']){
 test('bounded mixed fallback accounts only for visited slots: '+mode,async t=>{
  const items=[pack('A',4),pack('B',1),pack('C',7)];
  if(mode==='mirror')items.push(pack('D',4));
  const numbers=mode==='claimed'?[1,2,3,4,5,6]:mode==='mixed'?[10,11,12,1,2,3]:[7,8,9,10,11,12];
  for(const n of numbers){
    const one=pack(String.fromCharCode(68+n),n);
    one.names=one.names.slice(0,2);
    one.title=one.title.replace(' Complete Batch','E'+String(n).padStart(2,'0'));
    if(mode==='drift' && n===7)one.names[1]=one.names[1].replace('.en.','.fr.');
    if(mode==='gap' && n===7)one.names[0]='Unnumbered.mkv';
    items.push(one);
  }
  let first=true;
  const f=await fixture(t,{native:true,completed:true,requested:Array.from({length:12},(_,i)=>i+1),
    episodes:12,items,prediction:mode!=='unknown',
    inspectCorrespondence:createAniDbCorrespondence({fetchImpl:()=>{throw Error('offline');}}),
    visibleCandidate:c=>first?c.guid==='B':mode!=='withdrawn'||c.guid!=='B'});
  f.detail.format='TV Series';
  const at=await acquire(f,NOW,1);
  await f.runStart(1);
  f.finishDownload();
  assert.equal((await f.runCompletion(1)).state,'download_complete');
  first=false;
  f.reopen();
  await acquire(f,at+120000,2,32);
  if(mode==='late')f.available.add(1007);
  for(let i=0;i<2;i++){await f.runStart(2);f.reopen()}
  if(mode==='unknown')return assert.deepEqual(f.started,['B','K']);
  const keep=['drift','gap'].includes(mode);
  assert.deepEqual(f.started,['B',keep?'A':'C']);
  const chosen=f.startPriorities[1].filter(row=>row.priority>0);
  assert.deepEqual(chosen.map(row=>row.name.split(' - ')[1]).sort(),
    (keep?[7,8,9]:[7,8,9,10,11,12]).filter(n=>!f.available.has(1000+n))
      .flatMap(n=>['.mkv','.en.ass'].map(ext=>String(n).padStart(2,'0')+ext)).sort());
 });
}
