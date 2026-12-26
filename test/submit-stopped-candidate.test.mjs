import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { buildStoppedTorrentAddForm } from '../src/acquisition/qbittorrent-add-form.mjs';
import { submitStoppedCandidate } from '../src/acquisition/submit-stopped-candidate.mjs';
import { evaluateCompletion } from './helpers/historical-evaluate-completion.mjs';
import { openStartQueue, createStartWorker } from '../src/acquisition/start-queue.mjs';

const info = Buffer.from('d6:lengthi1000e4:name11:Example.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
const bytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
const hash = createHash('sha1').update(info).digest('hex');
const candidate = { indexerId: 7, guid: 'synthetic-release' };
const hostPath = '/srv/negev/staging';
const savePath = `/Downloads/negev/${hash}`;
const prepared = { state: 'prepared_stopped', expected: { hash, category: 'negev', savePath },
  form: buildStoppedTorrentAddForm({ torrentBytes: bytes, savePath, category: 'negev' }) };
const mount = (source, destination, rw = true) => ({ Type: 'bind', Source: source, Destination: destination, RW: rw });
const mounts = { qbittorrent: [mount(hostPath, '/Downloads/negev')],
  shoko: [mount('/srv/library', '/pure')], plex: [mount('/srv/library', '/source-pure', false)] };
const torrent = { hash, category: 'negev', save_path: savePath,
  state: 'stoppedDL', progress: 0, downloaded: 0, amount_left: 1000,
  auto_tmm: false, force_start: false };
const files = [{ index: 0, name: 'Example.mkv', size: 1000, priority: 1, progress: 0 }];
function encode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (typeof value === 'string') return encode(Buffer.from(value));
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'),
    ...value.map(encode), Buffer.from('e')]);
  const entries = Object.entries(value).sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([Buffer.from('d'), ...entries.flatMap(([key, item]) =>
    [encode(key), encode(item)]), Buffer.from('e')]);
}
const passiveInfo = { files: [{ length: 1000, path: ['Example.mkv'] },
  { length: 20, path: ['readme.nfo'] }], name: 'Release',
  'piece length': 16384, pieces: Buffer.alloc(20, 97) };
const passiveBytes = encode({ info: passiveInfo });
const passiveHash = createHash('sha1').update(encode(passiveInfo)).digest('hex');
const passiveSavePath = `/Downloads/negev/${passiveHash}`;
const passivePrepared = { state: 'prepared_stopped',
  expected: { hash: passiveHash, category: 'negev', savePath: passiveSavePath },
  form: buildStoppedTorrentAddForm({ torrentBytes: passiveBytes,
    savePath: passiveSavePath, category: 'negev' }) };
const passiveTorrent = { ...torrent, hash: passiveHash, save_path: passiveSavePath,
  amount_left: 1020 };
const unsafeInfo = { ...passiveInfo, files: [{ length: 1000,
  path: ['Example.mkv'] }, { length: 20, path: ['setup.exe'] }] };
const unsafeHash = createHash('sha1').update(encode(unsafeInfo)).digest('hex');
const unsafeSavePath = `/Downloads/negev/${unsafeHash}`;
const unsafePrepared = { state: 'prepared_stopped',
  expected: { hash: unsafeHash, category: 'negev', savePath: unsafeSavePath },
  form: buildStoppedTorrentAddForm({ torrentBytes: encode({ info: unsafeInfo }),
    savePath: unsafeSavePath, category: 'negev' }) };
const unsafeTorrent = { ...torrent, hash: unsafeHash, save_path: unsafeSavePath,
  amount_left: 1020 };

async function withAttempt(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-submit-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const request = requests.submit({ requesterId: 1, requestKey: 'one', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1001] } });
  const ledger = openAcquisitionLedger(dbPath);
  const reserved = ledger.reserve({ requestId: request.requestId, candidate,
    episodeIds: [1001], nowMs: 200 });
  try { await run({ ledger, attemptId: reserved.attemptId, dbPath }); }
  finally { ledger.close(); requests.close(); await rm(dir, { recursive: true, force: true }); }
}

