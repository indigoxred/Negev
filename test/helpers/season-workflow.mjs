import {openQualityInspectionRetry} from '../../src/acquisition/quality-inspection-retry.mjs';
import { collectAniDbDetail } from '../../src/catalogue/collect-detail.mjs';
import { readLargeExactEpisode } from '../../src/requests/story-extras.mjs';
import {openStartQueue,createStartWorker} from '../../src/acquisition/start-queue.mjs';
import {DatabaseSync} from 'node:sqlite';
import {mkdir,writeFile,readFile,rename} from 'node:fs/promises';
import {openPureMoveLedger} from './historical-pure-move-ledger.mjs';
import {readShokoImportActivity} from '../../src/availability/shoko-import-activity.mjs';
import {evaluateExactAvailability} from '../../src/availability/exact-availability.mjs';
import { createReleaseSelection } from '../../src/acquisition/release-selection.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../../src/acquisition/acquisition-ledger.mjs';
import { createAcquisitionStageProcessors } from '../../src/acquisition/acquisition-stage-processors.mjs';
import { createRequestCandidateDiscovery } from '../../src/acquisition/request-candidate-discovery.mjs';
import { previewRequestCandidate } from '../../src/acquisition/request-candidate-preflight.mjs';
import { prepareStoppedCandidate } from '../../src/acquisition/prepare-stopped-candidate.mjs';
import { inspectTorrentMetainfo } from '../../src/acquisition/inspect-torrent-metainfo.mjs';
import { createHeldRequestSubmitter } from '../../src/requests/submit-held-request.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker } from '../../src/acquisition/acquisition-request-queue.mjs';

export const NOW=Date.UTC(2026,10,23);
export const encode = value => Buffer.isBuffer(value) ? Buffer.concat([Buffer.from(value.length+':'),value]) :
  typeof value === 'string' ? encode(Buffer.from(value)) : typeof value === 'number' ? Buffer.from('i'+value+'e') :
  Array.isArray(value) ? Buffer.concat([Buffer.from('l'),...value.map(encode),Buffer.from('e')]) :
  Buffer.concat([Buffer.from('d'),...Object.keys(value).sort().flatMap(k=>[encode(k),encode(value[k])]),Buffer.from('e')]);
export const release = (guid,title,numbers=[1],seeders=10) => ({guid,indexerId:3,title,seeders,
  names:numbers.map(n=>'Example - '+String(n).padStart(2,'0')+'.mkv')});

