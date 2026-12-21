import { historicalIntent } from './legacy-stall-intent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { stoppedPack } from './helpers/stopped-pack.mjs';
import { openStartQueue } from '../src/acquisition/start-queue.mjs';
import { listOperationalReview } from '../src/acquisition/operational-review.mjs';
import { runPrestartMismatchRetirement } from '../src/acquisition/run-prestart-mismatch-retirement.mjs';
import { deletePrestartMismatchTorrent } from '../src/acquisition/delete-prestart-mismatch-torrent.mjs';
import { retirePrestartMismatchAbsent } from '../src/acquisition/retire-prestart-mismatch-absent.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { deleteAccount } from '../src/auth/delete-account.mjs';

for (const sent of [false, true]) {
  test(`reenabling an owner after a restart preserves the removal send boundary (sent=${sent})`, async t => {
    const x = await stoppedPack(t, { selected: [1, 2], priorityFailure: 'none' });
    await x.submit();
    const accounts = openAccountLedger(x.dbPath, { now: () => 90 });
    let queue;
    try {
      const admin = await accounts.bootstrapAdmin({ username: 'Admin', password: 'fixture-admin-passphrase' });
      const invite = accounts.createInvite({ adminUserId: admin.id, expiresMs: 1000 });
      const owner = await accounts.registerInvite({ code: invite.code, username: 'Former',
        password: 'fixture-former-passphrase' });
      const db = new DatabaseSync(x.dbPath);
      try { db.prepare('UPDATE requests SET requester_id=? WHERE id=?').run(owner.id, x.requestId); }
      finally { db.close(); }
      const account = { adminUserId: admin.id, userId: owner.id };
      assert.equal(accounts.setDisabled({ ...account, disabled: true }).state, 'updated');
      queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
      assert.equal(queue.recordReleaseRequest({ attemptId: x.attemptId, actorId: admin.id,
        nowMs: x.state.clock }).state, 'release_recorded');
      const intent = { attemptId: x.attemptId, hash: x.hash, nowMs: x.state.clock };
      assert.equal(x.ledger.requestPrestartMismatchRetirement(intent).state, 'retirement_requested');
      if (sent) assert.equal(x.ledger.beginPrestartMismatchDelete(intent).sendNow, true);
      queue.close();
      queue = null;
      assert.equal(accounts.setDisabled({ ...account, disabled: false }).state, 'updated');
      x.reopen();
      queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
      const next = queue.claimNext({ nowMs: x.state.clock });
      if (sent) {
        assert.equal(next.state, 'idle');
        assert.equal(x.ledger.getStalledRetirementIntent(x.attemptId).status, 'delete_unknown');
      } else {
        assert.equal(next.attemptId, x.attemptId, 'the normal guarded start check can resume');
        assert.equal(x.ledger.getStalledRetirementIntent(x.attemptId), null);
        assert.equal(x.ledger.getStart(x.attemptId), null);
      }
    } finally {
      queue?.close();
      accounts.close();
    }
  });
}

