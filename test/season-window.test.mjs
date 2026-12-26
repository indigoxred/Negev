import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {trustedPackQueries, trustedTargetedQueries} from '../src/acquisition/trusted-release-queries.mjs';
import {compareReleases, assessRelease} from '../src/acquisition/release-preference.mjs';

const title='Koori no Jouheki (2026)';
const aliases=['The Ramparts of Ice (2026)'];
const episodes=Array.from({length:13},(_,i)=>({id:101+i,title:'Episode '+(i+1),number:i+1,type:'Episode',airDate:'2026-01-01'}));
const item=(guid,label,seeders=6)=>({guid:String(guid),title:label,indexerId:5,seeders,evidence:'unverified'});
const request={id:37,anidbId:20168,status:'held',monitorFuture:true,watchClosed:true,kind:'series',episodeIds:episodes.map(e=>e.id)};
function fixture({history=['X.S02E01.mkv','X.S02E02.mkv'],custom,airing=false}={}){
 const queries=[];
 const releaseQueries=async()=>aliases;
 releaseQueries.linkedNames=()=>history;
 let now=Date.UTC(2026,10,1), fresh=false;
 const discover=createRequestCandidateDiscovery({readRequest:()=>request,releaseQueries,pause:async()=>{},now:()=>now,
   loadDetail:async()=>({state:'details',title,anidbId:20168,kind:'series',format:'TV Series',restricted:false,
     page:1,total:13,episodes,complete:true,nextPage:null,airDate:'2026-01-01',endDate:airing?'2027-01-01':'2026-04-01'}),
   searchReleases:async({query})=>{
     const bucket=queries.length%8;queries.push(query);
     if(custom)return {state:"candidates",items:custom};
     return {state:'candidates',items:Array.from({length:20},(_,i)=>{
       const n=bucket*20+i;
       if(n===159)return item(n,'Koori no Jouheki S02E13 1080p English Subs',fresh?20:8);
       if(n===155)return item(n,'Koori no Jouheki S01E13 1080p',200);
       if(n===157)return item(n,'Koori no Jouheki S02E13 1440p',0);
       if(n===158&&fresh)return item('new','Koori no Jouheki S02E13 1440p',20);
       return item(n,'Koori no Jouheki S02E'+(n%12+1)+' 1080p',100);
     })};
   }});
 return {discover,queries,advance(){now+=310000;fresh=true},run:candidateRound=>discover({requestId:37,searchTargetEpisodeId:113,candidateRound})};
}
for(const airing of [true,false])test('season-specific retrieval and bounded priority on round 46, airing='+airing,async()=>{
 const f=fixture({airing}),found=await f.run(46);
 assert.equal(found.state,"candidates",found.reason);
 assert.ok(f.queries.includes('Koori no Jouheki S02E13'),JSON.stringify(f.queries));
 assert.ok(!f.queries.some(q=>/Season 1|S01/.test(q)));
 assert.ok(f.queries.includes('Koori no Jouheki'));
 assert.ok(found.items.some(x=>x.guid==='159'));
 assert.ok(f.queries.length<=16);
 const all=new Set();
 for(let pass=0;pass<4;pass++){const page=await f.run(pass);assert.ok(page.items.length<=50);for(const x of page.items)all.add(x.guid)}
 assert.equal(all.size,160);
 f.advance();assert.ok((await f.run(46)).items.some(x=>x.guid==='new'));
});
test('no season guessing on missing or mixed evidence',async()=>{
 for(const history of [[],['S02E01'],['S02E01','S03E02']]){
  const f=fixture({history});await f.run(0);
  assert.ok(!f.queries.some(q=>/Season 1|S0\d/.test(q)));
 }
 for(const t of ['Mission: Yozakura Family (2026 2 Cour)','Initial D Fourth Stage','Example Part 2','Example (2026)']){
  assert.ok(!trustedPackQueries(t).some(q=>/Season 1|S01/.test(q)));
 }
});
test('catalogue ordinal and explicit aliases add retrieval hints only',()=>{
 for(const [name,alias,q] of [['Owarimonogatari (2017)','Owarimonogatari Second Season','Owarimonogatari S02E03'],
  ['The Apothecary Diaries (2026)','Apothecary Diaries S3','Apothecary Diaries S03E03'],
  ['Other 4th Season','Other','Other S04E03']])
  assert.ok(trustedTargetedQueries(name,[alias],3).includes(q));
});
test('prefer advertised 1440 over comparable 1080, preserve low resolution contingency and seed floor',()=>{
 const releases=['unknown','360p','720p','1080p','1440p'].map((r,i)=>({...item(i,'Series - 03 '+r),size:1000+i}));
 assert.ok(releases.every(x=>assessRelease(x).eligible));
 assert.deepEqual(releases.sort(compareReleases).map(x=>x.guid),['4','3','2','1','0']);
 assert.ok(!assessRelease(item(0,'Series - 03 1440p',2)).eligible);
});

test('defer only a verified earlier single and preserve numbering and pack alternatives',async()=>{
 const labels=['S02E01','S02E13','S02E02','S01E01','S02E01-13','S02E01 OVA','S02E01 Batch',
   'S02E01 (13)','S02E01 + 13','S02E01 Special','S02E01 Part 2','S00E01','S02E25','S02E01 E13'];
 const f=fixture({airing:true,custom:labels.map((label,i)=>item(i,'Koori no Jouheki '+label+' 1080p'))});
 const query={requestId:37,searchTargetEpisodeId:113,coveredEpisodeIds:[101]};
 const page=await f.discover(query);
 assert.equal(page.items.length,labels.length);
 assert.deepEqual([...page.deferredSingles].map(x=>x.guid),['0']);
 assert.equal((await f.discover({...query,coveredEpisodeIds:[]})).deferredSingles,undefined);
 assert.equal((await f.discover({...query,candidateRound:7})).deferredSingles,undefined);
});
