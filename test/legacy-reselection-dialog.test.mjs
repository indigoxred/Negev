import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {createReleaseSelection} from '../src/acquisition/release-selection.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';
import {createReleaseDialog} from '../src/web/public/release-dialog.mjs';
import {createRequestController} from '../src/web/public/request-controller.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
import {element} from './helpers/controller-dom.mjs';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function until(check){for(let i=0;i<100;i++){if(check())return;await flush();}assert.ok(check(),'dialog completed the expected action');}
async function fixture(t,{overlap=false,legacy=true,adultAllowed=true,omitSearchContext=false,loseDuringSearch=false}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'negev-legacy-dialog-')),dbPath=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),queue=openAcquisitionRequestQueue(dbPath),db=new DatabaseSync(dbPath);
 const id=requests.submit({requesterId:7,requestKey:'legacy',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',title:'Example',episodeIds:[1001,1002],monitorFuture:false}}).requestId;
 const files=ids=>ids.map(episodeId=>({name:`Example ${episodeId}.mkv`,size:1000,episodeIds:[episodeId]}));
 const candidate=guid=>({guid,indexerId:1,title:'[Group] Example WEB 1080p',size:2000,seeders:10});
 const old={candidate:candidate('old'),preview:{state:'preflight',requestId:id,anidbId:42,torrentHash:'a'.repeat(40),episodeIds:[1001,1002],files:files([1001,1002])}};
 assert.equal(requests.updateReleaseControl(id,0,{mode:'manual',phase:'chosen',selection:old},2).state,'updated');
 const attempt=acquisitions.reserve({requestId:id,candidate:old.candidate,episodeIds:[1002],preparedHash:old.preview.torrentHash,plannedFiles:files([1002]),availableEpisodeIds:[1001],nowMs:200});
 assert.equal(attempt.state,'reserved');
 acquisitions.bindPreparedTorrent({attemptId:attempt.attemptId,candidate:old.candidate,hash:old.preview.torrentHash,nowMs:200});
 acquisitions.recordFilePlan({attemptId:attempt.attemptId,hash:old.preview.torrentHash,plannedFiles:files([1002]),nowMs:200});
 acquisitions.beginDispatch({attemptId:attempt.attemptId,nowMs:201});
 acquisitions.recordTorrent({attemptId:attempt.attemptId,hash:old.preview.torrentHash,nowMs:202});
 if(legacy)db.exec('DELETE FROM acquisition_release_choices');
 const claim=queue.claimNext({nowMs:300,priorityRequestId:id});assert.equal(claim.state,'claimed');
 queue.recordResult({requestId:id,pass:claim.pass,state:'held',reason:'legacy_release_choice_reselection_required',checkedMs:300});
 const original=requests.getReleaseControl(id,300),commands=[],wakes=[];
 let capability=true,choiceReadHook=async()=>{};
 const selection=createReleaseSelection({requests,now:()=>300,wake:id=>wakes.push(id),
  readReselectionRequired:id=>capability&&acquisitions.needsLegacyReleaseReselection(id),
  discoverCandidates:async()=>{if(loseDuringSearch)capability=false;return{state:'candidates',releaseState:'completed',items:[candidate('fresh')]};},
  previewCandidate:async()=>({state:'preflight',requestId:id,anidbId:42,torrentHash:'b'.repeat(40),episodeIds:overlap?[1002]:[1001],files:files(overlap?[1002]:[1001])}),
  readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),
  loadDetail:async()=>({state:'details',kind:'series',airDate:'2020-01-01',endDate:'2020-12-01',episodeCount:2,episodes:[]})});
 const user={id:7,username:'Member',role:'member',sessionVersion:1,adultAllowed},origin='http://localhost:3000';
 const app=await buildUserApp({accounts:{authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,
  submitRequest:async()=>null,readRequest:id=>requests.getRequest(id),releaseSelection:selection,readTitleClassification:async()=>({restricted:false}),
  listRequests:()=>({items:[{...requests.getRequest(id),releaseSelection:{mode:'manual',phase:'chosen',reselectionRequired:true},canCancel:false,progress:{state:'saved',targetCount:2,publicAvailability:'unverified',transfer:{transferState:'queued'}}}],nextBeforeId:null})});
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Member',password:'long-test-password'}}),cookie=login.headers['set-cookie'].split(';')[0];
 const session=await app.inject({url:'/api/session',headers:{cookie}}),headers={cookie,origin,'x-negev-csrf':session.json().csrfToken};
 const api=async(url,options={})=>{if(options.method)commands.push(JSON.parse(options.body));else if(url.endsWith('/release-choice'))await choiceReadHook();const response=await app.inject({url,method:options.method??'GET',headers,...(options.body?{payload:JSON.parse(options.body)}:{})});const data=response.json();if(response.statusCode>=400)throw Object.assign(Error(data.error??data.reason),data);if(omitSearchContext&&url.includes('/releases?'))delete data.reselectionRequired;return data;};
 const previous=globalThis.document,body=element('body');globalThis.document={body,createElement:element};
 const saved=[],dialog=createReleaseDialog({element,api,onSaved:data=>saved.push(data)}),nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
 const rendered=(...args)=>{const node=element(...args);Object.defineProperty(node,'childElementCount',{get:()=>node.children.length});return node;};
 const controller=createRequestController({api,byId,element:rendered,state:{user,releaseSearch:true,requestScope:'mine',nextBeforeId:{},focusedRequestId:null},
  sessionResponses:createResponseEpoch(),requestResponses:{history:createResponseEpoch()},posterImage:()=>element('img'),titleLabel:item=>element('strong',item.title),preferredDisplayTitle:item=>item.title,releaseDialog:dialog,restoreRoutePosition(){},message(){}});
 t.after(async()=>{dialog.close();globalThis.document=previous;await app.close();db.close();queue.close();acquisitions.close();requests.close();await rm(dir,{recursive:true,force:true});});
 const open=async()=>{await controller.loadRequestView('history');const action=byId('request-list').querySelector('.release-search-actions').children[0];assert.equal(action.textContent,'Choose remaining episodes');await action.click();await until(()=>body.querySelector('.release-pick')||body.textContent.includes('submitted'));};
 return{open,dialog,body,requests,acquisitions,id,attempt,original,commands,wakes,saved,selection,hideCapability:()=>{capability=false;},onChoiceRead:hook=>{choiceReadHook=hook;}};
}

for(const adultAllowed of [true,false])test('history Manual recovery uses the real dialog and HTTP choice to save only the remaining episode: adultAllowed='+adultAllowed,async t=>{
 const x=await fixture(t,{adultAllowed});await x.open();
 const pick=x.body.querySelector('.release-pick');assert.ok(pick,'legacy recovery must open the picker instead of its old receipt');
 assert.equal(x.body.querySelector('.release-search-actions').hidden,false);
 assert.equal(x.body.querySelector('.release-mode-actions').hidden,true,'recovery offers Manual selection only');
 assert.deepEqual(x.commands,[],'opening and searching preserve the old consent');
 await pick.click();await until(()=>x.saved.length===1);
 assert.deepEqual(x.commands.map(c=>c.action),['inspect','choose']);
 assert.equal(x.commands[1].revision,x.original.revision);
 assert.deepEqual(x.requests.getReleaseControl(x.id,300).selection.preview.episodeIds,[1001]);
 assert.deepEqual(x.acquisitions.getAttempt(x.attempt.attemptId).episodeIds,[1002]);
 assert.equal(x.acquisitions.getAttempt(x.attempt.attemptId).status,'torrent_observed');
 assert.equal(x.acquisitions.needsLegacyReleaseReselection(x.id),false);
 assert.deepEqual(x.wakes,[x.id]);
 assert.equal(x.body.querySelector('.release-mode-actions').hidden,true);
 assert.match(x.body.textContent,/submitted/);
});

test('search display context cannot discard Manual recovery consent before the final choice',async t=>{
 const x=await fixture(t,{omitSearchContext:true});await x.open();
 assert.ok(x.body.querySelector('.release-pick'));
 assert.deepEqual(x.requests.getReleaseControl(x.id,300),x.original);
 await x.body.querySelector('.release-pick').click();await until(()=>x.saved.length===1);
 assert.deepEqual(x.commands.map(c=>c.action),['inspect','choose'],'search metadata without the optional flag must not cause begin to erase consent');
});

test('an ordinary chosen receipt stays read-only even if the history action is stale',async t=>{
 const x=await fixture(t,{legacy:false});await x.open();
 assert.equal(x.body.querySelector('.release-pick'),null);
 assert.equal(x.body.querySelector('.release-search-actions').hidden,true);
 assert.match(x.body.textContent,/submitted/);
 assert.deepEqual(x.commands,[]);assert.deepEqual(x.requests.getReleaseControl(x.id,300),x.original);
});

test('capability lost during search cannot convert a recovery row into a new begin command',async t=>{
 const x=await fixture(t,{loseDuringSearch:true});await x.open();
 const pick=x.body.querySelector('.release-pick');if(pick)await pick.click();
 assert.deepEqual(x.commands.map(c=>c.action),pick?['inspect']:[]);
 assert.deepEqual(x.requests.getReleaseControl(x.id,300),x.original);assert.deepEqual(x.wakes,[]);assert.deepEqual(x.saved,[]);
});

test('closing recovery without a pick preserves the entire original Manual consent',async t=>{
 const x=await fixture(t);await x.open();x.dialog.close();
 assert.deepEqual(x.commands,[]);assert.deepEqual(x.requests.getReleaseControl(x.id,300),x.original);assert.deepEqual(x.wakes,[]);
});

test('overlapping a previously observed subset is rejected without clearing its original consent',async t=>{
 const x=await fixture(t,{overlap:true});await x.open();await x.body.querySelector('.release-pick').click();
 assert.deepEqual(x.commands.map(c=>c.action),['inspect','choose']);
 assert.deepEqual(x.requests.getReleaseControl(x.id,300),x.original);assert.deepEqual(x.wakes,[]);assert.deepEqual(x.saved,[]);
 assert.match(x.body.textContent,/existing download is preserved/);
});

for(const change of ['capability','revision','close'])test('Manual recovery rechecks '+change+' after inspection before saving',async t=>{
 const x=await fixture(t);await x.open();
 if(change==='capability')x.hideCapability();
 if(change==='revision')assert.equal(x.requests.updateReleasePreference(x.id,x.original.revision,null,300).state,'updated');
 let finish;
 if(change==='close')x.onChoiceRead(()=>new Promise(resolve=>finish=resolve));
 const pending=x.body.querySelector('.release-pick').click();
 if(change==='close'){await until(()=>Boolean(finish));x.dialog.close();finish();}
 await pending;
 assert.deepEqual(x.commands.map(c=>c.action),['inspect']);assert.deepEqual(x.wakes,[]);assert.deepEqual(x.saved,[]);
 assert.deepEqual(x.requests.getReleaseControl(x.id,300).selection,x.original.selection);
});