const options = { candidate, prepared, hostPath, baseUrl: 'http://qbittorrent.internal:8080/',
  sessionId: 'syntheticSID', nowMs: 201,
  inspectMounts: async () => mounts, realpathImpl: async () => hostPath };

test('safe descriptor variants keep exact downloader correspondence and never select documentation', async () => {
  const entries = [
    { length: 1000, path: ['Example.mkv'] },
    { length: 0, path: ['empty.txt'] },
    { attr: 'h', length: 20, path: ['hidden.nfo'] },
    { length: 7, path: [Buffer.from([0x82, 0xa0])], 'path.utf-8': ['notes.txt'] },
    { attr: 'p', length: 7, path: ['_____padding_file_0_'] },
  ];
  const descriptor = { ...passiveInfo, files: entries };
  const currentHash = createHash('sha1').update(encode(descriptor)).digest('hex');
  const currentPath = `/Downloads/negev/${currentHash}`;
  const currentExpected = { ...prepared.expected, hash: currentHash, savePath: currentPath };
  const currentPrepared = { state: 'prepared_stopped', expected: currentExpected,
    form: buildStoppedTorrentAddForm({ torrentBytes: encode({ info: descriptor }),
      savePath: currentPath, category: 'negev' }) };
  const currentTorrent = { ...torrent, hash: currentHash, save_path: currentPath, amount_left: 1034 };
  const fileNames = ['Example.mkv', 'empty.txt', 'hidden.nfo', 'notes.txt'];
  for (const mismatch of [false, true]) await withAttempt(async ({ ledger, attemptId }) => {
    let added = false, exclusions = 0;
    const expectedFiles = fileNames.map((name, index) => ({ name, size: entries[index].length }));
    const observed = () => expectedFiles.map((file, index) => ({
      ...file, name: mismatch && index === 3 ? 'changed.txt' : file.name, index,
      priority: exclusions && index > 0 ? 0 : 1, progress: 0,
    }));
    const result = await submitStoppedCandidate({ ...options, prepared: currentPrepared,
      ledger, attemptId, fetchImpl: async (url, init) => {
        const endpoint = new URL(url).pathname;
        if (endpoint.endsWith('/version')) return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) { added = true; return new Response('Ok.'); }
        if (endpoint.endsWith('/info')) return Response.json(added ? [currentTorrent] : []);
        if (endpoint.endsWith('/properties')) return Response.json({ save_path: currentPath, download_path: '' });
        if (endpoint.endsWith('/files')) return Response.json(observed());
        if (endpoint.endsWith('/filePrio')) {
          assert.equal(init.body.get('id'), '1|2|3');
          assert.equal(init.body.get('priority'), '0');
          exclusions++;
          return new Response('Ok.');
        }
        throw Error(endpoint);
      } });
    assert.deepEqual(ledger.getTorrentSelection(attemptId).files, [...expectedFiles]
      .sort((a, b) => a.name < b.name ? -1 : 1));
    if (mismatch) {
      assert.equal(result.reason, 'metainfo_manifest_mismatch');
      assert.equal(exclusions, 0);
      return;
    }
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.equal(exclusions, 1);
    assert.deepEqual(result.videos, [{ index: 0, name: 'Example.mkv', size: 1000 }]);
    const completed = observed().map(file => file.index === 0
      ? { ...file, progress: 1, is_seed: true } : file);
    assert.deepEqual(evaluateCompletion({ expected: currentExpected, files: completed,
      torrent: { ...currentTorrent, state: 'stoppedUP', progress: 1, amount_left: 0 } }),
    { state: 'complete', files: result.videos, subtitles: [] });
  });
});

