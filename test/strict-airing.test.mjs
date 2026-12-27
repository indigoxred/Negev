import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {checkPreferredRelease} from '../src/acquisition/preferred-release.mjs';
import {readProwlarrRss} from '../src/acquisition/prowlarr-rss.mjs';

test('exact group holds after two hours, closure and completion, including punctuation collisions', t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('CREATE TABLE requests(id,monitor_future,watch_closed,cancelled_ms);INSERT INTO requests VALUES(1,1,0,NULL)');
 const preference={group:'Team-A',strict:true,knownEpisodeIds:[],audio:'japanese',createdMs:0};
 for(const closed of [0,1])for(const releaseState of ['airing','completed']){
  db.prepare('UPDATE requests SET watch_closed=?').run(closed);
  const check=group=>checkPreferredRelease(db,preference,{requestId:1,releaseState,nowMs:86400000,
   candidate:{title:'['+group+'] Show - 03 1080p'},preview:{episodeIds:[3]}});
  assert.equal(check('TeamA').state,'held');
  assert.equal(check('team-a').state,'ready');
  assert.equal(check('Else').state,'held');
 }
});
test('feed carries credential-free descriptor and supply only for the configured provider',async()=>{
 const page=link=>readProwlarrRss({baseUrl:'http://local/',apiKey:'a'.repeat(32),indexerId:2,
 fetchImpl:async()=>new Response('<rss><channel><item><title>[A] Example - 03</title><guid>unique</guid><size>1234</size><link>'+link+'</link><torznab:attr name="seeders" value="7" /></item></channel></rss>')});
 const suffix='/2/download?apikey='+'a'.repeat(32)+'&amp;link=abc&amp;file=Example';
 const yes=await page('http://local'+suffix);
 assert.equal(yes.items[0].seeders,7);
 assert.equal(yes.items[0].proxyDescriptor.link,'abc');
 assert.ok(!JSON.stringify(yes).includes('a'.repeat(32)));
 assert.equal((await page('http://foreign'+suffix)).items[0].proxyDescriptor,undefined);
});
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';

const request = { id: 12, requesterId: 1, anidbId: 1234, kind: 'series',
  episodeIds: [1001], status: 'held' };
const detail = { state: 'details', anidbId: 1234, page: 1, total: 1,
  title: 'Canonical Anime', kind: 'series', restricted: false,
  complete: true, nextPage: null,
  episodes: [{ id: 1001, number: 1, type: 'Episode', title: 'First' }] };

test('only a qualified exact feed hint for this missing episode replaces search',async()=>{
 for(const endDate of ['2027-06-01','2026-12-09'])for(const [strict,title,hit] of [[false,'[Team] Canonical Anime - 01 480p',false],
   [true,'[Team] Canonical Anime - 01 1080p',true],[true,'[Team] Canonical Anime - 02 1080p',false],
   [true,'[Wrong] Canonical Anime - 01 1080p',false],[true,'[Team] Canonical Anime S02E01 1080p',false],
   [true,'[Team] Canonical Anime - 01 480p',false]]){
   let calls=0;
   const candidate={title,guid:'feed',protocol:'torrent',size:4321,seeders:8,evidence:'unverified',indexerId:1};
   const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,monitorFuture:true}),
     loadDetail:async()=>({...detail,format:'TV Series',airDate:'2026-07-01',endDate}),
     now:()=>Date.parse('2026-12-12'),pause:async()=>{},
     readSubscription:()=>strict?{strict:true,group:'Team',audio:'japanese'}:null,
     takeFeedCandidates:()=>[candidate], searchReleases:async()=>{calls++;return {state:'candidates',items:[]}}});
   const result=await discover({requestId:12,searchTargetEpisodeId:1001});
   assert.equal(calls===0,hit,title+JSON.stringify(result));
   if(hit){assert.equal(result.items[0].guid,'feed');assert.equal(result.releaseState,endDate==='2026-12-09'?'completed':'airing');}
 }
});
