import assert from 'node:assert/strict';
import test from 'node:test';
import { observeTorrentCompletion } from '../src/acquisition/qbittorrent-observation.mjs';

const expected = { hash: 'a'.repeat(40), category: 'negev-test', savePath: '/staging' };
const config = { baseUrl: 'http://qbittorrent.internal:8080', sessionId: 'syntheticSID', expected };
const torrent = { ...expected, save_path: '/staging', state: 'uploading', progress: 1, amount_left: 0,
  auto_tmm: false, force_start: false };
const files = [{ index: 0, name: 'Example/01.mkv', size: 1000, progress: 1, priority: 1, is_seed: true }];
const properties = { save_path: '/staging', download_path: '' };

test('reads only one exact torrent, then rechecks state', async () => {
  const calls = [];
  const result = await observeTorrentCompletion({ ...config, fetchImpl: async (url, init) => {
    const parsed = new URL(url);
    calls.push({ parsed, init });
    return { status: 200, text: async () => JSON.stringify(parsed.pathname.endsWith('/files')
      ? files : parsed.pathname.endsWith('/properties') ? properties : [torrent]) };
  } });
  assert.deepEqual(calls.map((call) => call.parsed.pathname), [
    '/api/v2/torrents/info', '/api/v2/torrents/properties',
    '/api/v2/torrents/info', '/api/v2/torrents/properties',
  ]);
  assert.equal(calls[0].parsed.searchParams.get('hashes'), expected.hash);
  assert.equal(calls[1].parsed.searchParams.get('hash'), expected.hash);
  assert.equal(calls.every((call) => call.init.method === 'GET' &&
    call.init.headers.Cookie === 'SID=syntheticSID' && call.init.redirect === 'manual'), true);
  assert.deepEqual(result, { state: 'complete' });
});

test('missing torrent, changed state hold', async () => {
  const respond = (items) => async () => ({ status: 200, text: async () => JSON.stringify(items.shift()) });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[]]) }), { state: 'held', reason: 'torrent_unavailable' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[torrent], properties,
      [{ ...torrent, state: 'downloading' }], properties]) }),
  { state: 'held', reason: 'torrent_changed' });
});

test('reports only a bounded exact-owner transfer observation while the torrent changes', async () => {
  const snapshots = [];
  const moving = { ...torrent, state: 'downloading', progress: 0.375,
    amount_left: 625, eta: 120, dlspeed: 512 };
  const later = { ...moving, progress: 0.4, amount_left: 600,
    eta: 110, dlspeed: 640 };
  const respond = (items) => async () => ({ status: 200,
    text: async () => JSON.stringify(items.shift()) });
  const result = await observeTorrentCompletion({ ...config,
    onTransfer: (snapshot) => snapshots.push(snapshot),
    fetchImpl: respond([[moving], properties, [later], properties]) });
  assert.deepEqual(result, { state: 'held', reason: 'incomplete' });
  assert.deepEqual(snapshots, [{ progressBasisPoints: 4000,
    etaSeconds: 110, speedBytesPerSecond: 640, transferState: 'active' }]);
  snapshots.length = 0;
  await observeTorrentCompletion({ ...config,
    onTransfer: (snapshot) => snapshots.push(snapshot),
    fetchImpl: respond([[{ ...moving, category: 'other' }], properties,
      [{ ...later, category: 'other' }], properties]) });
  assert.deepEqual(snapshots, []);
});

test('completed seeding state may change while the exact registration stays stable', async () => {
  const respond = (items) => async () => ({ status: 200,
    text: async () => JSON.stringify(items.shift()) });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[torrent], properties,
      [{ ...torrent, state: 'stalledUP' }], properties]) }),
  { state: 'complete' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[{ ...torrent, state: 'downloading' }], properties,
      [torrent], properties]) }),
  { state: 'held', reason: 'torrent_changed' });
});

test('native completion requires a stopped completed torrent on both observations', async () => {
  const respond = (items) => async () => ({ status: 200,
    text: async () => JSON.stringify(items.shift()) });
  assert.deepEqual(await observeTorrentCompletion({ ...config, requireStopped: true,
    fetchImpl: respond([[torrent], properties, [torrent], properties]) }),
  { state: 'held', reason: 'torrent_not_stopped' });
  const stopped = { ...torrent, state: 'stoppedUP' };
  assert.deepEqual(await observeTorrentCompletion({ ...config, requireStopped: true,
    fetchImpl: respond([[stopped], properties,
      [stopped], properties]) }),
  { state: 'complete' });
});

test('completion holds if incomplete storage points outside staging or changes', async () => {
  const respond = (items) => async () => ({ status: 200, text: async () => JSON.stringify(items.shift()) });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[torrent], { ...properties, download_path: '/public/Import' },
      [torrent], { ...properties, download_path: '/public/Import' }]) }),
  { state: 'held', reason: 'incomplete_path_outside_staging' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[torrent], properties,
      [torrent], { ...properties, download_path: '/staging' }]) }),
  { state: 'held', reason: 'storage_path_changed' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: respond([[torrent], {}, [torrent], {}]) }),
  { state: 'held', reason: 'storage_path_unverified' });
});

test('invalid authentication and provider errors never authorize completion', async () => {
  await assert.rejects(() => observeTorrentCompletion({ ...config, sessionId: 'bad;cookie',
    fetchImpl: async () => { throw Error('must not call'); } }), TypeError);
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: async () => ({ status: 403 }) }), { state: 'held', reason: 'provider_http_403' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: async () => { throw new DOMException('timed out', 'TimeoutError'); } }),
  { state: 'held', reason: 'provider_timeout' });
  assert.deepEqual(await observeTorrentCompletion({ ...config,
    fetchImpl: async () => ({ status: 200, text: async () => '{' }) }),
  { state: 'held', reason: 'provider_invalid_response' });
});

test('completion-transition retry never accepts a changed owner, or path',async()=>{
 const moving={...torrent,state:'downloading',progress:0.99,amount_left:10};
 const partial=files.map(f=>({...f,progress:0.99,is_seed:false}));
 for(const mutation of ['owner','path']){
   const after=mutation==='owner'?{...torrent,category:'foreign'}:torrent;
   const afterPath=mutation==='path'?{...properties,save_path:'/foreign'}:properties;
   const values=[[moving],properties,[after],afterPath];
   const r=await observeTorrentCompletion({...config,fetchImpl:async()=>Response.json(values.shift())});
   assert.equal(r.state,'held');assert.notEqual(r.reason,'completion_transition',mutation);
 }
});
