import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAcquisitionStageProcessors } from
  '../src/acquisition/acquisition-stage-processors.mjs';
import { createAcquisitionAccess } from '../src/acquisition/acquisition-access.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffLedger } from '../src/acquisition/handoff-ledger.mjs';
import { openAcquisitionPipeline } from '../src/acquisition/acquisition-pipeline.mjs';
import { openAcquisitionRuntime } from '../src/acquisition/acquisition-runtime.mjs';
import { ED2K_CHUNK_SIZE } from '../src/identity/ed2k.mjs';
import { evaluateHandoffEvidence } from '../src/acquisition/handoff-evidence.mjs';

const info = Buffer.from('d6:lengthi1000e4:name6:01.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
const torrentBytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
const torrentHash = createHash('sha1').update(info).digest('hex');

const request = { id: 1, status: 'held', anidbId: 42,
  kind: 'movie', episodeIds: [1001] };
const options = (calls) => ({
  requests: { getRequest: (id) => { calls.push(`request:${id}`); return request; } },
  acquisitions: { getAttempt: () => null },
  handoffs: { getHandoff: () => null },
  discoverCandidates: async ({ requestId }) => {
    calls.push('search');
    return { state: 'candidates', requestId, anidbId: 42, items: [] };
  },
  previewCandidate: async () => { throw Error('no candidate'); },
  loadDetail: async () => { throw Error('no detail'); },
  releaseQueries: async () => [],
  readEvidence: async () => { throw Error('no availability read'); },
  readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 1 }),
  publicSections: { episode: [102], movie: [123] },
  prowlarr: { baseUrl: 'http://prowlarr:9696/', apiKey: 'synthetic',
    indexerIds: [1] },
  stagingHostPath: '/srv/negev/staging',
  holdingRoot: '/srv/negev/holding', importRoot: '/srv/shoko/import',
  inspectMounts: async () => { throw Error('no mount read'); },
  verifyStagingRoot: async () => ({ state: 'verified_staging_root' }),
  ensureImportRoot: async () => ({ state: 'import_child_ready' }),
  verifyShokoSource: async () => ({ state: 'verified_shoko_source' }),
  realpathImpl: async () => { throw Error('no realpath'); },
  shoko: { baseUrl: 'http://shoko:8111/', apiKey: 'synthetic',
    providerId: '11111111-2222-4333-8444-555555555555' },
  now: () => 200,
} );