test('admin safely releases a disabled owner’s observed but never-started torrent', async t => {
  const x = await stoppedPack(t, { selected: [1, 2], priorityFailure: 'none' });
  await x.submit();
  x.torrent.content_path = x.torrent.save_path + '/Example';
  const accounts = openAccountLedger(x.dbPath, { now: () => 90 });
  let queue;
  try {
    const admin = await accounts.bootstrapAdmin({ username: 'Admin', password: 'fixture-admin-passphrase' });
    const invite = accounts.createInvite({ adminUserId: admin.id, expiresMs: 1000 });
    const owner = await accounts.registerInvite({ code: invite.code, username: 'Former',
      password: 'fixture-former-passphrase' });
    const ownership = new DatabaseSync(x.dbPath);
    ownership.prepare('UPDATE requests SET requester_id=? WHERE id=?').run(owner.id, x.requestId);
    ownership.close();
    const account = { adminUserId: admin.id, userId: owner.id };
    assert.equal(accounts.setDisabled({ ...account, disabled: true }).state, 'updated');
    assert.deepEqual(deleteAccount(x.dbPath, account), { state: 'held', reason: 'acquisition_unsettled' });
    x.reopen();
    queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
    const empty = { listReviewNeeded: () => [] };
    const review = () => listOperationalReview({ acquisitions: x.ledger,
      startQueue: queue, completionQueue: empty, publishQueue: empty }).items;
    assert.deepEqual(queue.claimNext({ nowMs: x.state.clock }), { state: 'idle' });
    assert.deepEqual(review().map(item => [item.attemptId, item.stage, item.reason]),
      [[x.attemptId, 'start_hold', 'request_owner_unavailable']]);
    assert.deepEqual(queue.retryReview({ attemptId: x.attemptId, actorId: admin.id, nowMs: x.state.clock }),
      { state: 'held', reason: 'not_in_review' });
    assert.equal(queue.recordReleaseRequest({ attemptId: x.attemptId, actorId: admin.id,
      nowMs: x.state.clock }).state, 'release_recorded');
    assert.equal(x.ledger.getAttempt(x.attemptId).status, 'torrent_observed');

    let writes = 0;
    let authorized = false;
    const fetchImpl = async (url, init) => {
      if (new URL(url).pathname.endsWith('/delete')) {
        writes++;
        assert.equal(new URLSearchParams(init.body).get('deleteFiles'), 'false');
        x.state.added = false;
        return new Response('');
      }
      return x.fetchImpl(url, init);
    };
    const lstatImpl = async () => { throw Object.assign(Error('absent'), { code: 'ENOENT' }); };
    const run = () => runPrestartMismatchRetirement({ ledger: x.ledger, attemptId: x.attemptId,
      hash: x.hash, baseUrl: 'http://qbit.invalid/', stagingRoot: '/staging', saveRoot: x.saveRoot,
      verifyStagingRoot: x.verifyStagingRoot, authorizeAction: () => authorized,
      sessionGate: { get: async () => ({ state: 'authenticated', sessionId: 'syntheticSID' }) },
      now: () => x.state.clock,
      deleteImpl: input => deletePrestartMismatchTorrent({ ...input, fetchImpl, lstatImpl }),
      reconcileImpl: input => retirePrestartMismatchAbsent({ ...input, fetchImpl, lstatImpl }),
    });
    assert.deepEqual(await run(), { state: 'held', reason: 'account_access_changed' });
    assert.equal(writes, 0);
    authorized = true;
    assert.equal((await run()).state, 'retired_prestart_mismatch');
    assert.equal(writes, 1);
    assert.deepEqual(review(), []);
    assert.equal(deleteAccount(x.dbPath, account).state, 'deleted');
    assert.equal(x.ledger.getAttempt(x.attemptId).status, 'retired_prestart_mismatch');
    assert.equal(x.requests.getRequest(x.requestId).watchClosed, true);
  } finally {
    queue?.close();
    accounts.close();
  }
});

for (const obstruction of ['none', 'provider', 'mount', 'bytes', 'torrent']) test(`uncertain removal remains actionable across restart and checks ${obstruction}`, async t => {
  const x = await stoppedPack(t, { selected: [1, 2], priorityFailure: 'none' });
  await x.submit();
  x.torrent.content_path = x.torrent.save_path + '/Example';
  const queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
  try {
    const claim = queue.claimNext({ nowMs: x.state.clock });
    queue.recordResult({ ...claim, state: 'held', reason: 'related_installment_mismatch', checkedMs: x.state.clock });
  } finally { queue.close(); }
  let deletes = 0, failingObservation = true;
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname.endsWith('/delete')) { deletes++; x.state.added = false; return new Response(''); }
    if (!x.state.added && failingObservation) return new Response(null, { status: 503 });
    return x.fetchImpl(url, init);
  };
  const lstatImpl = async () => { throw Object.assign(Error('absent'), { code: 'ENOENT' }); };
  const config = { authorizeAction:()=>true, ledger: x.ledger, attemptId: x.attemptId, hash: x.hash, baseUrl: 'http://qbit.invalid/',
    stagingRoot: '/staging', saveRoot: x.saveRoot, verifyStagingRoot: x.verifyStagingRoot,
    sessionGate: { get: async () => ({ state: 'authenticated', sessionId: 'syntheticSID' }) }, now: () => x.state.clock };
  const first = await runPrestartMismatchRetirement({ ...config,
    deleteImpl: input => deletePrestartMismatchTorrent({ ...input, fetchImpl, lstatImpl }),
    reconcileImpl: input => retirePrestartMismatchAbsent({ ...input, fetchImpl, lstatImpl }) });
  assert.equal(first.state, 'held'); assert.equal(deletes, 1, JSON.stringify(first));
  x.reopen();
  const empty = { listReviewNeeded: () => [] };
  const review = () => listOperationalReview({ acquisitions: x.ledger, startQueue: empty, completionQueue: empty, publishQueue: empty });
  assert.deepEqual(review().items, [{ attemptId: x.attemptId, requestId: x.requestId, anidbId: 42,
    stage: 'removal_hold', reason: 'removal_unconfirmed', observedMs: x.state.clock }]);
  assert.ok(!JSON.stringify(review()).includes(x.hash));
  const { reconcilePendingRemoval } = await import('../src/acquisition/reconcile-pending-removal.mjs');
  failingObservation = obstruction === 'provider';
  x.state.mountReady = obstruction !== 'mount';
  x.state.added = obstruction === 'torrent';
  const result = await reconcilePendingRemoval({ ...config, ledger: x.ledger, fetchImpl,
    lstatImpl: obstruction === 'bytes' ? async () => ({ isDirectory: () => false, isSymbolicLink: () => false }) : lstatImpl });
  if (obstruction === 'none') {
    assert.equal(result.state, 'retired_prestart_mismatch', JSON.stringify(result));
    assert.deepEqual(review().items, []);
  } else { assert.equal(result.state, 'held'); assert.equal(review().items.length, 1); }
  assert.equal(deletes, 1, 'a recheck must never send a second delete');
});

