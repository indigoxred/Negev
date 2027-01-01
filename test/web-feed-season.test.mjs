import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openReleaseFeedLedger} from '../src/acquisition/release-feed-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {readProwlarrRss} from '../src/acquisition/prowlarr-rss.mjs';
import {parseAniDbTitleDump} from '../src/catalogue/anidb-title-index.mjs';

for(const format of ['Web','TV Series'])for(const season of [1,2])for(const stem of [false,true]){
  test(['strict feed through reopened worker',format,season,stem].join(' '),t=>exercise(t,format,season,stem));
}
for(const variant of ['alias','mixed','mixed full','wrong member','wrong season','opposing preview','untrusted locator','weak','lost alias']){
  test('strict Web feed with '+variant,t=>exercise(t,'Web',variant.startsWith('mixed')?1:2,true,variant));
}

async function exercise(t,format,season,stem,variant='ordinary'){
    const aliasOnly=variant==='alias'||variant==='lost alias';
    const title=aliasOnly?'Example':'Example Season '+season,queries=[];
    const aliases=[aliasOnly?'Example Season 2':'Example'];
    let full=[];
    const candidate=release('feed','[Team] '+(stem?'Example':title)+' S0'+season+'E01 1080p',[1]);
    candidate.names=['[Team] Example S0'+season+'E01.mkv'];
    if(variant==='wrong member')candidate.names=['[Team] Example S02E02.mkv'];
    if(variant==='wrong season')candidate.names=['[Team] Example S01E01.mkv'];
    const f=await fixture(t,{title,aliases,catalogueAliases:()=>full,items:[candidate],feed:true,visibleCandidate:()=>false,
      prediction:variant==='opposing preview'?()=>({status:200,release:{ProviderName:'Offline Importer',
        ID:'offline://42-1002',IsCorrupted:false,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1002,
          PercentageStart:0,PercentageEnd:100}]}}):true,
      observeSearch:input=>queries.push(input.query)});
    f.detail.format=format;
    const {requestId}=f;
    f.requests.updateReleasePreference(requestId,0,{group:'Team',strict:true,audio:'japanese',resolution:1080,
      knownEpisodeIds:[1001],createdMs:NOW-46000},NOW-46000);
    const q=openAcquisitionRequestQueue(f.dbPath);
    f.cleanup(()=>q.close());
    const grant=q.claimNext({nowMs:NOW-42000});
    q.recordResult({...grant,state:'held',reason:'no_safe_release',checkedMs:NOW-41000});
    const feed=openReleaseFeedLedger(f.dbPath,{aliasesForId:()=>aliases});
    const row=f.records[0];
    const url=variant==='untrusted locator'?row.downloadUrl.replace('prowlarr','other'):row.downloadUrl;
    const xml='<rss><channel><item><title>'+candidate.title+'</title><guid>feed</guid><size>'+row.size+
      '</size><link>'+url.replaceAll('&','&amp;')+'</link><pubDate>'+new Date(NOW-1000).toUTCString()+
      '</pubDate><torznab:attr name="seeders" value="'+(variant==='weak'?1:10)+'" /></item></channel></rss>';
    const parsed=await readProwlarrRss({baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',
      indexerId:3,fetchImpl:async()=>new Response(xml)});
    assert.equal(parsed.state,'feed');
    const event={indexerId:3,items:parsed.items,nowMs:NOW-500};
    feed.accept({indexerId:3,items:[],nowMs:NOW-40000});
    const first=feed.accept(event),again=feed.accept({...event,nowMs:NOW-250});
    feed.close();
    assert.equal(first.wokenRequests,1);
    assert.equal(again.wokenRequests,0);
    if(variant.startsWith('mixed')){
      const type=variant==='mixed'?4:3;
      const fresh=parseAniDbTitleDump('42|1|x-jat|Example Season 1\n42|4|en|Example\n42|'+type+'|en|Example Season 2').get(42);
      aliases.splice(0,aliases.length,...fresh.releaseQueries);
      full=[...fresh.aliases];
    }
    if(variant==='lost alias')aliases.length=0;
    f.reopen();
    let next=q.claimNext({nowMs:NOW});
    if(next.state==='pass_complete')next=q.claimNext({nowMs:NOW});
    assert.equal(next.requestId,requestId,JSON.stringify(next));
    const result=await f.run({pass:next.pass});
    if(['mixed','mixed full','untrusted locator','lost alias','weak'].includes(variant)){
      assert.ok(queries.length);
      assert.deepEqual(f.added,[]);
      return;
    }
    assert.deepEqual(queries,[],JSON.stringify([result,queries]));
    if(variant!=='ordinary' && variant!=='alias'){
      assert.deepEqual(f.added,[]);
      assert.equal(f.started.length,0);
      return;
    }
    assert.deepEqual(f.added,['feed'],JSON.stringify([result,f.previews]));
    assert.deepEqual(f.acquisitions.getFilePlan(1).map(file=>file.episodeIds),[[1001]]);
    f.reopen();
    await f.runStart(1);
    assert.equal(f.started.length,1);
}