import {DatabaseSync} from 'node:sqlite';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {deleteAccount} from '../src/auth/delete-account.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';
import {randomBytes} from 'node:crypto';
async function fixture(t,{episodes=[1001,1002,1003,1004,1005,1006],account=false,openAcquisitions=openAcquisitionLedger}={}) {
 const dir=await mkdtemp(path.join(tmpdir(),'rereview-acq-'));const dbPath=path.join(dir,'db.sqlite');
 let accounts,owner,member;
 if(account){accounts=openAccountLedger(dbPath,{now:()=>100});owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});const {code}=accounts.createInvite({adminUserId:owner.id,expiresMs:900000});member=await accounts.registerInvite({code,username:'Friend',password:'long-member-passphrase'});}
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitions(dbPath),handoffs=openHandoffLedger(dbPath),db=new DatabaseSync(dbPath);
 const id=requests.submit({requesterId:member?.id??1,requestKey:'review',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',title:'Example',episodeIds:episodes,monitorFuture:false}}).requestId;
 let acquisitionOpen=true;
 const closeAcquisitions=()=>{if(acquisitionOpen){acquisitions.close();acquisitionOpen=false;}};
 t.after(async()=>{db.close();handoffs.close();closeAcquisitions();requests.close();accounts?.close();await rm(dir,{recursive:true,force:true})});
 const files=ids=>ids.map(id=>({name:`Example - ${String(id-1000).padStart(2,'0')}.mkv`,size:1000,episodeIds:[id]}));
 const c=guid=>({indexerId:7,guid,title:'Example Season 1 1080p',size:episodes.length*1000,seeders:10,evidence:'unverified'});
 const reserve=(guid,ids=episodes,policy='strict',hash='a'.repeat(40),available=[])=>{const candidate=c(guid),plannedFiles=files(ids),input={requestId:id,candidate,episodeIds:ids,evidencePolicy:policy,preparedHash:hash,plannedFiles,availableEpisodeIds:available,nowMs:200};input.unsentReplacements=acquisitions.inspectCandidateTargets(input).unsentReplacements??[];const r=acquisitions.reserve(input);if(['reserved','existing'].includes(r.state)){acquisitions.bindPreparedTorrent({attemptId:r.attemptId,candidate,hash,nowMs:200});acquisitions.recordFilePlan({attemptId:r.attemptId,hash,plannedFiles,nowMs:200});}return r;};
 return {dbPath,db,requests,acquisitions,closeAcquisitions,handoffs,id,files,c,reserve,episodes,accounts,owner,member};
}
for(const policy of ['strict','first_time_permissive'])for(const mode of ['same_scope_same_hash','same_scope_new_hash','public_shrink_same_hash','public_shrink_new_hash','split','returning_A','ambiguous'])test(`ledger ${policy} ${mode}`,async t=>{
 const x=await fixture(t);const oldIds=mode.startsWith('public')||mode==='split'?x.episodes.slice(1):x.episodes;
 const a=x.reserve('A',oldIds,policy);assert.equal(a.state,'reserved');
 if(mode==='ambiguous')x.acquisitions.beginDispatch({attemptId:a.attemptId,nowMs:201});
 const ids=mode.startsWith('public')?oldIds.slice(1):mode==='split'?[oldIds[0]]:oldIds;
 const b=x.reserve('B',ids,policy,mode.endsWith('new_hash')?'b'.repeat(40):'a'.repeat(40),mode.startsWith('public')?[oldIds[0]]:[]);
 if(mode==='ambiguous'){assert.equal(b.state,'held');assert.equal(x.acquisitions.getAttempt(a.attemptId).status,'dispatch_unknown');}
 else {assert.equal(b.state,'reserved',JSON.stringify(b));if(mode==='returning_A'){const again=x.reserve('A',ids,policy);assert.equal(again.state,'reserved',JSON.stringify(again));assert.equal(x.acquisitions.getAttempt(b.attemptId).status,'released_pre_dispatch');}}
 console.log(JSON.stringify({case:`${policy}/${mode}`,result:b}));
});
for(const mode of ['plain','choice','replacement'])test(`disabled account HTTP deletion ${mode}`,async t=>{
 const x=await fixture(t,{account:true});
 if(mode==='choice'){const c=x.requests.getReleaseControl(x.id,2);assert.equal(x.requests.updateReleaseControl(x.id,c.revision,{mode:'manual',phase:'chosen',selection:{candidate:x.c('A'),preview:{state:'preflight',requestId:x.id,anidbId:42,torrentHash:'a'.repeat(40),episodeIds:x.episodes,files:x.files(x.episodes)}}},2).state,'updated');}
 assert.equal(x.reserve('A').state,'reserved');if(mode==='replacement')assert.equal(x.reserve('B').state,'reserved');
 x.accounts.setDisabled({adminUserId:x.owner.id,userId:x.member.id,disabled:true});
 const app=await buildUserApp({accounts:x.accounts,sessionKey:randomBytes(32),publicOrigin:'http://localhost:3000',secureCookies:false,submitRequest:async()=>null,readRequest:()=>null,deleteAccount:input=>deleteAccount(x.dbPath,input)});t.after(()=>app.close());
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Owner',password:'long-owner-passphrase'}});let cookie=login.headers['set-cookie'].split(';')[0];const session=await app.inject({method:'GET',url:'/api/session',headers:{cookie}});cookie=session.headers['set-cookie']?.split(';')[0]??cookie;
 const result=await app.inject({method:'POST',url:`/api/admin/users/${x.member.id}/delete`,headers:{cookie,origin:'http://localhost:3000','x-negev-csrf':session.json().csrfToken},payload:{}});
 assert.equal(result.statusCode,200,result.body);assert.equal(x.db.prepare('SELECT count(*) n FROM users WHERE id=?').get(x.member.id).n,0);
 console.log(JSON.stringify({case:'delete/'+mode,http:result.statusCode,body:result.json()}));
});
for(const mode of ['new_receipt','preference_edit','preference_clear','legacy_subset','legacy_full','wrong_hash','uncertain','all_public','preference_all_public'])test(`Manual observed choice ${mode}`,async t=>{
 const x=await fixture(t,{episodes:[1001,1002,1003]});const hash='a'.repeat(40),chosen=[1001,1002],selected=mode==='legacy_full'?chosen:[1002];
 const c=x.requests.getReleaseControl(x.id,2);assert.equal(x.requests.updateReleaseControl(x.id,c.revision,{mode:'manual',phase:'chosen',selection:{candidate:x.c('A'),preview:{state:'preflight',requestId:x.id,anidbId:42,torrentHash:hash,episodeIds:chosen,files:x.files(chosen)}}},2).state,'updated');
 const a=x.reserve('A',selected,'strict',hash,selected.length===1?[1001]:[]);assert.equal(a.state,'reserved',JSON.stringify(a));
 x.acquisitions.beginDispatch({attemptId:a.attemptId,nowMs:201});if(mode!=='uncertain')x.acquisitions.recordTorrent({attemptId:a.attemptId,hash,nowMs:202});
 if(mode.startsWith('legacy'))x.db.exec('DELETE FROM acquisition_release_choices');
 if(mode.startsWith('preference')){const control=x.requests.getReleaseControl(x.id,203);const pref=mode==='preference_clear'?null:{group:'ExampleGroup',audio:'japanese',createdMs:203,knownEpisodeIds:[1001,1002]};assert.equal(x.requests.updateReleasePreference(x.id,control.revision,pref,203).state,'updated');}
 if(mode==='wrong_hash'){const row=x.db.prepare('SELECT release_control FROM requests WHERE id=?').get(x.id);const control=JSON.parse(row.release_control);control.selection.preview.torrentHash='b'.repeat(40);x.db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify(control),x.id);}
 let searches=0;const available=['all_public','preference_all_public'].includes(mode)?chosen:[];const stages=createAcquisitionStageProcessors({...options([]),requests:x.requests,acquisitions:x.acquisitions,handoffs:x.handoffs,readPublicCoverage:async()=>({verifiedTargets:available.length,targetCount:3,availableEpisodeIds:available}),previewCandidate:async()=>({state:'preflight',requestId:x.id,anidbId:42,torrentHash:hash,episodeIds:chosen,files:x.files(chosen)}),loadDetail:async()=>({state:'details',complete:true,total:3,anidbId:42,title:'Example',kind:'series',restricted:false,episodes:x.episodes.map((id,n)=>({id,number:n+1,type:'Episode'}))}),discoverCandidates:async()=>{searches++;return{state:'candidates',requestId:x.id,anidbId:42,items:[]}}});
 const results=[];for(let n=0;n<3;n++)results.push(await stages.processRequest({requestId:x.id,qbittorrent:{baseUrl:'http://qb/',sessionId:'synthetic'},fetchImpl:async()=>{throw Error('no network')},providerFetchImpl:async()=>{throw Error('no network')}}));
 const expected=['new_receipt','preference_edit','preference_clear','legacy_full','all_public','preference_all_public'].includes(mode)?'consumed':'chosen';
 assert.equal(x.requests.getReleaseControl(x.id,500).phase,expected);
 assert.equal(x.requests.getReleaseControl(x.id,500).mode,'manual');
 assert.equal(searches,0);
 if(expected==='consumed')assert.ok(results.every(result=>result.reason==='release_selection_pending'),JSON.stringify(results));
 console.log(JSON.stringify({case:'manual/'+mode,phase:expected,searches,results}));
});
function bencode(value){if(Buffer.isBuffer(value))return Buffer.concat([Buffer.from(value.length+':'),value]);if(typeof value==='string')return bencode(Buffer.from(value));if(typeof value==='number')return Buffer.from('i'+value+'e');if(Array.isArray(value))return Buffer.concat([Buffer.from('l'),...value.map(bencode),Buffer.from('e')]);return Buffer.concat([Buffer.from('d'),...Object.keys(value).sort().flatMap(k=>[bencode(k),bencode(value[k])]),Buffer.from('e')]);}
for(const mode of ['replace_same_hash','replace_new_hash','keep_A','fresh_B','ambiguous','strict_replace','returning_A'])test(`real season process downloader outage ${mode}`,async t=>{
 const x=await fixture(t);const files=x.files(x.episodes);const pack=(piece)=>{const info=bencode({files:files.map(f=>({length:f.size,path:[f.name]})),name:'Example', 'piece length':16384,pieces:Buffer.alloc(20,piece)});return{bytes:Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]),hash:createHash('sha1').update(info).digest('hex')};};const packs={A:pack(97),B:pack(mode==='replace_new_hash'?98:97)};
 let current=mode==='fresh_B'?'B':'A',clock=200,outage=mode!=='fresh_B',added=false,adds=0,starts=0,queries=0,versionCalls=0;
 const release=()=>({...x.c(current),indexerId:3});
 const qbFetch=async(url,init)=>{const endpoint=new URL(url).pathname;
 if(endpoint.endsWith('/version')){versionCalls++;if(outage){outage=false;return new Response('down',{status:503})}return new Response('v5.3.0');}
 if(endpoint.endsWith('/add')){adds++;if(mode==='ambiguous')throw Error('response lost after sending add');added=true;return new Response('Ok.');}
 if(endpoint.endsWith('/start')){starts++;return new Response('');}
 if(endpoint.endsWith('/info'))return Response.json(added?[{hash:packs[current].hash,category:'negev',save_path:`/Downloads/negev/${packs[current].hash}`,state:'stoppedDL',progress:0,downloaded:0,amount_left:6000,auto_tmm:false,force_start:false}]:[]);
 if(endpoint.endsWith('/filePrio'))return new Response('');
 if(endpoint.endsWith('/files'))return Response.json(files.map((f,index)=>({index,name:f.name,size:f.size,priority:typeof publicIds!=='undefined'&&publicIds.includes(f.episodeIds[0])?0:1,progress:0})));
 if(endpoint.endsWith('/properties'))return Response.json({save_path:`/Downloads/negev/${packs[current].hash}`,download_path:''});
 throw Error('unexpected qb endpoint '+endpoint);
 };
 const provider=async url=>{const u=new URL(url);if(u.pathname.endsWith('/search')){queries++;return Response.json([{...release(),protocol:'torrent',downloadUrl:'http://prowlarr:9696/3/download?apikey=synthetic&link=abc123&file=Example'}]);}return new Response(packs[current].bytes,{headers:{'content-type':'application/x-bittorrent'}});};
 const stages=createAcquisitionStageProcessors({...options([]),requests:x.requests,acquisitions:x.acquisitions,handoffs:x.handoffs,firstTimePolicy:mode==='strict_replace'||mode==='returning_A'?'strict':'single_uncertain_attempt',
 prowlarr:{...options([]).prowlarr,indexerIds:[3]},readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),
 discoverCandidates:async({requestId})=>({state:'candidates',requestId,anidbId:42,releaseState:'completed',items:[release()]}),
 previewCandidate:async({requestId})=>({state:'preflight',requestId,anidbId:42,torrentHash:packs[current].hash,episodeIds:x.episodes,files,shokoPreview:'exact',correspondence:{files:files.map(f=>({...f,state:'likely'}))}}),
 loadDetail:async()=>({state:'details',complete:true,total:6,anidbId:42,kind:'series',title:'Example',restricted:false,airDate:'2016-04-05',endDate:'2016-06-28',episodes:x.episodes.map((id,n)=>({id,number:n+1,type:'Episode'}))}),
 readPublicCoverage:async()=>({verifiedTargets:0,targetCount:6,availableEpisodeIds:[]}),readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
 readEvidence:async({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:clock,importFence:{state:'target_rechecked',anidbId:42,episodeIds,beforeObservedAtMs:clock-1,afterObservedAtMs:clock},shoko:{state:'unimported_targets',anidbId:42,episodeIds},plex:{state:mode==='strict_replace'||mode==='returning_A'?'ok':'healthy_unconfirmed',complete:mode==='strict_replace'||mode==='returning_A',probeCoverage:'health_only',sourceVerified:true,libraryIds:[102],parts:[]}}),now:()=>clock});
 const claim={requestId:x.id,qbittorrent:{baseUrl:'http://qb/',sessionId:'synthetic'},fetchImpl:qbFetch,providerFetchImpl:provider};
 const initial=await stages.processRequest(claim);console.log(JSON.stringify({case:'season/'+mode,initial,attempt:x.acquisitions.getAttempt(1),versionCalls,queries}));
 if(mode==='fresh_B'){assert.equal(initial.state,'stopped_observed',JSON.stringify(initial));}
 else {assert.equal(initial.reason,'provider_unavailable',JSON.stringify(initial));assert.equal(x.acquisitions.getAttempt(1).status,'reserved');assert.equal(adds,0);current=mode==='keep_A'?'A':'B';}
 if(mode==='ambiguous'){outage=false;current='A';const sent=await stages.processRequest(claim);assert.equal(x.acquisitions.getAttempt(1).status,'dispatch_unknown',JSON.stringify(sent));assert.equal(adds,1);current='B';}
 let last=initial;
 if(mode==='returning_A'){outage=true;last=await stages.processRequest(claim);assert.equal(last.reason,'provider_unavailable',JSON.stringify(last));assert.equal(x.acquisitions.getAttempt(2).status,'reserved');current='A';}
 if(mode!=='fresh_B')for(let n=0;n<16;n++){clock++;last=await stages.processRequest(claim);if(['keep_A','strict_replace','replace_same_hash','replace_new_hash','returning_A'].includes(mode)&&last.state==='stopped_observed')break;if(mode==='ambiguous'){assert.equal(last.state,'held');assert.equal(x.acquisitions.getAttempt(1).status,'dispatch_unknown');}}
 if(['keep_A','fresh_B','strict_replace','replace_same_hash','replace_new_hash','returning_A','public_same_hash','public_new_hash'].includes(mode)){assert.equal(last.state==='stopped_observed'||last.reason==='target_busy',true,JSON.stringify(last));const a=x.db.prepare("SELECT id FROM acquisition_attempts WHERE status='torrent_observed'").get();assert.ok(a);const started=await stages.processStart({attemptId:a.id,qbittorrent:claim.qbittorrent,fetchImpl:qbFetch});assert.equal(started.sendNow,true,JSON.stringify(started));await stages.processStart({attemptId:a.id,qbittorrent:claim.qbittorrent,fetchImpl:qbFetch});assert.equal(adds,1);assert.equal(starts,1);}
 else {assert.equal(starts,0);assert.equal(adds,mode==='ambiguous'?1:0);}
 console.log(JSON.stringify({case:'season/'+mode,last,adds,starts,versionCalls,queries}));
});