test('definitive add refusal releases claims across reopen and permits a fresh exact retry',async()=>withAttempt(async({ledger,attemptId,dbPath})=>{
 let addCalls=0;
 const result=await submitStoppedCandidate({...options,ledger,attemptId,fetchImpl:async input=>{
  const endpoint=new URL(input).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');
  if(endpoint.endsWith('/add')){addCalls++;return new Response(null,{status:403})}
  if(endpoint.endsWith('/info'))return Response.json([]);throw Error(endpoint);
 }});
 assert.equal(result.reason,'provider_http_403');assert.equal(addCalls,1);
 const reopened=openAcquisitionLedger(dbPath);try{
  assert.equal(reopened.getAttempt(attemptId).status,'dispatch_rejected');
  const alternate=reopened.reserve({requestId:1,candidate:{...candidate,guid:'another'},episodeIds:[1001],nowMs:86400201});assert.equal(alternate.state,'reserved');reopened.releaseReserved({attemptId:alternate.attemptId,nowMs:86400202});
  const same=reopened.reserve({requestId:1,candidate,episodeIds:[1001],nowMs:86400203});assert.equal(same.state,'reserved');assert.notEqual(same.attemptId,attemptId);
  let accepted=false;
  const retry=await submitStoppedCandidate({...options,ledger:reopened,attemptId:same.attemptId,nowMs:86400204,fetchImpl:async input=>{
   const endpoint=new URL(input).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/add')){addCalls++;accepted=true;return new Response('Ok.');}
   if(endpoint.endsWith('/info'))return Response.json(accepted?[torrent]:[]);if(endpoint.endsWith('/properties'))return Response.json({save_path:savePath,download_path:''});if(endpoint.endsWith('/files'))return Response.json(files);throw Error(endpoint);
  }});assert.equal(retry.state,'stopped_observed',JSON.stringify(retry));assert.equal(addCalls,2);
 }finally{reopened.close()}
}));

test('a paused real add owns its attempt until observed; recovery never saves a premature hold', async () =>
  withAttempt(async ({ ledger, attemptId, dbPath }) => {
    let enterAdd, finishAdd, added = false, addCalls = 0, starts = 0;
    const entered = new Promise((resolve) => { enterAdd = resolve; });
    const blocked = new Promise((resolve) => { finishAdd = resolve; });
    const queue = openStartQueue(dbPath, { acquisitions: ledger });
    const worker = createStartWorker({ queue, now: () => 300,
      processAttempt: async () => { starts++; return { state: 'held', reason: 'synthetic_check' }; } });
    const submission = submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async (url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint.endsWith('/version')) return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) {
          addCalls++; enterAdd(); await blocked; added = true; return new Response('Ok.');
        }
        if (endpoint.endsWith('/info') && !added) return Response.json([]);
        return Response.json(endpoint.endsWith('/files') ? files :
          endpoint.endsWith('/properties') ? { save_path: savePath, download_path: '' } : [torrent]);
      } });
    try {
      await entered;
      assert.equal(ledger.getAttempt(attemptId).status, 'dispatch_unknown');
      assert.deepEqual(await worker.runOnce(), { state: 'idle' });
      assert.equal(queue.getResult(attemptId), null);
      const duplicate = await submitStoppedCandidate({ ...options, ledger, attemptId });
      assert.equal(duplicate.reason, 'submission_in_progress');
      finishAdd();
      assert.equal((await submission).state, 'stopped_observed');
      assert.equal((await worker.runOnce()).attemptId, attemptId);
      assert.equal(starts, 1);
      assert.equal(addCalls, 1);
    } finally { finishAdd(); await submission; queue.close(); }
  }));

test('submission ownership is released on preflight failure', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    const first = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async () => { throw Error('offline'); } });
    assert.equal(first.reason, 'provider_unavailable');
    const again = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async () => new Response('v4.0.0') });
    assert.equal(again.reason, 'unsupported_qbittorrent_version');
  }));