// Real stage/ledger/discovery/preflight/submission. Only outside services are synthetic.
export async function fixture(t,{indexerIds=[3],feed=false,native=false,nativeRecovery,title='Example',aliases=[],catalogueAliases,items,episodes=2,requested=[1],completed=false,registered=false,inspectCorrespondence,prediction=true,specials=[],requestedSpecials=[],prequelEpisodes=null,prequelRead=null,prequelRelationRead=null,sequel=false,owned=[],wholeShow=false,ignorePriorities=false,addResponse=()=>200,coverageReader=null,shokoOnline=()=>true,airDate='2026-01-01',groupSpecials,groupParentMode='auto',groupResidualMode='auto',groupRelatedExtra,readStoryRelations,relatedRows=()=>[],ownershipGate=null,readSelectedBonusRelease=null,authorizeRequest,pureMode=false,onGroupBonusRead,onQbitFetch,saveThrough,searchWith,readCandidateCheck,observeSearch=()=>{},visibleCandidate=()=>true,readRegisteredIdentity,readVersion=()=>new Response('v5.3.0'),legacySeasonPacks=true}={}) {
  const root=await mkdtemp(path.join(tmpdir(),'negev-worker-quality-season-'));
  let clock=NOW;const metadataPages=[];
  const open=()=>openAcquisitionLedger(dbPath,{nativeRecovery:nativeRecovery?.(root,()=>clock)});
  const dbPath=path.join(root,'db.sqlite');const cleanups=[];let requests=openRequestLedger(dbPath),acquisitions=open();
  const available=new Set(owned.map(n=>1000+n));
  t.after(async()=>{for(const fn of cleanups)fn();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});});
  const offlineLookup=async({filename})=>{
 if(typeof prediction==='function'){const result=await prediction(filename);if(result!==true)return result;}
 else if(!prediction)return {status:204};
 if(groupRelatedExtra&&filename.includes(groupRelatedExtra.title)){
   const {anidbId,episodeId}=groupRelatedExtra;
   return {status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://'+anidbId+'-'+episodeId,CrossReferences:[{AnidbAnimeID:anidbId,AnidbEpisodeID:episodeId,PercentageStart:0,PercentageEnd:100}]}};
 }
 const special=/S00E(\d+)/i.exec(filename);const id=special?2000+Number(special[1]):1000+Number(/(?:- |S0[1-9]E)(\d+)/i.exec(filename)?.[1]);
 return {status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};
};
const detail={state:'details',anidbId:42,title,kind:'series',restricted:false,complete:true,page:1,total:episodes+specials.length,nextPage:null,
    airDate,endDate:completed?'2026-02-01':null,episodeCount:completed?episodes:episodes+10,
    episodes:Array.from({length:episodes},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Episode '+(i+1),airDate})).concat(specials.map(number=>({id:2000+number,number,type:'Special',title:'Special '+number,airDate})))};
  const intent={state:'ready',anidbId:42,title,kind:'series',monitorFuture:!completed,episodeIds:[...requested.map(n=>1000+n),...requestedSpecials.map(n=>2000+n)]};
  const relatedKind = groupRelatedExtra?.kind === 'movie' ? 'movie' : 'series';
  const relatedExtras = groupRelatedExtra ? [{ ...groupRelatedExtra,
    key: 'related-extra', label: groupRelatedExtra.title, kind: groupRelatedExtra.kind ?? 'ova', availability: 'missing',
    request: { intent: { ...intent, title: groupRelatedExtra.title, anidbId: groupRelatedExtra.anidbId,
      kind: relatedKind, episodeIds: [groupRelatedExtra.episodeId], monitorFuture: false } } }] : [];
  let group = (groupSpecials || groupRelatedExtra) && requests.submitGroup({ ownerUserId: 1, requestKey: 'desired-extras',
    commandKey: 'selected-fixture-extras', anidbId: 42, nowMs: clock, allowPack: legacySeasonPacks,
    parent: { intent, releaseMode: groupParentMode }, residualMode: groupResidualMode, extras: [...(groupSpecials ?? []).map(number => ({
      key: '42-'+(2000+number), anidbId: 42, episodeId: 2000+number, title,
      label: 'Special '+number, kind: 'special', availability: 'missing',
      request: { intent: { ...intent, episodeIds: [2000+number], monitorFuture: false } },
    })), ...relatedExtras] }).group;
  const saved = saveThrough ? await saveThrough({ dbPath, requests, detail, available }) :
    group ? { requestId: group.parentRequestId } : wholeShow ? await createHeldRequestSubmitter({ledger:requests,confirmKnownTitle:async()=>true,
    authorizeRequester:()=>({active:true,adultAllowed:true}),loadDetail:async()=>detail,
    recentlyAvailable:({episodeId})=>available.has(episodeId),now:()=>100,today:()=> '2026-11-23'})({requesterId:1,anidbId:42,scope:'installment',requestKey:'desired'}) :
    requests.submit({requesterId:1,requestKey:'desired',nowMs:100,intent});
  group ??= saved.group;
  const records=items.map(c=>{
    const names=c.names??['Example - 01.mkv'];const length=c.fileSize??1000,size=names.length*length,piece=c.fileSize?4*1024**2:16384;
    const info={name:names.length===1?names[0]:'Pack','piece length':piece,pieces:Buffer.alloc(Math.ceil(size/piece)*20,97),
      ...(names.length===1?{length}:{files:names.map(name=>({length,path:name.split('/')}))})};
    const bytes=encode({info});const metadata=inspectTorrentMetainfo({bytes});assert.equal(metadata.state,'metainfo_checked');
    const proxy='http://prowlarr:9696/3/download?apikey=synthetic&link='+c.guid+'&file=release';
    return {...c,size,bytes,metadata,protocol:'torrent',downloadUrl:proxy};
  });
  const searchRows=records.map(({names,bytes,metadata,...c})=>c);
  const prowlarrFetch=async input=>{const url=new URL(input);
 if(url.hostname==='shoko'){
   if(!shokoOnline())return new Response(null,{status:503});
   if(group && url.pathname.startsWith('/api/v3/Episode/AniDB/')){
     const episodeId=Number(url.pathname.split('/')[5]);
     if(url.pathname.endsWith('/Episode')) onGroupBonusRead?.({ episodeId, requests, group });
     return url.pathname.endsWith('/Episode') ? Response.json({IDs:{AniDB:episodeId},Files:[]})
       : Response.json({ID:episodeId,AnimeID:episodeId===groupRelatedExtra?.episodeId?groupRelatedExtra.anidbId:42});
   }
   if(url.pathname==='/api/v3/ReleaseInfo/Provider')return Response.json([{Name:'Offline Importer',IsEnabled:true,ID:'11111111-2222-4333-8444-555555555555'}]);const predicted=await offlineLookup({filename:url.searchParams.get('id')?.slice(9)});return predicted.status===200?Response.json(predicted.release):new Response(null,{status:predicted.status||503});}
 if(url.pathname==='/api/v1/search')return Response.json(searchRows.filter(c=>visibleCandidate(c,url.searchParams.get('query'))));
    const record=records.find(c=>c.guid===url.searchParams.get('link'));assert.ok(record,'only known synthetic descriptor');return new Response(record.bytes,{headers:{"content-type":"application/x-bittorrent"}});};
  const related={state:'related_titles',anidbId:42,items:prequelEpisodes!==null?[{anidbId:41,title:'Example Season 1',relation:'Prequel'}]:aliases.length?[{anidbId:41,title:'Example',relation:'Prequel'}]:sequel?[{anidbId:43,title:'Example: New Arc',relation:'Sequel'}]:[]};
  if(groupRelatedExtra && !groupRelatedExtra.archiveOnly)related.items.push({anidbId:groupRelatedExtra.anidbId,title:groupRelatedExtra.title,relation:'SideStory'});
  const readRelatedTitles=async({anidbId})=>anidbId===41?(prequelRelationRead?prequelRelationRead({state:'related_titles',anidbId:41,items:[]}):{state:'related_titles',anidbId:41,items:[]}):
    {state:'related_titles',anidbId,items:[...(anidbId===42?related.items:[]),...relatedRows(anidbId)]},releaseQueries=async()=>aliases;
  if(catalogueAliases)releaseQueries.aliases=catalogueAliases;
  const loadPage=async({page=1}={})=>{metadataPages.push(page);const next=page*100<detail.total?page+1:null;return {...detail,page,complete:detail.total<=100,episodes:detail.episodes.slice((page-1)*100,page*100),nextPage:next}};
  const readEpisode = async ({ anidbId, episodeId }) =>
    anidbId === detail.anidbId ? detail.episodes.find(row => row.id === episodeId) ?? null : null;
  const loadDetail=async({anidbId,page,request})=>{
    if(anidbId===groupRelatedExtra?.anidbId)return {...detail,anidbId,title:groupRelatedExtra.title,
      kind:relatedKind,format:relatedKind==='movie'?'Movie':'OVA',episodeCount:1,total:1,complete:true,
      episodes:[{id:groupRelatedExtra.episodeId,number:1,type:'Episode',title:'Side story',airDate}]};
    if(anidbId===41&&prequelEpisodes!==null){const value={...detail,anidbId:41,title:'Example Season 1',complete:true,total:prequelEpisodes,nextPage:null,episodes:Array.from({length:prequelEpisodes},(_,i)=>({id:3001+i,number:i+1,type:'Episode',title:'Previous '+(i+1)}))};return prequelRead?prequelRead(value):value;}
    if (detail.total > 2_000 && page !== undefined) return loadPage({ page });
    if (detail.total > 2_000 && request?.episodeIds.length === 1 && !request.monitorFuture) {
      const exact = await readLargeExactEpisode({ anidbId, episodeId: request.episodeIds[0],
        first: await loadPage(), readEpisode });
      if (exact) return exact;
    }
    return collectAniDbDetail({anidbId,loadPage});
  };
  const readRequest=id=>requests.getRequest(id);const inspected=[],previews=[];
  const createDiscovery=()=>createRequestCandidateDiscovery({readRequest,loadDetail,readEpisode,releaseQueries,now:()=>clock,pause:async()=>{},
    ...(readCandidateCheck?{readCandidateCheck}:{}),
    ...(feed?{readSubscription:id=>requests.getReleaseControl(id,clock)?.preference,
      takeFeedCandidates:(id,accept)=>requests.takeFeedCandidates(id,clock,accept).filter(c=>indexerIds.includes(c.indexerId))}:{}),
    searchReleases:async input=>searchWith?searchWith(input,searchRows):(observeSearch(input),{state:'candidates',items:searchRows.filter(c=>visibleCandidate(c,input.query)).map(c=>({...c,evidence:'unverified'}))})});
  let discovery = createDiscovery();
  const discoverCandidates = input => discovery(input);
  const previewCandidate=async input=>{inspected.push(input.candidate.guid);const checked=await previewRequestCandidate({...input,readRequest,loadDetail,readEpisode,releaseQueries,readRelatedTitles,readStoryRelations,
    legacyCopy: input.includeFileListing === true && !pureMode && !group,
    ...(group && !input.packExtras ? { packExtras: acquisitions.getRequestGroupPack(input.requestId,clock)?.extras } : {}),
    offlineLookup, readRegisteredIdentity, ...(group ? { readVideoExtensions: async () => ({state:'extensions',values:['.mkv']}),
      readBonusOwnership: async () => ({state:'missing'}) } : {}),
    inspectCorrespondence:inspectCorrespondence??(async({files})=>({files:files.map(f=>({...f,state:registered?'likely':'unknown'}))})),
    prepare:input=>prepareStoppedCandidate({baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',indexerIds,fetchImpl:prowlarrFetch,...input})});previews.push({state:checked.state,reason:checked.reason,shokoPreview:checked.shokoPreview,files:checked.files?.length});return checked;};
  const added=[],started=[],startPriorities=[],priorities=new Map();let active=null,phase='stoppedDL';
  const qbitFetch=async(input,options={})=>{
    const url=new URL(input);
    onQbitFetch?.(url,options);
    if(native && url.pathname.endsWith('/preferences'))return Response.json({incomplete_files_ext:true,temp_path_enabled:false});
    if(url.pathname.endsWith('/stop')){phase='stoppedUP';return new Response('Ok.');}
    if(url.pathname.endsWith('/filePrio')){if(!ignorePriorities)for(const index of options.body.get('id').split('|'))priorities.set(Number(index),Number(options.body.get('priority')));return new Response('Ok.');}
    if(url.pathname.endsWith('/start')){started.push(active.guid);startPriorities.push(active.metadata.files.map((file,index)=>({name:file.name,priority:priorities.get(index)??1})));return new Response('Ok.');}
    if(url.pathname.endsWith('/version'))return readVersion();
    if(url.pathname.endsWith('/add')){
      const status=addResponse();if(status!==200)return new Response(null,{status});
      const blob=options.body.get('torrents');const meta=inspectTorrentMetainfo({bytes:new Uint8Array(await blob.arrayBuffer())});
      // A distinct stopped registration has its own file priorities.
      if(active&&active.metadata.hash!==meta.hash){phase='stoppedDL';priorities.clear();}
      active=records.find(c=>c.metadata.hash===meta.hash);assert.ok(active);added.push(active.guid);
      assert.equal(options.body.get('stopped'),'true','normal stage must add stopped');return new Response('Ok.');
    }
    if(url.pathname.endsWith('/info')&&url.searchParams.get('hashes')&&active&&url.searchParams.get('hashes')!==active.metadata.hash)return Response.json([]);
    if(url.pathname.endsWith('/info'))return Response.json(active?[{hash:active.metadata.hash,category:'negev',save_path:native?'/Shoko':'/Downloads/negev/'+active.metadata.hash,download_path:'',seeding_time_limit:0,content_path:native?'/Shoko/Pack':'/Downloads/negev/'+active.metadata.hash+'/Pack',state:phase,progress:phase==='stoppedDL'?0:1,downloaded:phase==='stoppedDL'?0:active.size,amount_left:phase==='stoppedDL'?active.size:0,auto_tmm:false,force_start:false}]:[]);
    if(url.pathname.endsWith('/properties'))return Response.json({save_path:native?'/Shoko':'/Downloads/negev/'+active.metadata.hash,download_path:''});
    if(url.pathname.endsWith('/files'))return Response.json(active.metadata.files.map((f,index)=>({...f,index,priority:priorities.get(index)??1,progress:phase==='stoppedDL'||priorities.get(index)===0?0:1,...(phase!=='stoppedDL'&&index===0?{is_seed:true}:{})})));
    throw Error('Unexpected qBittorrent endpoint '+url.pathname);
  };
  let qualityInspectionRetry=openQualityInspectionRetry(dbPath);cleanups.push(()=>qualityInspectionRetry.close());
  const createStages=()=>createAcquisitionStageProcessors({qualityInspectionRetry,providerFetchImpl:prowlarrFetch,readVideoExtensions:async()=>({state:"extensions",values:[".mkv"]}),requests,acquisitions,handoffs:{getHandoff:()=>null},discoverCandidates,previewCandidate,loadDetail,releaseQueries,readRelatedTitles,readStoryRelations,ownershipGate,readSelectedBonusRelease,authorizeRequest,readRegisteredIdentity,
    ...(group || pureMode ? {pureMode:true,pureMoves:{getIntent:()=>null,recordIntent:()=>{},markPrepared:()=>{}}} : {}),
    readPublicCoverage:coverageReader??(async request=>({verifiedTargets:request.episodeIds.filter(id=>available.has(id)).length,targetCount:request.episodeIds.length,availableEpisodeIds:request.episodeIds.filter(id=>available.has(id)),uncertainEpisodeIds:[]})),
    readEvidence:async({anidbId,episodeIds})=>({anidbId,episodeIds,observedAtMs:clock-1,importFence:{state:'settled',anidbId,episodeIds,beforeObservedAtMs:clock-2,afterObservedAtMs:clock-1},shoko:shokoOnline()?{state:'ok',complete:true,files:[]}:{state:'unavailable'},plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]}}),
    publicSections:{episode:[102],movie:[123]},prowlarr:{baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',indexerIds},
    stagingHostPath:native?root:'/srv/negev/staging',qbitStagingRoot:native?{importPath:'/Shoko'}:'/Downloads/negev',holdingRoot:'/srv/negev/holding',importRoot:'/srv/shoko/import',
    verifyStagingRoot:async()=>({state:'verified_staging_root'}),realpathImpl:async p=>p,ensureImportRoot:async()=>({state:'import_child_ready'}),verifyShokoSource:async()=>({state:'verified_shoko_source'}),
    shoko:{baseUrl:'http://shoko:8111/',apiKey:'synthetic',providerId:'11111111-2222-4333-8444-555555555555'},now:()=>clock});
  const createSelection = () => createReleaseSelection({ requests, discoverCandidates, previewCandidate, loadDetail, now: () => clock,
    readPublicCoverage: async request => ({ availableEpisodeIds: request.episodeIds.filter(id => available.has(id)), uncertainEpisodeIds: [] }) });
  let stages=createStages(), selection=createSelection();
  return {restart:()=>{qualityInspectionRetry.close();qualityInspectionRetry=openQualityInspectionRetry(dbPath);stages=createStages()},
    reopen:(upgrade=false)=>{if(upgrade) legacySeasonPacks=false;qualityInspectionRetry.close();acquisitions.close();requests.close();requests=openRequestLedger(dbPath,{independentExtraRequests:upgrade});acquisitions=open();qualityInspectionRetry=openQualityInspectionRetry(dbPath);discovery=createDiscovery();stages=createStages();selection=createSelection()},
    get requests(){return requests},get acquisitions(){return acquisitions},available,added,started,startPriorities,inspected,previews,records,detail,root,dbPath,qbitFetch,metadataPages,setClock:value=>{clock=value},cleanup:fn=>cleanups.push(fn),finishDownload:()=>{phase=native?'stoppedUP':'uploading'},runCompletion:attemptId=>stages.processCompletion({attemptId,qbittorrent:{baseUrl:'http://qb:8080/',sessionId:'syntheticSID'},fetchImpl:qbitFetch}),requestId:saved.requestId,group,
    runStart:(attemptId,fetchImpl=qbitFetch)=>stages.processStart({attemptId,qbittorrent:{baseUrl:"http://qb:8080/",sessionId:"syntheticSID"},fetchImpl}),
    get selection(){return selection},
    run:input=>stages.processRequest({requestId:saved.requestId,qbittorrent:{baseUrl:'http://qb:8080/',sessionId:'syntheticSID'},fetchImpl:qbitFetch,providerFetchImpl:prowlarrFetch,...input})};
}



export function seedLegacyBoundPack(workflow, { candidate, hash, files, plannedFiles, bonusFiles, excludableVideoNames }) {
  const { acquisitions, group } = workflow;
  const requestId = group.parentRequestId;
  const reserved = acquisitions.reserve({ requestId, candidate, episodeIds: plannedFiles.flatMap(file => file.episodeIds),
    preparedHash: hash, plannedFiles, nowMs: NOW });
  assert.equal(reserved.state, 'reserved', JSON.stringify(reserved));
  const { attemptId } = reserved;
  assert.equal(acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: NOW }).state, 'prepared');
  assert.equal(acquisitions.recordFilePlan({ attemptId, hash, plannedFiles, nowMs: NOW }).state, 'planned');
  const selection = acquisitions.recordTorrentSelection({ attemptId, hash, files, nowMs: NOW,
    groupPack: { requestId, groupId: group.id, bonusFiles, requiredExtras: [],
      expectedKeys: group.extras.map(extra => extra.key), excludableVideoNames } });
  assert.equal(selection.state, 'selection_recorded', JSON.stringify(selection));
  return attemptId;
}