for(const mode of ['public_same_hash','public_new_hash'])test(`real season process downloader outage ${mode}`,async t=>{
 const x=await fixture(t);const files=x.files(x.episodes);const pack=(piece)=>{const info=bencode({files:files.map(f=>({length:f.size,path:[f.name]})),name:'Example', 'piece length':16384,pieces:Buffer.alloc(20,piece)});return{bytes:Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]),hash:createHash('sha1').update(info).digest('hex')};};const packs={A:pack(97),B:pack(mode==='public_new_hash'?98:97)};
 let publicIds=[1001];let current=mode==='fresh_B'?'B':'A',clock=200,outage=mode!=='fresh_B',added=false,adds=0,starts=0,queries=0,versionCalls=0;
 const release=()=>({...x.c(current),indexerId:3});
 const qbFetch=async(url,init)=>{const endpoint=new URL(url).pathname;
 if(endpoint.endsWith('/version')){versionCalls++;if(outage){outage=false;return new Response('down',{status:503})}return new Response('v5.3.0');}
 if(endpoint.endsWith('/add')){adds++;if(mode==='ambiguous')throw Error('response lost after sending add');added=true;return new Response('Ok.');}
 if(endpoint.endsWith('/start')){starts++;return new Response('');}
 if(endpoint.endsWith('/info'))return Response.json(added?[{hash:packs[current].hash,category:'negev',save_path:`/Downloads/negev/${packs[current].hash}`,state:'stoppedDL',progress:0,downloaded:0,amount_left:6000,auto_tmm:false,force_start:false}]:[]);
 if(endpoint.endsWith('/filePrio'))return new Response('');
 if(endpoint.endsWith('/files'))return Response.json(files.map((f,index)=>({index,name:f.name,size:f.size,priority:typeof publicIds!=='undefined'&&publicIds.includes(f.episodeIds[0])?0:1,progress:0})));
 if(endpoint.endsWith('/properties'))return Response.json({save_path:`/Downloads/negev/${packs[current].hash}`,download_path:''});
 throw Error('unexpected qb endpoint '+endpoint);
 };
 const provider=async url=>{const u=new URL(url);if(u.pathname.endsWith('/search')){queries++;return Response.json([{...release(),protocol:'torrent',downloadUrl:'http://prowlarr:9696/3/download?apikey=synthetic&link=abc123&file=Example'}]);}return new Response(packs[current].bytes,{headers:{'content-type':'application/x-bittorrent'}});};
 const stages=createAcquisitionStageProcessors({...options([]),requests:x.requests,acquisitions:x.acquisitions,handoffs:x.handoffs,firstTimePolicy:true?'strict':'single_uncertain_attempt',
 prowlarr:{...options([]).prowlarr,indexerIds:[3]},readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),
 discoverCandidates:async({requestId})=>({state:'candidates',requestId,anidbId:42,releaseState:'completed',items:[release()]}),
 previewCandidate:async({requestId})=>({state:'preflight',requestId,anidbId:42,torrentHash:packs[current].hash,episodeIds:x.episodes,files,shokoPreview:'exact',correspondence:{files:files.map(f=>({...f,state:'likely'}))}}),
 loadDetail:async()=>({state:'details',complete:true,total:6,anidbId:42,kind:'series',title:'Example',restricted:false,airDate:'2016-04-05',endDate:'2016-06-28',episodes:x.episodes.map((id,n)=>({id,number:n+1,type:'Episode'}))}),
 readPublicCoverage:async request=>{const ids=request.episodeIds.filter(id=>publicIds.includes(id));return{verifiedTargets:ids.length,targetCount:request.episodeIds.length,availableEpisodeIds:ids}} ,readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
 readEvidence:async({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:clock,importFence:{state:'target_rechecked',anidbId:42,episodeIds,beforeObservedAtMs:clock-1,afterObservedAtMs:clock},shoko:{state:'unimported_targets',anidbId:42,episodeIds},plex:{state:true?'ok':'healthy_unconfirmed',complete:true,probeCoverage:'health_only',sourceVerified:true,libraryIds:[102],parts:[]}}),now:()=>clock});
 const claim={requestId:x.id,qbittorrent:{baseUrl:'http://qb/',sessionId:'synthetic'},fetchImpl:qbFetch,providerFetchImpl:provider};
 const initial=await stages.processRequest(claim);console.log(JSON.stringify({case:'season/'+mode,initial,attempt:x.acquisitions.getAttempt(1),versionCalls,queries}));
 if(mode==='fresh_B'){assert.equal(initial.state,'stopped_observed',JSON.stringify(initial));}
 else {assert.equal(initial.reason,'provider_unavailable',JSON.stringify(initial));assert.equal(x.acquisitions.getAttempt(1).status,'reserved');assert.equal(adds,0);current=mode==='keep_A'?'A':'B';}
 if(mode==='ambiguous'){outage=false;current='A';const sent=await stages.processRequest(claim);assert.equal(x.acquisitions.getAttempt(1).status,'dispatch_unknown',JSON.stringify(sent));assert.equal(adds,1);current='B';}
 publicIds=[1001,1002];let last=initial;
 if(mode==='returning_A'){outage=true;last=await stages.processRequest(claim);assert.equal(last.reason,'provider_unavailable',JSON.stringify(last));assert.equal(x.acquisitions.getAttempt(2).status,'reserved');current='A';}
 if(mode!=='fresh_B')for(let n=0;n<16;n++){clock++;last=await stages.processRequest(claim);if(['keep_A','strict_replace','replace_same_hash','replace_new_hash','returning_A'].includes(mode)&&last.state==='stopped_observed')break;if(last.state==='stopped_observed')break;if(mode==='ambiguous'){assert.equal(last.state,'held');assert.equal(x.acquisitions.getAttempt(1).status,'dispatch_unknown');}}
 if(['keep_A','fresh_B','strict_replace','replace_same_hash','replace_new_hash','returning_A','public_same_hash','public_new_hash'].includes(mode)){assert.equal(last.state==='stopped_observed'||last.reason==='target_busy',true,JSON.stringify(last));const a=x.db.prepare("SELECT id FROM acquisition_attempts WHERE status='torrent_observed'").get();assert.ok(a);const started=await stages.processStart({attemptId:a.id,qbittorrent:claim.qbittorrent,fetchImpl:qbFetch});assert.equal(started.sendNow,true,JSON.stringify(started));await stages.processStart({attemptId:a.id,qbittorrent:claim.qbittorrent,fetchImpl:qbFetch});assert.equal(adds,1);assert.equal(starts,1);}
 else {assert.equal(starts,0);assert.equal(adds,mode==='ambiguous'?1:0);}
 console.log(JSON.stringify({case:'season/'+mode,last,adds,starts,versionCalls,queries}));
});
for(const withOld of [true,false])test(`five independently eligible episode replacements old reservation=${withOld}`,async t=>{
 const x=await fixture(t);const ids=x.episodes.slice(1);if(withOld)assert.equal(x.reserve('withdrawn',ids).state,'reserved');const outcomes=[];
 for(const id of ids){const r=x.reserve('single-'+id,[id]);outcomes.push(r);assert.equal(r.state,'reserved',JSON.stringify(r));}
 assert.equal(x.db.prepare('SELECT count(*) n FROM acquisition_target_claims WHERE active=1').get().n,5);console.log(JSON.stringify({case:'five-independent/'+withOld,outcomes}));
});