test('portable stopped add uses configured path and local root gate without Docker socket', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    const saveRoot = '/data/torrents/negev';
    const customPath = `${saveRoot}/${hash}`;
    const customPrepared = { state: 'prepared_stopped',
      expected: { hash, category: 'negev', savePath: customPath },
      form: buildStoppedTorrentAddForm({ torrentBytes: bytes,
        savePath: customPath, saveRoot, category: 'negev' }) };
    let guardCalls = 0;
    let seen = false;
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      prepared: customPrepared, saveRoot, inspectMounts: undefined,
      realpathImpl: undefined,
      verifyStagingRoot: async () => {
        guardCalls++;
        return { state: 'verified_staging_root' };
      },
      fetchImpl: async (url, init) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) {
          seen = true;
          assert.equal(init.body.get('savepath'), customPath);
          return new Response('Ok.');
        }
        if (!seen && endpoint.endsWith('/info')) return Response.json([]);
        return Response.json(endpoint.endsWith('/files') ? files :
          endpoint.endsWith('/properties')
            ? { save_path: customPath, download_path: '' } :
            [{ ...torrent, save_path: customPath }]);
      } });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(guardCalls, 1);
  }));

test('holds before torrent add when qBittorrent cannot prove its stopped-add API version', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    for (const version of ['v4.6.7', 'v5.2.3', 'v5.4.0', 'v6.0.0', 'unknown']) {
      const calls = [];
      const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
        fetchImpl: async (url) => {
          const endpoint = new URL(url).pathname;
          calls.push(endpoint);
          if (endpoint === '/api/v2/app/version') return new Response(version);
          return Response.json([]);
        },
      });
      assert.deepEqual(result, { state: 'held', reason: 'unsupported_qbittorrent_version' });
      assert.deepEqual(calls, ['/api/v2/app/version']);
      assert.equal(ledger.getAttempt(attemptId).status, 'reserved');
    }
  }));

test('one stopped add is durably recorded before POST and exact manifest is reconciled', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const endpoint = new URL(url).pathname;
      calls.push({ endpoint, method: init.method, status: ledger.getAttempt(attemptId).status });
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) {
        assert.equal(init.body.get('stopped'), 'true');
        assert.equal(init.body.get('savepath'), savePath);
        assert.equal(ledger.getAttempt(attemptId).expectedHash, hash);
        return new Response('Ok.');
      }
      if (calls.filter((call) => call.endpoint.endsWith('/info')).length === 1) return Response.json([]);
      return Response.json(endpoint.endsWith('/files') ? files :
        endpoint.endsWith('/properties')
          ? { save_path: savePath, download_path: '' } : [torrent]);
    };
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId, fetchImpl });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(ledger.getAttempt(attemptId).torrentHash, hash);
    assert.deepEqual(calls.map(({ endpoint, method }) => [endpoint, method]), [
      ['/api/v2/app/version', 'GET'],
      ['/api/v2/torrents/info', 'GET'], ['/api/v2/torrents/add', 'POST'],
      ['/api/v2/torrents/info', 'GET'], ['/api/v2/torrents/properties', 'GET'],
      ['/api/v2/torrents/files', 'GET'], ['/api/v2/torrents/info', 'GET'],
      ['/api/v2/torrents/properties', 'GET'], ['/api/v2/torrents/files', 'GET'],
    ]);
    assert.equal(calls[2].status, 'dispatch_unknown');
    const again = await submitStoppedCandidate({ ...options, nowMs: 202, ledger, attemptId,
      fetchImpl: async (url, init) => {
        assert.equal(init.method, 'GET');
        const endpoint = new URL(url).pathname;
        return Response.json(endpoint.endsWith('/files') ? files :
          endpoint.endsWith('/properties')
            ? { save_path: savePath, download_path: '' } : [torrent]);
      } });
    assert.equal(again.state, 'stopped_observed');
  }));

