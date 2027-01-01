import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openReleaseFeedLedger} from '../src/acquisition/release-feed-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {proxyDescriptor} from '../src/acquisition/durable-release-candidate.mjs';

for(const format of ['Web','TV Series'])for(const season of [1,2])for(const stem of [false,true]){
  test(['strict feed through reopened worker',format,season,stem].join(' '),async t=>{
    const title='Example Season '+season,queries=[];
    const candidate=release('feed','[Team] '+(stem?'Example':title)+' S0'+season+'E01 1080p',[1]);
    candidate.names=['[Team] Example S0'+season+'E01.mkv'];
    const f=await fixture(t,{title,aliases:['Example'],items:[candidate],feed:true,visibleCandidate:()=>false,
      observeSearch:input=>queries.push(input.query)});
    f.detail.format=format;
    const {requestId}=f;
    f.requests.updateReleasePreference(requestId,0,{group:'Team',strict:true,audio:'japanese',resolution:1080,
      knownEpisodeIds:[1001],createdMs:NOW-46000},NOW-46000);
    const q=openAcquisitionRequestQueue(f.dbPath);
    f.cleanup(()=>q.close());
    const grant=q.claimNext({nowMs:NOW-42000});
    q.recordResult({...grant,state:'held',reason:'no_safe_release',checkedMs:NOW-41000});
    const feed=openReleaseFeedLedger(f.dbPath,{aliasesForId:()=>['Example']});
    const row=f.records[0];
    const event={indexerId:3,items:[{...candidate,protocol:'torrent',size:row.size,publishedMs:NOW-1000,
      proxyDescriptor:proxyDescriptor(row.downloadUrl,3)}],nowMs:NOW-500};
    feed.accept({indexerId:3,items:[],nowMs:NOW-40000});
    const first=feed.accept(event),again=feed.accept({...event,nowMs:NOW-250});
    feed.close();
    assert.equal(first.wokenRequests,1);
    assert.equal(again.wokenRequests,0);
    f.reopen();
    let next=q.claimNext({nowMs:NOW});if(next.state==='pass_complete')next=q.claimNext({nowMs:NOW});
    assert.equal(next.requestId,requestId,JSON.stringify(next));
    const result=await f.run({pass:next.pass});
    assert.deepEqual(queries,[],JSON.stringify([result,queries]));
    assert.deepEqual(f.added,['feed'],JSON.stringify([result,f.previews]));
    f.reopen();
    await f.runStart(1);
    assert.equal(f.started.length,1);
  });
}