for(const mode of ['proven','unproven','tampered_chain','wrong_universe','changed_choice'])test('legacy subset disposition '+mode,async t=>{
 const x=await fixture(t,{episodes:[1001,1002,1003]});const chosen=[1001,1002],hash='a'.repeat(40),selection={candidate:x.c('A'),preview:{state:'preflight',requestId:x.id,anidbId:42,torrentHash:hash,episodeIds:chosen,files:x.files(chosen)}};
 assert.equal(x.requests.updateReleaseControl(x.id,0,{mode:'manual',phase:'chosen',selection},2).state,'updated');
 const a=x.reserve('A',mode==='unproven'?[1002]:chosen,'strict',hash,mode==='unproven'?[1001]:[]);assert.equal(a.state,'reserved');
 x.acquisitions.recordTorrentSelection({attemptId:a.attemptId,hash,files:x.files(chosen),excludedFileNames:mode==='unproven'?[x.files([1001])[0].name]:[],nowMs:200});
 x.acquisitions.beginDispatch({attemptId:a.attemptId,nowMs:201});x.acquisitions.recordTorrent({attemptId:a.attemptId,hash,nowMs:202});
 if(mode!=='unproven')assert.equal(x.acquisitions.reviseUnstartedSelection({attemptId:a.attemptId,hash,expectedPlan:x.files(chosen),availableEpisodeIds:[1001],checkedMs:203,nowMs:203}).state,'selection_revised');
 x.db.exec('DELETE FROM acquisition_release_choices');
 if(mode==='wrong_universe')x.db.exec('DELETE FROM acquisition_torrent_selections');
 if(mode==='changed_choice'){const c=x.requests.getReleaseControl(x.id,204);c.selection.preview.files[0].size++;x.db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify(c),x.id);}
 if(mode==='tampered_chain')x.db.exec("UPDATE acquisition_selection_revisions SET previous_plan_json='[]'");
 const input={requestId:x.id,candidate:selection.candidate,episodeIds:chosen,files:selection.preview.files,torrentHash:hash,revision:1};
 const result=x.acquisitions.getObservedReleaseChoice(input);
 if(mode==='proven'){assert.equal(result?.torrentHash,hash);assert.deepEqual(result.files,selection.preview.files);assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_release_choices').get().n,1);}
 else assert.equal(result?.reason,'legacy_release_choice_reselection_required');
});

for(const started of [false,true])test('delete retains complete replacement history only when started='+started,async t=>{
 const x=await fixture(t,{account:true});const a=x.reserve('A'),b=x.reserve('B');assert.equal(b.state,'reserved');
 for(const id of [a.attemptId,b.attemptId])x.db.prepare('INSERT INTO acquisition_release_choices VALUES (?,?,?)').run(id,1,'{}');
 if(started){x.acquisitions.beginDispatch({attemptId:b.attemptId,nowMs:201});x.acquisitions.recordTorrent({attemptId:b.attemptId,hash:'a'.repeat(40),nowMs:202});x.acquisitions.beginStart({attemptId:b.attemptId,hash:'a'.repeat(40),manifestDigest:'b'.repeat(64),nowMs:203});}
 x.accounts.setDisabled({adminUserId:x.owner.id,userId:x.member.id,disabled:true});
 assert.equal(deleteAccount(x.dbPath,{adminUserId:x.owner.id,userId:x.member.id}).state,'deleted');
 assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_attempts').get().n,started?2:0);
 assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_release_choices').get().n,started?2:0);
 assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_unsent_replacements').get().n,started?1:0);
 assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
test('legacy subset explicit reselection submits and starts remaining episode exactly once',async t=>{
 let queue;t.after(()=>queue?.close());const x=await fixture(t,{episodes:[1001,1002]});queue=openAcquisitionRequestQueue(x.dbPath);
 const pack=ids=>{const files=x.files(ids),info=bencode({files:files.map(f=>({length:f.size,path:[f.name]})),name:'Example','piece length':16384,pieces:Buffer.alloc(20,97)});return{files,hash:createHash('sha1').update(info).digest('hex'),bytes:Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')])}};
 const old=pack(x.episodes),fresh=pack([1001]);const choice=(guid,p)=>({candidate:{...x.c(guid),indexerId:3},preview:{state:'preflight',requestId:x.id,anidbId:42,torrentHash:p.hash,episodeIds:p.files.flatMap(f=>f.episodeIds),files:p.files}});
 const selected=choice('old',old);assert.equal(x.requests.updateReleaseControl(x.id,0,{mode:'manual',phase:'chosen',selection:selected},2).state,'updated');
 const a=x.acquisitions.reserve({requestId:x.id,candidate:selected.candidate,episodeIds:[1002],preparedHash:old.hash,plannedFiles:x.files([1002]),availableEpisodeIds:[1001],nowMs:200});assert.equal(a.state,'reserved');
 x.acquisitions.bindPreparedTorrent({attemptId:a.attemptId,candidate:selected.candidate,hash:old.hash,nowMs:200});x.acquisitions.recordFilePlan({attemptId:a.attemptId,hash:old.hash,plannedFiles:x.files([1002]),nowMs:200});x.acquisitions.beginDispatch({attemptId:a.attemptId,nowMs:201});x.acquisitions.recordTorrent({attemptId:a.attemptId,hash:old.hash,nowMs:202});x.db.exec('DELETE FROM acquisition_release_choices');
 let added=false,adds=0,starts=0,clock=300;
 const qb=async url=>{const endpoint=new URL(url).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/add')){added=true;adds++;return new Response('Ok.')}if(endpoint.endsWith('/start')){starts++;return new Response('')}if(endpoint.endsWith('/info'))return Response.json(added?[{hash:fresh.hash,category:'negev',save_path:'/Downloads/negev/'+fresh.hash,state:'stoppedDL',progress:0,downloaded:0,amount_left:1000,auto_tmm:false,force_start:false}]:[]);if(endpoint.endsWith('/files'))return Response.json(fresh.files.map((f,index)=>({...f,index,priority:1,progress:0})));if(endpoint.endsWith('/properties'))return Response.json({save_path:'/Downloads/negev/'+fresh.hash,download_path:''});throw Error(endpoint)};
 const stages=createAcquisitionStageProcessors({...options([]),requests:x.requests,acquisitions:x.acquisitions,handoffs:x.handoffs,firstTimePolicy:'strict',prowlarr:{...options([]).prowlarr,indexerIds:[3]},readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
 previewCandidate:async()=>({...choice('fresh',fresh).preview,shokoPreview:'exact',correspondence:{files:fresh.files.map(f=>({...f,state:'likely'}))}}),
 loadDetail:async()=>({state:'details',complete:true,total:2,anidbId:42,kind:'series',title:'Example',restricted:false,episodes:x.episodes.map((id,n)=>({id,number:n+1,type:'Episode'}))}),readPublicCoverage:async request=>({verifiedTargets:0,targetCount:request.episodeIds.length,availableEpisodeIds:[]}),
 readEvidence:async({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:clock,importFence:{state:'target_rechecked',anidbId:42,episodeIds,beforeObservedAtMs:clock-1,afterObservedAtMs:clock},shoko:{state:'unimported_targets',anidbId:42,episodeIds},plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]}}),now:()=>clock});
 const claim={requestId:x.id,qbittorrent:{baseUrl:'http://qb/',sessionId:'synthetic'},fetchImpl:qb,providerFetchImpl:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...choice('fresh',fresh).candidate,protocol:'torrent',downloadUrl:'http://prowlarr:9696/3/download?apikey=synthetic&link=abc123&file=Example'}]):new Response(fresh.bytes,{headers:{'content-type':'application/x-bittorrent'}})};
 const held=await stages.processRequest(claim);assert.equal(held.reason,'legacy_release_choice_reselection_required');assert.equal(adds,0);
 const q=queue.claimNext({nowMs:clock,priorityRequestId:x.id});assert.equal(q.state,'claimed');assert.equal(queue.recordResult({requestId:x.id,pass:q.pass,state:'held',reason:held.reason,checkedMs:clock}).state,'recorded');assert.equal(x.acquisitions.needsLegacyReleaseReselection(x.id),true);
 assert.equal(x.requests.updateReleaseControl(x.id,1,{mode:'manual',phase:'chosen',selection:choice('fresh',fresh)},clock).state,'updated');assert.equal(x.acquisitions.needsLegacyReleaseReselection(x.id),false);
 const result=await stages.processRequest(claim);assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.equal(x.acquisitions.getAttempt(a.attemptId).status,'torrent_observed');assert.deepEqual(x.acquisitions.getAttempt(a.attemptId).episodeIds,[1002]);assert.deepEqual(x.acquisitions.getAttempt(result.attemptId).episodeIds,[1001]);
 const start=await stages.processStart({attemptId:result.attemptId,qbittorrent:claim.qbittorrent,fetchImpl:qb});assert.equal(start.sendNow,true,JSON.stringify(start));await stages.processStart({attemptId:result.attemptId,qbittorrent:claim.qbittorrent,fetchImpl:qb});await stages.processRequest(claim);assert.equal(adds,1);assert.equal(starts,1);
});