test('a new torrent that finishes metadata checking after initial polls is reconciled without another add', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let added = false;
    let infoReads = 0;
    let addCount = 0;
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async (url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) {
          added = true;
          addCount++;
          return new Response('Ok.');
        }
        if (endpoint.endsWith('/info') && !added) return Response.json([]);
        if (endpoint.endsWith('/info')) {
          const state = Math.floor(infoReads++ / 2) < 7 ? 'metaDL' : 'stoppedDL';
          return Response.json([{ ...torrent, state }]);
        }
        return Response.json(endpoint.endsWith('/files') ? files :
          { save_path: savePath, download_path: '' });
      },
    });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(addCount, 1);
  }));

test('mount exposure or altered torrent bytes hold before any downloader write', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let calls = 0;
    let writes = 0;
    const fetchImpl = async (url, init) => {
      calls++;
      if (init.method !== 'GET') writes++;
      const endpoint = new URL(url).pathname;
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint === '/api/v2/torrents/info') return Response.json([]);
      throw Error('unexpected downloader call');
    };
    assert.deepEqual(await submitStoppedCandidate({ ...options, ledger, attemptId,
      inspectMounts: async () => ({ ...mounts, plex: [mount('/srv', '/source', false)] }), fetchImpl }),
      { state: 'held', reason: 'staging_visible_to_plex' });
    assert.equal(writes, 0);
    assert.deepEqual(await submitStoppedCandidate({ ...options, ledger, attemptId,
      realpathImpl: async () => '/srv/other', fetchImpl }),
      { state: 'held', reason: 'staging_path_not_canonical' });
    assert.equal(writes, 0);
    const reads = calls;
    const altered = { ...prepared, expected: { ...prepared.expected, hash: 'b'.repeat(40) } };
    assert.deepEqual(await submitStoppedCandidate({ ...options, ledger, attemptId,
      prepared: altered, fetchImpl }), { state: 'held', reason: 'prepared_torrent_mismatch' });
    assert.equal(calls, reads);
    assert.equal(writes, 0);
  }));

test('mount exposure during qBittorrent preflight holds before stopped add', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let exposed = false;
    let inspections = 0;
    let posts = 0;
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      inspectMounts: async () => {
        inspections++;
        return exposed ? { ...mounts,
          plex: [mount('/srv', '/source', false)] } : mounts;
      },
      fetchImpl: async (url, init) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint === '/api/v2/torrents/info') {
          exposed = true;
          return Response.json([]);
        }
        if (init.method === 'POST') posts++;
        throw Error('unexpected downloader call');
      },
    });
    assert.deepEqual(result, { state: 'held', reason: 'staging_visible_to_plex' });
    assert.equal(inspections, 1);
    assert.equal(posts, 0);
    assert.equal(ledger.getAttempt(attemptId).status, 'reserved');
  }));

test('uncertain POST response never triggers a second add', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let posts = 0;
    const fetchImpl = async (url, init) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) { posts++; throw Error('connection lost'); }
      return Response.json([]);
    };
    const first = await submitStoppedCandidate({ ...options, ledger, attemptId, fetchImpl });
    assert.deepEqual(first, { state: 'held', reason: 'torrent_unavailable' });
    const again = await submitStoppedCandidate({ ...options, nowMs: 202, ledger, attemptId, fetchImpl });
    assert.deepEqual(again, { state: 'held', reason: 'torrent_unavailable' });
    assert.equal(posts, 1);
    assert.equal(ledger.getAttempt(attemptId).status, 'dispatch_unknown');
  }));

test('reconciles a stopped torrent that appears after the first post-add read', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let posts = 0;
    let infoReads = 0;
    const fetchImpl = async (url, init) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) {
        posts++;
        return new Response('Ok.');
      }
      if (endpoint.endsWith('/info')) {
        infoReads++;
        return Response.json(infoReads <= 2 ? [] : [torrent]);
      }
      if (endpoint.endsWith('/properties')) return Response.json({
        save_path: savePath, download_path: '' });
      if (endpoint.endsWith('/files')) return Response.json(files);
      throw Error('unexpected downloader call');
    };
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(ledger.getAttempt(attemptId).torrentHash, hash);
    assert.equal(posts, 1);
    assert.ok(infoReads >= 4);
  }));