test('an uncertain started removal rechecks without repeating the delete', async t => {
  const x = await stoppedPack(t, { selected: [1, 2], priorityFailure: 'none' });
  await x.submit(); await x.start();
  assert.equal(historicalIntent(x.dbPath, {attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock}).state,'retirement_requested');
  assert.equal(historicalIntent(x.dbPath, {attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock}, true).sendNow,true);
  x.state.added=false; x.reopen();
  const { reconcilePendingRemoval } = await import('../src/acquisition/reconcile-pending-removal.mjs');
  let writes=0;
  const result=await reconcilePendingRemoval({authorizeAction:()=>true,ledger:x.ledger,attemptId:x.attemptId,baseUrl:'http://qbit.invalid/',
    stagingRoot:'/staging',verifyStagingRoot:x.verifyStagingRoot,now:()=>x.state.clock,
    sessionGate:{get:async()=>({state:'authenticated',sessionId:'syntheticSID'})},
    fetchImpl:async(url,init)=>{if(init.method!=='GET')writes++;return x.fetchImpl(url,init);},
    lstatImpl:async()=>{throw Object.assign(Error('absent'),{code:'ENOENT'});} });
  assert.equal(result.state,'retired_stalled',JSON.stringify(result)); assert.equal(writes,0);
  assert.deepEqual(x.ledger.listPendingRemovalReview(),[]);
});

for(const started of [false,true])test(`removal confirmation refuses an admin revoked during its final read (started=${started})`,async t=>{
 const x=await stoppedPack(t,{selected:[1,2],priorityFailure:'none'});await x.submit();
 if(started){await x.start();historicalIntent(x.dbPath, {attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock});historicalIntent(x.dbPath, {attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock}, true);}
 else{const queue=openStartQueue(x.dbPath,{acquisitions:x.ledger});try{const claim=queue.claimNext({nowMs:x.state.clock});queue.recordResult({...claim,state:'held',reason:'related_installment_mismatch',checkedMs:x.state.clock});}finally{queue.close();}x.ledger.requestPrestartMismatchRetirement({attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock});x.ledger.beginPrestartMismatchDelete({attemptId:x.attemptId,hash:x.hash,nowMs:x.state.clock});}
 x.state.added=false;let reads=0,allowed=true;
 const {reconcilePendingRemoval}=await import('../src/acquisition/reconcile-pending-removal.mjs');
 const result=await reconcilePendingRemoval({ledger:x.ledger,attemptId:x.attemptId,baseUrl:'http://qbit.invalid/',stagingRoot:'/staging',verifyStagingRoot:x.verifyStagingRoot,now:()=>x.state.clock,
  authorizeAction:()=>allowed,sessionGate:{get:async()=>({state:'authenticated',sessionId:'syntheticSID'})},fetchImpl:x.fetchImpl,
  lstatImpl:async()=>{if(++reads===2)allowed=false;throw Object.assign(Error('absent'),{code:'ENOENT'});}});
 assert.equal(result.state,'held',JSON.stringify(result));assert.equal(x.ledger.getAttempt(x.attemptId).status,'torrent_observed');assert.equal(x.ledger.listPendingRemovalReview().length,1);
});
