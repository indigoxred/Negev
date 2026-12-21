import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readRequests } from '../src/web/reconciliation-evidence.mjs';
import { DatabaseSync } from 'node:sqlite';
import { pollAiringWatches } from '../src/requests/airing-watch-poll.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';

import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openPureMoveLedger} from '../src/acquisition/pure-move-ledger.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {openHandoffPublishQueue} from '../src/acquisition/handoff-publish-queue.mjs';

const details = (anidbId, extra = {}) => ({ state: 'details', anidbId,
  kind: 'series', airDate: '2026-01-01', endDate: null, episodeCount: 12,
  restricted: false,
  complete: true, total: 2, episodes: [
    { id: 1001, type: 'Episode', airDate: '2026-01-01' },
    { id: 1002, type: 'Episode', airDate: '2026-02-01' },
  ], ...extra });

test('newly appended final episodes remain attached during closure and worker reclaim', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'negev-airing-late-'));
  const dbPath=path.join(root,'requests.sqlite');
  const ledger = openRequestLedger(dbPath);
  const ac=openAcquisitionLedger(dbPath),moves=openPureMoveLedger(dbPath);
  const q=openAcquisitionRequestQueue(dbPath), publish=openHandoffPublishQueue(dbPath,{pureMode:true});
  const p=openRequestProgress(dbPath,{pureMode:true}),audit=new DatabaseSync(dbPath,{readOnly:true});
  t.after(async()=>{
    for (const store of [audit,p,publish,q,moves,ac,ledger]) store.close();
    await rm(root,{recursive:true,force:true});
  });
  const saved = ledger.submit({ requesterId: 1, requestKey: 'late-final',
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      monitorFuture: true, episodeIds: [1001] }, nowMs: 1 });
  const ended = details(42, { endDate: '2026-02-15', episodeCount: 4 });
  const first = await pollAiringWatches({ ledger, today: '2026-02-20',
    nowMs: Date.parse('2026-02-20T00:00:00Z'),
    intervalMs: 0, loadDetail: async () => ended });
  assert.equal(first.results[0].watchClosed, false);
  assert.deepEqual(ledger.getRequest(saved.requestId).episodeIds, [1001, 1002]);
  assert.equal(ledger.listActiveAirings().length, 1);

  const claim=q.claimNext({nowMs:100});
  q.recordResult({requestId:saved.requestId,pass:claim.pass,state:'held',reason:'request_fully_available',checkedMs:101});
  const complete = { ...ended, total: 4, episodes: [...ended.episodes,{ id: 1004, type: 'Episode', airDate: '2026-02-15' },
    { id: 1003, type: 'Episode', airDate: '2026-02-15' }] };
  const second = await pollAiringWatches({ ledger, today: '2026-02-21',
    nowMs: Date.parse('2026-02-21T00:00:00Z'),
    intervalMs: 0, loadDetail: async () => complete });

  assert.equal(second.results[0].watchClosed,true);
  for(const i of [0,1]){
    if(i) for(let j=0;j<2;j++) q.claimNext({nowMs:110+j});
    assert.equal(readRequests(audit,true).requests.get('42:1003')?.[0]?.request,saved.requestId);
    const members=ledger.ownTargets(1,42);
    const states=p.episodeStates(members);
    assert.equal(states.get(1003)?.requestId,saved.requestId);
    assert.equal(states.get(1004)?.requestId,saved.requestId);
    for (const episodeIds of [[1003],[1004,1003]]) {
      const key='retry'+i+'_'+episodeIds.length;
      const input={requesterId:1, requestKey:key,commandKey:key,reuseActiveEpisode:true,
        nowMs:120+i,intent:{state:'ready',kind:'series',anidbId:42,monitorFuture:false,episodeIds}};
      for (const result of [ledger.submit(input),ledger.submit(input),ledger.findSubmission(input)]) {
        assert.equal(result.requestId,saved.requestId);
        assert.equal(result.created,false);
        assert.equal(result.targetIds.length,episodeIds.length);
      }
    }
  }
});