test('a just-added checking torrent gets bounded read-only rechecks before a hold', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let posts = 0;
    let infoReads = 0;
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async (url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) { posts++; return new Response('Ok.'); }
        if (endpoint.endsWith('/info')) {
          infoReads++;
          return Response.json(infoReads === 1 ? [] :
            [{ ...torrent, state: infoReads <= 3 ? 'checkingDL' : 'stoppedDL' }]);
        }
        if (endpoint.endsWith('/properties')) return Response.json({
          save_path: savePath, download_path: '' });
        if (endpoint.endsWith('/files')) return Response.json(files);
        throw Error('unexpected downloader call');
      } });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(posts, 1);
    assert.ok(infoReads >= 5);
  }));

test('a persistently active torrent remains held after bounded reads and one add', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let posts = 0;
    let infoReads = 0;
    const result = await submitStoppedCandidate({ ...options, ledger, attemptId,
      fetchImpl: async (url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) { posts++; return new Response('Ok.'); }
        if (endpoint.endsWith('/info')) {
          infoReads++;
          return Response.json(infoReads === 1 ? [] :
            [{ ...torrent, state: 'downloading' }]);
        }
        if (endpoint.endsWith('/properties')) return Response.json({
          save_path: savePath, download_path: '' });
        if (endpoint.endsWith('/files')) return Response.json(files);
        throw Error('unexpected downloader call');
      } });
    assert.deepEqual(result, { state: 'held', reason: 'not_pristine_stopped' });
    assert.equal(posts, 1);
    assert.equal(infoReads, 43);
    assert.equal(ledger.getAttempt(attemptId).status, 'dispatch_unknown');
  }));

test('excludes only passive extras before accepting a pristine stopped torrent', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let added = false;
    let excluded = false;
    const calls = [];
    const fetchImpl = async (url, init) => {
      const endpoint = new URL(url).pathname;
      calls.push([init.method, endpoint]);
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) { added = true; return new Response('Ok.'); }
      if (endpoint.endsWith('/filePrio')) {
        assert.equal(added, true);
        assert.equal(init.body.get('hash'), passiveHash);
        assert.equal(init.body.get('id'), '1');
        assert.equal(init.body.get('priority'), '0');
        excluded = true;
        return new Response('Ok.');
      }
      if (!added) return Response.json([]);
      if (endpoint.endsWith('/properties')) return Response.json({
        save_path: passiveSavePath, download_path: '' });
      if (endpoint.endsWith('/files')) return Response.json([files[0], {
        index: 1, name: 'readme.nfo', size: 20,
        priority: excluded ? 0 : 1, progress: 0,
      }]);
      return Response.json([passiveTorrent]);
    };
    const result = await submitStoppedCandidate({ ...options,
      prepared: passivePrepared, ledger,
      attemptId, fetchImpl });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(excluded, true);
    assert.equal(calls.filter(([method, endpoint]) =>
      method === 'POST' && endpoint.endsWith('/filePrio')).length, 1);
    assert.deepEqual(result.videos, [{ index: 0,
      name: 'Example.mkv', size: 1000 }]);
  }));