for(const endpoint of ['attempt_id','replacement_attempt_id'])test('delete preserves externally retained replacement endpoint '+endpoint,async t=>{
 const x=await fixture(t,{account:true});const a=x.reserve('A');
 const ownerRequest=x.requests.submit({requesterId:x.owner.id,requestKey:'owner-extra',nowMs:1,intent:{state:'ready',anidbId:43,kind:'series',episodeIds:[2001],monitorFuture:false}}).requestId;
 const other=x.acquisitions.reserve({requestId:ownerRequest,candidate:x.c('other-title'),episodeIds:[2001],nowMs:200});assert.equal(other.state,'reserved');
 const first=endpoint==='attempt_id'?a.attemptId:other.attemptId,second=endpoint==='attempt_id'?other.attemptId:a.attemptId;
 x.db.prepare('INSERT INTO acquisition_unsent_replacements VALUES (?,?,?,?)').run(first,second,'a'.repeat(40),200);
 x.accounts.setDisabled({adminUserId:x.owner.id,userId:x.member.id,disabled:true});
 assert.equal(deleteAccount(x.dbPath,{adminUserId:x.owner.id,userId:x.member.id}).state,'deleted');
 assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_attempts').get().n,2);assert.equal(x.db.prepare('SELECT COUNT(*) n FROM acquisition_unsent_replacements').get().n,1);assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

const testOrigin = 'http://localhost:3000';
const startedHash = '1'.repeat(40);
const unsentHash = '2'.repeat(40);
const startedBonus = { name: 'Started Bonus.mkv', size: 500, anidbId: 43,
  episodeIds: [2001], kind: 'ova', evidence: 'shoko_filename_prediction' };
const unsentBonus = { ...startedBonus, name: 'Unsent Bonus.mkv', episodeIds: [2002] };

async function accountDeleteRoute(t, x) {
  const app = await buildUserApp({ accounts: x.accounts, sessionKey: randomBytes(32),
    publicOrigin: testOrigin, secureCookies: false, submitRequest: async () => null,
    readRequest: () => null, deleteAccount: input => deleteAccount(x.dbPath, input) });
  t.after(() => app.close());
  const login = await app.inject({ method: 'POST', url: '/api/login', headers: { origin: testOrigin },
    payload: { username: 'Owner', password: 'long-owner-passphrase' } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = login.headers['set-cookie'].split(';')[0];
  const session = await app.inject({ url: '/api/session', headers: { cookie } });
  return async () => {
    const disabled = x.accounts.setDisabled({ adminUserId: x.owner.id,
      userId: x.member.id, disabled: true });
    assert.equal(disabled.state, 'updated');
    return app.inject({ method: 'POST', url: '/api/admin/users/' + x.member.id + '/delete',
      headers: { cookie: session.headers['set-cookie']?.split(';')[0] ?? cookie,
        origin: testOrigin, 'x-negev-csrf': session.json().csrfToken }, payload: {} });
  };
}

function startFirstEpisode(x, episodeId = 1001) {
  const { state, attemptId } = x.reserve('first-episode', [episodeId], 'strict', startedHash);
  assert.equal(state, 'reserved');
  assert.equal(x.acquisitions.recordBonusPlan({ attemptId, hash: startedHash,
    files: [startedBonus], nowMs: 200 }).state, 'planned');
  assert.equal(x.acquisitions.beginDispatch({ attemptId, nowMs: 201 }).sendNow, true);
  assert.equal(x.acquisitions.recordTorrent({ attemptId, hash: startedHash, nowMs: 202 })
    .state, 'torrent_observed');
  assert.equal(x.acquisitions.beginStart({ attemptId, hash: startedHash,
    manifestDigest: 'c'.repeat(64), nowMs: 203 }).sendNow, true);
  return attemptId;
}

function activeClaims(x) {
  return {
    regular: x.db.prepare('SELECT attempt_id,episode_id FROM acquisition_target_claims WHERE active=1 ORDER BY episode_id')
      .all().map(row => [row.attempt_id, row.episode_id]),
    bonus: x.db.prepare('SELECT attempt_id,episode_id FROM acquisition_bonus_files WHERE active=1 ORDER BY episode_id')
      .all().map(row => [row.attempt_id, row.episode_id]),
  };
}

async function historicalAccountDeletionApis(t) {
  const { materializeHistoricalCode } = await import('../tools/historical-code.mjs');
  const historical = await mkdtemp(path.join(tmpdir(), 'negev-v347-delete-'));
  t.after(() => rm(historical, { recursive: true, force: true }));
  await materializeHistoricalCode({ repo: process.cwd(), output: historical, tag: 'v0.0.347',
    roots: ['src/auth/delete-account.mjs', 'src/acquisition/acquisition-ledger.mjs'] });
  const load = name => import(pathToFileURL(path.join(historical, name)));
  return {
    oldDelete: (await load('src/auth/delete-account.mjs')).deleteAccount,
    openOld: (await load('src/acquisition/acquisition-ledger.mjs')).openAcquisitionLedger,
  };
}

for (const ownerState of ['absent', 'absent after v350 allocation', 'reused']) {
  test(`upgrades a v331 reserved-only deletion with an owner ID that is ${ownerState}`, async t => {
    const reusedOwner = ownerState === 'reused';
    const { materializeHistoricalCode } = await import('../tools/historical-code.mjs');
    const directory = await mkdtemp(path.join(tmpdir(), 'negev-v331-delete-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const dbPath = path.join(directory, 'state.sqlite');
    const output = path.join(directory, 'historical');
    const modules = ['src/auth/account-ledger.mjs', 'src/auth/delete-account.mjs',
      'src/requests/request-ledger.mjs', 'src/acquisition/acquisition-ledger.mjs'];
    await materializeHistoricalCode({ repo: process.cwd(), output, tag: 'v0.0.331', roots: modules });
    const [oldAuth, oldDeletion, oldRequest, oldAcquisition] = await Promise.all(
      modules.map(name => import(pathToFileURL(path.join(output, name)))));
    let now = 100;
    const accounts = oldAuth.openAccountLedger(dbPath, { now: () => now });
    const requests = oldRequest.openRequestLedger(dbPath);
    const acquisitions = oldAcquisition.openAcquisitionLedger(dbPath);
    const candidate = { indexerId: 7, guid: 'legacy-reserved' };
    const hash = 'a'.repeat(40);
    const intent = { state: 'ready', anidbId: 42, kind: 'series', title: 'Example',
      episodeIds: [1001], monitorFuture: false };
    let owner, former, replacement, requestId, attemptId, dispatchedId, inconsistentId;
    try {
      owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
      const invite = accounts.createInvite({ adminUserId: owner.id, expiresMs: 900_000 });
      former = await accounts.registerInvite({ code: invite.code, username: 'Former',
        password: 'long-former-passphrase' });
      requestId = requests.submit({ requesterId: former.id, requestKey: 'former',
        intent, nowMs: 110 }).requestId;
      const reserved = acquisitions.reserve({ requestId, candidate, episodeIds: [1001], nowMs: 120 });
      assert.equal(reserved.state, 'reserved');
      attemptId = reserved.attemptId;
      assert.equal(acquisitions.bindPreparedTorrent({ attemptId, candidate,
        hash, nowMs: 121 }).state, 'prepared');
      assert.equal(acquisitions.getStart(attemptId), null);
      const dispatched = requests.submit({ requesterId: former.id, requestKey: 'unsettled',
        intent: { ...intent, episodeIds: [1002] }, nowMs: 111 });
      const otherCandidate = { indexerId: 7, guid: 'legacy-unsettled' };
      dispatchedId = acquisitions.reserve({ requestId: dispatched.requestId, candidate: otherCandidate,
        episodeIds: [1002], nowMs: 120 }).attemptId;
      assert.equal(acquisitions.bindPreparedTorrent({ attemptId: dispatchedId, candidate: otherCandidate,
        hash: 'b'.repeat(40), nowMs: 121 }).state, 'prepared');
      assert.equal(acquisitions.beginDispatch({ attemptId: dispatchedId, nowMs: 122 }).sendNow, true);
      const inconsistent = requests.submit({ requesterId: former.id, requestKey: 'inconsistent',
        intent: { ...intent, episodeIds: [1003] }, nowMs: 111 });
      const third = acquisitions.reserve({ requestId: inconsistent.requestId,
        candidate: { indexerId: 7, guid: 'legacy-inconsistent' }, episodeIds: [1003], nowMs: 120 });
      assert.equal(third.state, 'reserved');
      inconsistentId = third.attemptId;
      const deletion = { adminUserId: owner.id, userId: former.id };
      assert.equal(accounts.setDisabled({ ...deletion, disabled: true }).state, 'updated');
      assert.equal(oldDeletion.deleteAccount(dbPath, deletion).keptStartedRequests, 3);
      assert.equal(requests.getRequest(requestId).watchClosed, true);
      if (reusedOwner) {
        now = 150;
        const newInvite = accounts.createInvite({ adminUserId: owner.id, expiresMs: 900_000 });
        replacement = await accounts.registerInvite({ code: newInvite.code, username: 'Replacement',
          password: 'long-replacement-passphrase' });
        assert.equal(replacement.id, former.id);
      }
    } finally { acquisitions.close(); requests.close(); accounts.close(); }

    const db = new DatabaseSync(dbPath);
    try {
      const active = (id = attemptId) => db.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(id).active;
      assert.equal(active(), 1);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='durable_id_counters'").get(), undefined);
      // A damaged or imported target link cannot establish the same proof.
      db.prepare('UPDATE acquisition_target_claims SET episode_id=1004 WHERE attempt_id=?').run(inconsistentId);
      if (ownerState === 'absent after v350 allocation') {
        const intermediate = path.join(directory, 'v350');
        const roots = ['src/auth/account-ledger.mjs', 'src/acquisition/acquisition-ledger.mjs'];
        await materializeHistoricalCode({ repo: process.cwd(), output: intermediate, tag: 'v0.0.350', roots });
        const [auth350, acquisition350] = await Promise.all(
          roots.map(name => import(pathToFileURL(path.join(intermediate, name)))));
        const accounts350 = auth350.openAccountLedger(dbPath, { now: () => 160 });
        try {
          const { code } = accounts350.createInvite({ adminUserId: owner.id, expiresMs: 900_000 });
          const member = await accounts350.registerInvite({ code, username: 'NewMember',
            password: 'long-new-member-passphrase' });
          assert.ok(member.id > former.id);
          assert.ok(db.prepare("SELECT last_id FROM durable_id_counters WHERE table_name='users'")
            .get().last_id >= former.id);
          const ledger350 = acquisition350.openAcquisitionLedger(dbPath);
          try { assert.equal(active(), 1); } finally { ledger350.close(); }
        } finally { accounts350.close(); }
      }
      const upgradedRequests = openRequestLedger(dbPath);
      const upgraded = openAcquisitionLedger(dbPath);
      try {
        const receipt = (id = attemptId) => db.prepare(`SELECT released_ms FROM acquisition_account_deletion_releases
          JOIN acquisition_releases USING(attempt_id) WHERE attempt_id=?`).get(id);
        assert.equal(active(dispatchedId), 1);
        assert.equal(receipt(dispatchedId), undefined);
        assert.equal(active(inconsistentId), 1);
        assert.equal(receipt(inconsistentId), undefined);
        if (reusedOwner) {
          assert.equal(active(), 1);
          assert.equal(receipt(), undefined);
          const history = upgradedRequests.listRequests({ requesterId: replacement.id, view: 'history' });
          assert.deepEqual(history.items, []);
          const adminHistory = upgradedRequests.listRequests({ requesterId: owner.id, view: 'history', scope: 'all' });
          const earlierOwner = adminHistory.items.find(item => item.id === requestId);
          assert.equal(earlierOwner.requesterId, null);
          assert.equal(earlierOwner.ownershipUncertain, true);
          assert.deepEqual(upgraded.beginDispatch({ attemptId, nowMs: 201, restricted: false }),
            { state: 'held', reason: 'account_access_changed' });
          assert.deepEqual(upgradedRequests.submit({ requesterId: replacement.id, requestKey: 'former',
            intent, nowMs: 200 }), { state: 'held', reason: 'idempotency_key_conflict' });
          const accountLedger = openAccountLedger(dbPath, { now: () => 210 });
          const app = await buildUserApp({ accounts: accountLedger, sessionKey: randomBytes(32),
            publicOrigin: testOrigin, secureCookies: false, submitRequest: async () => null,
            readRequest: id => upgradedRequests.getRequest(id),
            listRequests: input => upgradedRequests.listRequests(input),
            cancelRequest: input => upgradedRequests.cancelRequest(input),
            deleteAccount: input => deleteAccount(dbPath, input),
          });
          try {
            const headersFor = async (username, password) => {
              const login = await app.inject({ method: 'POST', url: '/api/login',
                headers: { origin: testOrigin }, payload: { username, password } });
              assert.equal(login.statusCode, 200, login.body);
              const cookie = login.headers['set-cookie'].split(';')[0];
              const session = await app.inject({ url: '/api/session', headers: { cookie } });
              return { origin: testOrigin, cookie: session.headers['set-cookie']?.split(';')[0] ?? cookie,
                'x-negev-csrf': session.json().csrfToken };
            };
            const replacementHeaders = await headersFor('Replacement', 'long-replacement-passphrase');
            const mine = await app.inject({ url: '/api/requests?view=history', headers: replacementHeaders });
            assert.equal(mine.statusCode, 200, mine.body);
            assert.deepEqual(mine.json().items, []);
            const olderUrl = `/api/requests/${requestId}`;
            assert.equal((await app.inject({ url: olderUrl, headers: replacementHeaders })).statusCode, 404);
            const adminHeaders = await headersFor('Owner', 'long-owner-passphrase');
            const older = await app.inject({ url: olderUrl, headers: adminHeaders });
            assert.equal(older.statusCode, 200, older.body);
            assert.equal(older.json().ownershipUncertain, true);
            assert.equal((await app.inject({ method: 'POST', url: `${olderUrl}/cancel`,
              headers: adminHeaders, payload: {} })).statusCode, 404);
            accountLedger.setDisabled({ adminUserId: owner.id, userId: replacement.id, disabled: true });
            const deleteResponse = await app.inject({ method: 'POST', url: `/api/admin/users/${replacement.id}/delete`,
              headers: adminHeaders, payload: {} });
            assert.equal(deleteResponse.statusCode, 409, deleteResponse.body);
            assert.equal(deleteResponse.json().reason, 'request_ownership_uncertain');
            assert.equal(active(), 1);
            assert.equal(receipt(), undefined);
          } finally { await app.close(); accountLedger.close(); }
        } else {
          assert.equal(active(), 0);
          const originalReceipt = receipt();
          assert.ok(originalReceipt);
          const restarted = openAcquisitionLedger(dbPath);
          try {
            assert.deepEqual(receipt(), originalReceipt);
            const next = upgradedRequests.submit({ requesterId: owner.id, requestKey: 'available',
              intent, nowMs: 200 });
            const reserve = restarted.reserve({ requestId: next.requestId, candidate,
              episodeIds: [1001], nowMs: 201, restricted: false });
            assert.equal(reserve.state, 'reserved', JSON.stringify(reserve));
            assert.notEqual(reserve.attemptId, attemptId);
            assert.equal(restarted.bindPreparedTorrent({ attemptId: reserve.attemptId, candidate,
              hash, nowMs: 202 }).state, 'prepared');
          } finally { restarted.close(); }
        }
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { upgraded.close(); upgradedRequests.close(); }
    } finally { db.close(); }
  });
}

test('upgrading a v347 deletion releases stranded unsent regular, bonus and hash claims once', async t => {
  const { oldDelete, openOld } = await historicalAccountDeletionApis(t);
  const x = await fixture(t, { account: true, episodes: [1001, 1002], openAcquisitions: openOld });
  const started = startFirstEpisode(x);
  const first = x.reserve('old-unsent', [1002], 'strict', unsentHash);
  const { state, attemptId } = x.reserve('retained-unsent', [1002], 'strict', unsentHash);
  assert.equal(first.state, 'reserved');
  assert.equal(state, 'reserved');
  assert.equal(x.acquisitions.recordBonusPlan({ attemptId, hash: unsentHash, files: [unsentBonus],
    nowMs: 200 }).state, 'planned');
  const start = x.acquisitions.getStart(started);
  const links = () => x.db.prepare('SELECT * FROM acquisition_unsent_replacements ORDER BY attempt_id').all();
  const history = links();
  assert.equal(history.length, 1);

  const owner = { adminUserId: x.owner.id, userId: x.member.id };
  assert.equal(x.accounts.setDisabled({ ...owner, disabled: true }).state, 'updated');
  assert.equal(oldDelete(x.dbPath, owner).state, 'deleted');
  assert.equal(x.requests.getRequest(x.id).watchClosed, true);
  assert.equal(x.db.prepare('SELECT 1 FROM users WHERE id=?').get(x.member.id), undefined);
  assert.deepEqual(activeClaims(x), {
    regular: [[started, 1001], [attemptId, 1002]], bonus: [[started, 2001], [attemptId, 2002]],
  }, 'the legacy deletion leaves both unsent claims active');
  x.closeAcquisitions();

  const receipt = () => x.db.prepare(`SELECT released_ms FROM acquisition_releases
    JOIN acquisition_account_deletion_releases USING(attempt_id) WHERE attempt_id=?`).get(attemptId);
  const upgraded = openAcquisitionLedger(x.dbPath);
  let firstReceipt;
  try {
    assert.deepEqual(activeClaims(x), { regular: [[started, 1001]], bonus: [[started, 2001]] });
    firstReceipt = receipt();
    assert.ok(firstReceipt);
    assert.deepEqual(upgraded.getStart(started), start);
    assert.deepEqual(upgraded.getFilePlan(started), x.files([1001]));
    assert.deepEqual(links(), history);
  } finally { upgraded.close(); }

  const reopened = openAcquisitionLedger(x.dbPath);
  try {
    assert.deepEqual(receipt(), firstReceipt);
    assert.deepEqual(activeClaims(x), { regular: [[started, 1001]], bonus: [[started, 2001]] });
    const request = x.requests.submit({ requesterId: x.owner.id, requestKey: 'repair-remaining',
      nowMs: 300, intent: { state: 'ready', anidbId: 42, kind: 'series',
        episodeIds: [1002], monitorFuture: false } });
    const candidate = x.c('retained-unsent');
    const next = reopened.reserve({ requestId: request.requestId, candidate, episodeIds: [1002],
      preparedHash: unsentHash, plannedFiles: x.files([1002]),
      evidencePolicy: 'first_time_permissive', nowMs: 301 });
    assert.equal(next.state, 'reserved', JSON.stringify(next));
    assert.ok(next.attemptId > attemptId);
    assert.equal(reopened.bindPreparedTorrent({ attemptId: next.attemptId, candidate,
      hash: unsentHash, nowMs: 301 }).state, 'prepared');
    assert.equal(reopened.recordFilePlan({ attemptId: next.attemptId, hash: unsentHash,
      plannedFiles: x.files([1002]), nowMs: 301 }).state, 'planned');
    assert.deepEqual(reopened.recordBonusPlan({ attemptId: next.attemptId, hash: unsentHash,
      files: [unsentBonus], nowMs: 301 }).files, [unsentBonus]);
    assert.deepEqual(reopened.beginDispatch({ attemptId, nowMs: 302 }),
      { state: 'held', reason: 'candidate_released' });
    assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { reopened.close(); }
});

test('upgrading a v347 deletion respects a retained cross-account replacement chain', async t => {
  const { oldDelete, openOld } = await historicalAccountDeletionApis(t);
  const x = await fixture(t, { account: true, episodes: [1001], openAcquisitions: openOld });
  function reserveAdditional(owner, requestKey, episodeId) {
    const { requestId } = x.requests.submit({ requesterId: owner.id, requestKey, nowMs: 190,
      intent: { state: 'ready', anidbId: 42, kind: 'series', episodeIds: [episodeId], monitorFuture: false } });
    const result = x.acquisitions.reserve({ requestId, candidate: x.c(requestKey),
      episodeIds: [episodeId], nowMs: 200 });
    assert.equal(result.state, 'reserved');
    return result.attemptId;
  }
  const original = x.reserve('orphan-original', [1001]);
  assert.equal(original.state, 'reserved');
  const bridge = reserveAdditional(x.member, 'orphan-bridge', 1002);
  const other = reserveAdditional(x.owner, 'living-endpoint', 1003);
  // This imported journal cannot be produced by today's same-request
  // reservation path. The v347 deletion explicitly retains such links.
  const link = x.db.prepare('INSERT INTO acquisition_unsent_replacements VALUES (?,?,?,?)');
  link.run(original.attemptId, bridge, 'a'.repeat(40), 200);
  link.run(other, bridge, 'a'.repeat(40), 200);
  const history = () => x.db.prepare('SELECT * FROM acquisition_unsent_replacements ORDER BY attempt_id').all();
  const before = history();
  const owner = { adminUserId: x.owner.id, userId: x.member.id };
  assert.equal(x.accounts.setDisabled({ ...owner, disabled: true }).state, 'updated');
  assert.equal(oldDelete(x.dbPath, owner).keptStartedRequests, 2);
  assert.deepEqual(activeClaims(x).regular, [[original.attemptId, 1001], [bridge, 1002], [other, 1003]]);
  x.closeAcquisitions();
  const reopened = openAcquisitionLedger(x.dbPath);
  try {
    assert.deepEqual(activeClaims(x).regular, [[other, 1003]]);
    assert.deepEqual(history(), before);
    assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { reopened.close(); }
});

test('startup repair preserves living, unsettled, and unrelated historical claims', async t => {
  const x = await fixture(t, { account: true, episodes: [1001, 1002, 1003, 1004, 1005] });
  const reservations = [
    x.reserve('disabled-owner', [1001], 'strict', '3'.repeat(40)),
    x.reserve('pending-dispatch', [1002], 'strict', '4'.repeat(40)),
    x.reserve('external-receipt', [1003], 'strict', '5'.repeat(40)),
    x.reserve('unrelated-historical-owner', [1004], 'strict', '6'.repeat(40)),
  ];
  for (const result of reservations) assert.equal(result.state, 'reserved');
  const [living, pending, external, unrelated] = reservations.map(result => result.attemptId);
  const started = startFirstEpisode(x, 1005);
  assert.equal(x.acquisitions.beginDispatch({ attemptId: pending, nowMs: 201 }).sendNow, true);
  x.db.prepare(`INSERT INTO recognition_recoveries
    (attempt_id,file_id,status,first_seen_ms,updated_ms) VALUES (?,1,'observed',201,201)`).run(external);
  // Create a synthetic absent-owner control. A real deletion refuses these
  // unsettled attempts. The migration must also refuse to release them.
  const orphan = x.requests.submit({ requesterId: 199, requestKey: 'orphan-control', nowMs: 200,
    intent: { state: 'ready', anidbId: 42, kind: 'series', episodeIds: [1002, 1003, 1005],
      monitorFuture: false } });
  const imported = x.requests.submit({ requesterId: 198, requestKey: 'diagnostic-control', nowMs: 201,
    intent: { state: 'ready', anidbId: 42, kind: 'series', episodeIds: [1004], monitorFuture: false } });
  x.db.prepare('UPDATE requests SET watch_closed=1 WHERE id IN (?,?,?)')
    .run(x.id, orphan.requestId, imported.requestId);
  x.db.prepare('UPDATE acquisition_attempts SET request_id=? WHERE id IN (?,?,?)')
    .run(orphan.requestId, pending, external, started);
  x.db.prepare('UPDATE acquisition_attempts SET request_id=? WHERE id=?').run(imported.requestId, unrelated);
  // A later allocation records the missing requester IDs even when they came
  // from a standalone database. A high ID floor alone does not prove deletion.
  const { code } = x.accounts.createInvite({ adminUserId: x.owner.id, expiresMs: 900_000 });
  const laterUser = await x.accounts.registerInvite({ code, username: 'Later',
    password: 'later-member-passphrase' });
  assert.ok(laterUser.id > 199);
  assert.equal(x.accounts.setDisabled({ adminUserId: x.owner.id, userId: x.member.id,
    disabled: true }).state, 'updated');
  x.closeAcquisitions();
  const reopened = openAcquisitionLedger(x.dbPath);
  try {
    assert.deepEqual(activeClaims(x).regular,
      [[living, 1001], [pending, 1002], [external, 1003], [unrelated, 1004], [started, 1005]]);
    assert.deepEqual(x.db.prepare('SELECT * FROM acquisition_account_deletion_releases').all(), []);
  } finally { reopened.close(); }
});

for (const nextCandidate of ['same prepared release', 'different eligible release']) {
  test('HTTP deletion releases unsent regular, bonus and hash claims beside a start for a ' + nextCandidate, async t => {
    const x = await fixture(t, { account: true, episodes: [1001, 1002] });
    const remove = await accountDeleteRoute(t, x);
    const started = startFirstEpisode(x);
    const { code } = x.accounts.createInvite({ adminUserId: x.owner.id, expiresMs: 900_000 });
    const nextMember = await x.accounts.registerInvite({ code, username: 'NextMember',
      password: 'second-member-passphrase' });
    const first = x.reserve('original-unsent', [1002], 'strict', unsentHash);
    const second = x.reserve('middle-unsent', [1002], 'strict', unsentHash);
    const current = x.reserve('current-unsent', [1002], 'strict', unsentHash);
    for (const result of [first, second, current]) assert.equal(result.state, 'reserved');
    const attemptId = current.attemptId;
    const bonusPlan = x.acquisitions.recordBonusPlan({ attemptId, hash: unsentHash,
      files: [unsentBonus], nowMs: 200 });
    assert.deepEqual(bonusPlan.files, [unsentBonus]);
    const links = () => x.db.prepare('SELECT * FROM acquisition_unsent_replacements ORDER BY attempt_id').all();
    const history = links();
    assert.deepEqual(history.map(row => [row.attempt_id, row.replacement_attempt_id]),
      [[first.attemptId, second.attemptId], [second.attemptId, attemptId]]);
    assert.deepEqual(activeClaims(x), {
      regular: [[started, 1001], [attemptId, 1002]], bonus: [[started, 2001], [attemptId, 2002]],
    });
    const startReceipt = x.acquisitions.getStart(started);
    const response = await remove();
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(x.requests.getRequest(x.id).watchClosed, true);
    assert.equal(x.db.prepare('SELECT 1 FROM users WHERE id=?').get(x.member.id), undefined);
    assert.deepEqual(x.acquisitions.getStart(started), startReceipt);
    assert.deepEqual(x.acquisitions.getFilePlan(started), x.files([1001]));
    assert.deepEqual(links(), history);
    assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);

    const nextRequest = x.requests.submit({ requesterId: nextMember.id, requestKey: 'remaining',
      nowMs: 300, intent: { state: 'ready', anidbId: 42, kind: 'series',
        episodeIds: [1002], monitorFuture: false } });
    const same = nextCandidate === 'same prepared release';
    const candidate = x.c(same ? 'current-unsent' : 'new-release');
    const hash = same ? unsentHash : '3'.repeat(40);
    const plannedFiles = x.files([1002]);
    const next = x.acquisitions.reserve({ requestId: nextRequest.requestId, candidate,
      episodeIds: [1002], preparedHash: hash, plannedFiles,
      evidencePolicy: 'first_time_permissive', nowMs: 301 });
    assert.equal(next.state, 'reserved', JSON.stringify(next));
    assert.ok(next.attemptId > attemptId);
    const prepared = x.acquisitions.bindPreparedTorrent({ attemptId: next.attemptId, candidate,
      hash, nowMs: 301 });
    assert.equal(prepared.state, 'prepared', JSON.stringify(prepared));
    assert.equal(x.acquisitions.recordFilePlan({ attemptId: next.attemptId, hash,
      plannedFiles, nowMs: 301 }).state, 'planned');
    assert.deepEqual(x.acquisitions.recordBonusPlan({ attemptId: next.attemptId, hash,
      files: [unsentBonus], nowMs: 301 }).files, [unsentBonus]);
    assert.deepEqual(activeClaims(x), {
      regular: [[started, 1001], [next.attemptId, 1002]],
      bonus: [[started, 2001], [next.attemptId, 2002]],
    });
    assert.deepEqual(links(), history);
    assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);
  });
}

test('HTTP deletion holds an ambiguous episode beside a started sibling and keeps both kinds of claims', async t => {
  const x = await fixture(t, { account: true, episodes: [1001, 1002] });
  const remove = await accountDeleteRoute(t, x);
  const started = startFirstEpisode(x);
  const { state, attemptId } = x.reserve('ambiguous', [1002], 'strict', unsentHash);
  assert.equal(state, 'reserved');
  assert.deepEqual(x.acquisitions.recordBonusPlan({ attemptId, hash: unsentHash,
    files: [unsentBonus], nowMs: 200 }).files, [unsentBonus]);
  assert.equal(x.acquisitions.beginDispatch({ attemptId, nowMs: 201 }).sendNow, true);
  const before = activeClaims(x);
  const response = await remove();
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().reason, 'acquisition_unsettled');
  assert.ok(x.db.prepare('SELECT 1 FROM users WHERE id=?').get(x.member.id));
  assert.equal(x.requests.getRequest(x.id).watchClosed, false);
  assert.equal(x.acquisitions.getAttempt(attemptId).status, 'dispatch_unknown');
  assert.equal(x.acquisitions.getStart(started).status, 'start_unknown');
  assert.deepEqual(activeClaims(x), before);
  assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a stale bonus plan cannot recreate a claim for a retained unsent attempt', async t => {
  const x = await fixture(t, { account: true, episodes: [1001, 1002] });
  const remove = await accountDeleteRoute(t, x);
  const started = startFirstEpisode(x);
  const old = x.reserve('unbound-parent', [1002], 'strict', unsentHash);
  const current = x.reserve('bonus-parent', [1002], 'strict', unsentHash);
  assert.equal(old.state, 'reserved');
  assert.equal(current.state, 'reserved');
  assert.equal(x.acquisitions.getRecordedBonusPlan(current.attemptId), null);
  const response = await remove();
  assert.equal(response.statusCode, 200, response.body);
  assert.ok(x.acquisitions.getAttempt(current.attemptId), 'the replacement receipt keeps this row');
  const stalePlan = x.acquisitions.recordBonusPlan({ attemptId: current.attemptId,
    hash: unsentHash, files: [unsentBonus], nowMs: 301 });
  assert.equal(stalePlan.state, 'held', JSON.stringify(stalePlan));
  assert.deepEqual(activeClaims(x).bonus, [[started, 2001]]);
});

for (const boundary of ['reserve', 'dispatch']) {
  test('deleting the owner at the real worker ' + boundary + ' boundary leaves only the started claim', async t => {
    const x = await fixture(t, { account: true, episodes: [1001, 1002] });
    const remove = await accountDeleteRoute(t, x);
    const started = startFirstEpisode(x);
    const files = x.files([1002]);
    const info = bencode({ files: files.map(f => ({ length: f.size, path: [f.name] })),
      name: 'Example', 'piece length': 16384, pieces: Buffer.alloc(20, 98) });
    const hash = createHash('sha1').update(info).digest('hex');
    const bytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
    const candidate = { ...x.c('stale-worker'), indexerId: 3 };
    const preview = { state: 'preflight', requestId: x.id, anidbId: 42,
      torrentHash: hash, episodeIds: [1002], files };
    assert.equal(x.requests.updateReleaseControl(x.id, 0, {
      mode: 'manual', phase: 'chosen', selection: { candidate, preview },
    }, 300).state, 'updated');
    const detail = async () => ({ state: 'details', complete: true, total: 2, anidbId: 42,
      kind: 'series', title: 'Example', restricted: false, airDate: '2016-04-05',
      endDate: '2016-06-28', episodes: x.episodes.map((id, n) =>
        ({ id, number: n + 1, type: 'Episode' })) });
    const access = createAcquisitionAccess({ readRequest: id => x.requests.getRequest(id),
      readAttempt: id => x.acquisitions.getAttempt(id),
      readUser: userId => x.accounts.getActiveUser({ userId }),
      readBonuses: id => x.acquisitions.getBonusPlan(id), loadDetail: detail });
    let response, afterReserve, versions = 0, sends = 0, authorized = false;
    const fetchImpl = async (url, init) => {
      if (init.method === 'POST') { sends++; return new Response('Ok.'); }
      if (new URL(url).pathname.endsWith('/version')) { versions++; return new Response('v5.3.0'); }
      assert.match(new URL(url).pathname, /\/info$/);
      return Response.json([]);
    };
    const stages = createAcquisitionStageProcessors({ ...options([]), requests: x.requests,
      acquisitions: x.acquisitions, handoffs: x.handoffs,
      authorizeRequest: async input => {
        const result = await access(input);
        if (input.requestId === x.id && result.state === 'authorized') authorized = true;
        return result;
      },
      prowlarr: { ...options([]).prowlarr, indexerIds: [3] },
      discoverCandidates: async ({ requestId }) => ({ state: 'candidates', requestId,
        anidbId: 42, releaseState: 'completed', items: [candidate] }),
      previewCandidate: async () => ({ ...preview, shokoPreview: 'exact',
        correspondence: { files: files.map(file => ({ ...file, state: 'likely' })) } }),
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42, items: [] }),
      readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
      readPublicCoverage: async ({ episodeIds }) => ({ verifiedTargets: 0,
        targetCount: episodeIds.length, availableEpisodeIds: [] }),
      loadDetail: detail, now: () => 400,
      readEvidence: async ({ episodeIds }) => {
        if (boundary === 'reserve') response = await remove();
        return { anidbId: 42, episodeIds, observedAtMs: 400,
          importFence: { state: 'target_rechecked', anidbId: 42, episodeIds,
            beforeObservedAtMs: 399, afterObservedAtMs: 400 },
          shoko: { state: 'unimported_targets', anidbId: 42, episodeIds },
          plex: { state: 'ok', complete: true, probeCoverage: 'health_only',
            sourceVerified: true, libraryIds: [102], parts: [] } };
      },
      verifyStagingRoot: async () => {
        if (boundary === 'dispatch' && versions > 0) {
          afterReserve = activeClaims(x).regular.find(([, episodeId]) => episodeId === 1002);
          response = await remove();
        }
        return { state: 'verified_staging_root' };
      },
    });
    const providerFetchImpl = async url => new URL(url).pathname.endsWith('/search')
      ? Response.json([{ ...candidate, protocol: 'torrent',
        downloadUrl: 'http://prowlarr:9696/3/download?apikey=synthetic&link=abc123&file=Example' }])
      : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } });
    const result = await stages.processRequest({ requestId: x.id,
      qbittorrent: { baseUrl: 'http://qb/', sessionId: 'synthetic' }, fetchImpl, providerFetchImpl });
    assert.equal(authorized, true, JSON.stringify(result));
    assert.equal(response?.statusCode, 200, response?.body ?? JSON.stringify(result));
    assert.equal(result.state, 'held');
    assert.match(result.reason, /^(account_access_changed|attempt_missing|candidate_released)$/);
    if (boundary === 'dispatch') assert.ok(afterReserve);
    else assert.equal(versions, 0);
    assert.equal(sends, 0);
    assert.deepEqual(activeClaims(x), { regular: [[started, 1001]], bonus: [[started, 2001]] });
    assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(), []);
  });
}
