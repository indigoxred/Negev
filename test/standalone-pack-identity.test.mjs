import test from 'node:test';
import assert from 'node:assert/strict';

test('discovery cannot turn an incidental name or an unverified later season into a reservation',async()=>{
const {createRequestCandidateDiscovery}=await import('../src/acquisition/request-candidate-discovery.mjs');
const {searchReleaseCandidates}=await import('../src/acquisition/prowlarr-search.mjs');
const {submitMissingCandidate}=await import('../src/acquisition/submit-missing-candidate.mjs');
const {previewRequestCandidate}=await import('../src/acquisition/request-candidate-preflight.mjs');
const {prepareStoppedCandidate}=await import('../src/acquisition/prepare-stopped-candidate.mjs');
const {encode}=await import('../test/helpers/stopped-pack.mjs');
const episodes=Array.from({length:12},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Ep '+(i+1)})),allIds=episodes.map(e=>e.id);

const detail={state:'details',page:1,nextPage:null,complete:true,total:12,anidbId:42,kind:'series',format:'TV Series',title:'Another',restricted:false,episodeCount:12,airDate:'2012-01-01',endDate:'2012-04-01',episodes};
for(const [base,prefix,ok,aliases=[],single=false,last] of [
 ['Another World','Another World - ',false],['Another World','',false],['This Another Story','',false],
 ['Re:Another','',false],['Another S02','',false],['Another Season 2','',false],
 ['Another','Cowboy Bebop - ',false],
 ...['Cowboy Bebop - 12','Another - 12 [480p]','Another - 12 [French Subs Only]','Another - 12 [English Dub Only]'].map(last=>['Another','Another - ',false,[],false,last]),
 ['Another','Another - ',true],['Another','',true],['Another (2012)','Another - ',true],
 ...['(2012) 2nd Season','Season II','2 (01-12)','(2012) Second Season','[World]','(Season 2)','[10bit] (Season 2)','[10bit] [World]','(2012) World'].map(tag=>['Another '+tag,'',false]),
 ['Another 2nd Season - 07','Another - ',true,['Another Season 2','Another'],true],
 ['Another 3rd Season - 07','Another - ',false,['Another Season 2','Another'],true],
 ...['Another World - 07','Another World - 07v2','Another S02E07','Another Story E07','Another World 07'].map(t=>[t,'Another World - ',false,[],true]),
 ...['Another - 07','Another - 07v2','Another S01E07 - Another World','Another E07','Another Episode 07','Another 07'].map(t=>[t,'Another - ',true,[],true]),
 ...['[10-bit][1080p]','07-12','[10bit]','[Japanese Audio][English Sub]','[English Subs]','(TV)','Episodes 01-12','Ep01-12','[Hi10P]','[H.264]','[Sub]','[JP]','[AC3]','(Amazon Prime Video)','[JP][AC3][H.264][10bit]'].map(tag=>['Another '+tag,'',true]),
 ['Another Season I','',true],['Another Season II','',true,['Another Season II']],['Another S01','',true],['Another World','',true,['Another World']]
]){
const episodeIds=single?[1007]:allIds;
const request={id:1,anidbId:42,kind:'series',episodeIds,status:'held',monitorFuture:single,requesterId:1};
const releaseQueries=async()=>aliases;
if(aliases.includes('Another Season 2'))releaseQueries.linkedNames=()=>['Another S02E01.mkv','Another S02E02.mkv'];
const names=(single?[episodes[6]]:episodes).map(e=>prefix+String(e.number).padStart(2,'0')+'.mkv');
if(last)names[names.length-1]=last+'.mkv';
const raw={name:base.replace(':',' '),files:names.map(name=>({length:1000,path:[name]})),'piece length':16384,pieces:Buffer.alloc(20,97)};
const bytes=encode({info:raw});
const now=()=>Date.parse('2026-12-27');
const item={title:'[Group] '+base+(single?'':' Complete 01-12')+' [1080p]',guid:'r',protocol:'torrent',seeders:9,indexerId:3,size:1000*names.length,downloadUrl:'http://local/3/download?apikey=fixture&link=abc123&file=Example'};
const prowlarr={baseUrl:'http://local/',apiKey:'fixture',indexerIds:[3],includeProxyUrl:true,fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?Response.json([item]):new Response(bytes,{headers:{'content-type':'application/x-bittorrent'}})};
const loadDetail=async()=>detail,readRequest=()=>request,readRelatedTitles=async()=>({state:'related_titles',anidbId:42,items:[]});
const discover=createRequestCandidateDiscovery({releaseQueries,readRequest,loadDetail,now,pause:async()=>{},searchReleases:input=>searchReleaseCandidates({...prowlarr,...input})});
const found=await discover({requestId:1,searchTargetEpisodeId:episodeIds[0]});
const candidate=found.items[0];
const prep=await prepareStoppedCandidate({...prowlarr,query:'Another',candidate});
const preview=await previewRequestCandidate({releaseQueries,requestId:1,candidate,readRequest,loadDetail,readRelatedTitles,prepare:async()=>prep});
let reserve=0,writes=0;
const readEvidence=async()=>({anidbId:42,episodeIds,observedAtMs:now(),importFence:{state:'settled',anidbId:42,episodeIds,beforeObservedAtMs:now()-1,afterObservedAtMs:now()},shoko:{state:'ok',complete:true,files:[]},plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]}});
const res=await submitMissingCandidate({releaseQueries,request,candidate,detail,episodeIds,readRelatedTitles,loadDetail,minimumSeeders:3,requireCompleteSeason:!single,
 plannedFiles:preview.files??names.map((name,i)=>({name,size:1000,episodeIds:[episodeIds[i]]})),expectedHash:prep.expected.hash,searchQuery:candidate.sourceQuery,
 ledger:{reserve:()=>{reserve++;return {state:'held',reason:'fixture_boundary'}}},readEvidence,publicLibraryIds:[102],firstTimePolicy:'single_uncertain_attempt',now,prowlarr,
 qbittorrent:{sessionId:'fixture',baseUrl:'http://qbit/',fetchImpl:async(url,init)=>{if((init?.method??'GET')!=='GET')writes++;return Response.json([])}}});
assert.equal(writes,0);
assert.equal(reserve,Number(ok),base+' '+res.reason);
assert.equal(preview.state,ok?'preflight':'held',base+' '+preview.reason);
}
});