test('excludes a specifically unplanned NCOP clip and checksum before starting', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    const clipInfo = { ...passiveInfo, files: [
      { length: 1000, path: ['Example.mkv'] },
      { length: 200, path: ['NCOP.mkv'] },
      { length: 20, path: ['checksums.md5'] },
    ] };
    const clipHash = createHash('sha1').update(encode(clipInfo)).digest('hex');
    const clipSavePath = `/Downloads/negev/${clipHash}`;
    const clipPrepared = { state: 'prepared_stopped',
      expected: { hash: clipHash, category: 'negev', savePath: clipSavePath },
      form: buildStoppedTorrentAddForm({ torrentBytes: encode({ info: clipInfo }),
        savePath: clipSavePath, category: 'negev' }) };
    let added = false;
    let excluded = false;
    const fetchImpl = async (url, init) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) { added = true; return new Response('Ok.'); }
      if (endpoint.endsWith('/filePrio')) {
        assert.equal(init.body.get('id'), '1|2');
        excluded = true;
        return new Response('Ok.');
      }
      if (!added) return Response.json([]);
      if (endpoint.endsWith('/properties')) return Response.json({
        save_path: clipSavePath, download_path: '' });
      if (endpoint.endsWith('/files')) return Response.json([
        files[0],
        { index: 1, name: 'NCOP.mkv', size: 200,
          priority: excluded ? 0 : 1, progress: 0 },
        { index: 2, name: 'checksums.md5', size: 20,
          priority: excluded ? 0 : 1, progress: 0 },
      ]);
      return Response.json([{ ...torrent, hash: clipHash,
        save_path: clipSavePath, amount_left: 1220 }]);
    };
    const result = await submitStoppedCandidate({ ...options, ledger,
      attemptId, prepared: clipPrepared, plannedFileNames: ['Example.mkv'], fetchImpl });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(excluded, true);
    assert.deepEqual(result.videos, [{ index: 0, name: 'Example.mkv', size: 1000 }]);
  }));

test('unsafe extra file never receives a priority write or torrent start', async () =>
  withAttempt(async ({ ledger, attemptId }) => {
    let added = false;
    let priorityWrites = 0;
    const fetchImpl = async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
      if (endpoint.endsWith('/add')) { added = true; return new Response('Ok.'); }
      if (endpoint.endsWith('/filePrio')) { priorityWrites++; return new Response('Ok.'); }
      if (!added) return Response.json([]);
      if (endpoint.endsWith('/properties')) return Response.json({
        save_path: unsafeSavePath, download_path: '' });
      if (endpoint.endsWith('/files')) return Response.json([files[0], {
        index: 1, name: 'setup.exe', size: 20, priority: 1, progress: 0,
      }]);
      return Response.json([unsafeTorrent]);
    };
    const result = await submitStoppedCandidate({ ...options,
      prepared: unsafePrepared, ledger,
      attemptId, fetchImpl });
    assert.deepEqual(result, { state: 'held', reason: 'unsafe_file' });
    assert.equal(priorityWrites, 0);
    assert.equal(added, false, 'reject unsafe descriptor content before any add');
    assert.equal(ledger.getAttempt(attemptId).status, 'reserved');
  }));

test('fresh 18+ authorization prevents any downloader add POST', async () => withAttempt(async ({ ledger, attemptId }) => {
 let adds=0,checks=0;
 const result=await submitStoppedCandidate({...options,ledger,attemptId,
  authorizeRequest:async()=>{checks++;return {state:'held',reason:'adult_access_disabled'};},
  fetchImpl:async input=>{const endpoint=new URL(input).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/info'))return Response.json([]);if(endpoint.endsWith('/add')){adds++;return new Response('Ok.');}throw Error(endpoint);}});
 assert.deepEqual(result,{state:'held',reason:'adult_access_disabled'});assert.equal(checks,1);assert.equal(adds,0);assert.equal(ledger.getAttempt(attemptId).status,'reserved');
}));

test('mounts are rechecked after asynchronous 18+ authorization before adding a torrent',async()=>withAttempt(async({ledger,attemptId})=>{
 let exposed=false,adds=0;
 const result=await submitStoppedCandidate({...options,ledger,attemptId,
 authorizeRequest:async()=>{exposed=true;return {state:'authorized',restricted:false};},
 inspectMounts:async()=>exposed?{...mounts,shoko:[...mounts.shoko,mount(hostPath,'/import')]}:mounts,
 fetchImpl:async input=>{const endpoint=new URL(input).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/info'))return Response.json([]);if(endpoint.endsWith('/add')){adds++;return new Response('Ok.');}throw Error(endpoint);}});
 assert.equal(result.state,'held');assert.equal(adds,0);
}));
