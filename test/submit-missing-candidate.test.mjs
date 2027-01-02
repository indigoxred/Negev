import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { submitMissingCandidate } from '../src/acquisition/submit-missing-candidate.mjs';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { prepareStoppedCandidate } from '../src/acquisition/prepare-stopped-candidate.mjs';
import { createAcquisitionRequestProcessor } from
  '../src/acquisition/acquisition-request-processor.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker } from
  '../src/acquisition/acquisition-request-queue.mjs';

const info = Buffer.from('d6:lengthi1000e4:name6:01.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
const bytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
const hash = createHash('sha1').update(info).digest('hex');
const savePath = `/Downloads/negev/${hash}`;
const candidate = { indexerId: 3, guid: 'release-1', title: 'Example 01', size: 1000 };
const proxy = 'http://prowlarr.internal:9696/3/download?apikey=syntheticKey&link=abc123&file=Example';
const hostPath = '/srv/negev/staging';
const mount = (Source, Destination, RW = true) => ({ Type: 'bind', Source, Destination, RW });
const mounts = { qbittorrent: [mount(hostPath, '/Downloads/negev')],
  shoko: [mount('/srv/library', '/pure')],
  plex: [mount('/srv/library', '/source-pure', false)] };
const torrent = { hash, category: 'negev', save_path: savePath,
  state: 'stoppedDL', progress: 0, downloaded: 0, amount_left: 1000,
  auto_tmm: false, force_start: false };
const files = [{ index: 0, name: '01.mkv', size: 1000, priority: 1, progress: 0 }];
const baseDetail = { state: 'details', complete: true, total: 2,
  anidbId: 42, kind: 'series', title: 'Example', restricted: false,
  episodes: [{ id: 1001, number: 1, type: 'Episode' },
    { id: 1002, number: 2, type: 'Episode' }] };

async function withLedgers(run, intent = { state: 'ready', anidbId: 42,
  kind: 'series', monitorFuture: false, episodeIds: [1001, 1002] }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-coordinate-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'one', nowMs: 100,
    intent });
  const ledger = openAcquisitionLedger(dbPath);
  try { await run({ request: requests.getRequest(saved.requestId), requests, ledger, dbPath }); }
  finally { ledger.close(); requests.close(); await rm(dir, { recursive: true, force: true }); }
}

function options({ request, ledger, readEvidence, prowlarrFetch, qbittorrentFetch,
  inspectMounts = async () => mounts }) {
  return { request, candidate, detail: baseDetail, episodeIds: [1001],
    plannedFiles: [{ name: '01.mkv', size: 1000, episodeIds: [1001] }], readEvidence,
    publicLibraryIds: [102], ledger, now: () => 201,
    prowlarr: { baseUrl: 'http://prowlarr.internal:9696/', apiKey: 'syntheticKey',
      query: 'Example', indexerIds: [3], fetchImpl: prowlarrFetch },
    qbittorrent: { hostPath, baseUrl: 'http://qbittorrent.internal:8080/',
      sessionId: 'syntheticSID', inspectMounts, realpathImpl: async () => hostPath,
      fetchImpl: qbittorrentFetch } };
}

test('a title with unknown age flag cannot reach Prowlarr or qBittorrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => { providerCalls++; },
      qbittorrentFetch: async () => { providerCalls++; } });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      detail: { ...baseDetail, restricted: null } }),
    { state: 'held', reason: 'restricted_or_unverified' });
    assert.equal(providerCalls, 0);
  }));

test('a request target removed from fresh AniDB detail holds before provider reads', async () =>
  withLedgers(async ({ request, ledger }) => {
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => { providerCalls++; },
      qbittorrentFetch: async () => { providerCalls++; } });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      detail: { ...baseDetail, total: 1,
        episodes: [baseDetail.episodes[0]] } }),
    { state: 'held', reason: 'target_missing' });
    assert.equal(providerCalls, 0);
  }));

function absent() {
  return { anidbId: 42, episodeIds: [1001], observedAtMs: 200,
    importFence: { state: 'settled', anidbId: 42, episodeIds: [1001],
      beforeObservedAtMs: 199, afterObservedAtMs: 200 },
    shoko: { state: 'ok', complete: true, files: [] },
    plex: { state: 'ok', complete: true, sourceVerified: true,
      libraryIds: [102], parts: [] } };
}

function prowlarrFetch() {
  let calls = 0;
  return async () => ++calls === 1
    ? Response.json([{ ...candidate, protocol: 'torrent', downloadUrl: proxy }])
    : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } });
}

function qbittorrentFetch(calls, emptyInfoReads = 1) {
  return async (url, init) => {
    const endpoint = new URL(url).pathname;
    calls.push({ endpoint, method: init.method });
    if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
    if (endpoint.endsWith('/add')) return new Response('Ok.');
    if (endpoint.endsWith('/info') &&
        calls.filter((call) => call.endpoint.endsWith('/info')).length <= emptyInfoReads) {
      return Response.json([]);
    }
    return Response.json(endpoint.endsWith('/files') ? files :
      endpoint.endsWith('/properties')
        ? { save_path: savePath, download_path: '' } : [torrent]);
  };
}

test('one exact missing target is reserved then submitted stopped once', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    const result = await submitMissingCandidate(input);
    assert.equal(result.state, 'stopped_observed');
    assert.equal(result.hash, hash);
    assert.deepEqual(ledger.getAttempt(result.attemptId).episodeIds, [1001]);
    assert.deepEqual(ledger.getFilePlan(result.attemptId), input.plannedFiles);
    assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
  }));

test('registered submission rechecks the same descriptor and preserves its digest through dispatch', async () => {
  const pinned = 'A'.repeat(32);
  for (const [proof, reason] of [[null, 'provider_unavailable'], ['B'.repeat(32), 'file_plan_mismatch'], [pinned, null]]) {
    await withLedgers(async ({ request, ledger }) => {
      const calls = [];
      const input = options({ request, ledger, readEvidence: async () => absent(),
        prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls, 2) });
      const plannedFiles = [{ ...input.plannedFiles[0], registeredEd2k: pinned }];
      const result = await submitMissingCandidate({ ...input, plannedFiles, expectedHash: hash,
        searchQuery: 'Example Side Story',
        detail: { ...baseDetail, title: 'Example Side Story', total: 1, page: 1, nextPage: null,
          episodes: [baseDetail.episodes[0]] },
        readRegisteredIdentity: async () => proof });
      if (reason) {
        assert.equal(result.reason, reason);
        assert.equal(calls.length, 0);
      } else {
        assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
        assert.deepEqual(ledger.getFilePlan(result.attemptId), plannedFiles);
        assert.equal(calls.filter(call => call.endpoint.endsWith('/add')).length, 1);
      }
    }, { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1001] });
  }
});

test('a registered OVA pack reserves both exact files together and disables the unrelated season file', async () => {
  await withLedgers(async ({ request, ledger }) => {
    const { encode } = await import('./helpers/stopped-pack.mjs');
    const names = ['Example OVA - 01 [AABBCCDD].mkv', 'Example OVA - 02 [AABBCCEE].mkv', 'Example - 03.mkv'];
    const raw = { name: 'Example Pack', files: names.map(name => ({ length: 1000, path: [name] })),
      'piece length': 16384, pieces: Buffer.alloc(20, 97) };
    const metainfo = encode({ info: raw });
    const packHash = createHash('sha1').update(encode(raw)).digest('hex');
    const root = '/Downloads/negev/' + packHash;
    const chosen = { ...candidate, title: 'Example TV and OVA', size: 3000 };
    const liveFiles = names.map((name, index) => ({ name, index, size: 1000, progress: 0, priority: 1 }));
    const selected = names.slice(0, 2).map((name, index) => ({
      name, size: 1000, episodeIds: [1001 + index], registeredEd2k: (index ? 'B' : 'A').repeat(32),
    }));
    let adds = 0;
    const input = options({ request, ledger, readEvidence: async () => ({
      ...absent(), episodeIds: [1001, 1002],
      importFence: { ...absent().importFence, episodeIds: [1001, 1002] },
    }), prowlarrFetch: async url => new URL(url).pathname.endsWith('/search')
      ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
      : new Response(metainfo, { headers: { 'content-type': 'application/x-bittorrent' } }),
    qbittorrentFetch: async (url, init) => {
      const endpoint = new URL(url).pathname;
      if (endpoint.endsWith('/version')) return new Response('v5.3.0');
      if (endpoint.endsWith('/info')) return Response.json(adds
        ? [{ ...torrent, hash: packHash, save_path: root, amount_left: 3000 }] : []);
      if (endpoint.endsWith('/add')) { adds++; return new Response('Ok.'); }
      if (endpoint.endsWith('/files')) return Response.json(liveFiles);
      if (endpoint.endsWith('/properties')) return Response.json({ save_path: root, download_path: '' });
      if (endpoint.endsWith('/filePrio')) {
        const form = new URLSearchParams(init.body);
        for (const index of form.get('id').split('|')) liveFiles[Number(index)].priority = Number(form.get('priority'));
        return new Response('');
      }
      throw new Error('Unexpected qBittorrent path ' + endpoint);
    } });
    const outcome = await submitMissingCandidate({ ...input, request: { ...request, linkedExtraWork: true },
      candidate: chosen, detail: { ...baseDetail, format: 'OVA', page: 1, nextPage: null },
      episodeIds: [1001, 1002], plannedFiles: selected, expectedHash: packHash,
      readRegisteredIdentity: async ({ file }) => selected.find(value =>
        value.name === file.name && value.episodeIds[0] === file.episodeIds[0])?.registeredEd2k,
    });
    assert.equal(outcome.state, 'stopped_observed', JSON.stringify(outcome));
    assert.equal(adds, 1);
    assert.deepEqual(ledger.getFilePlan(outcome.attemptId), selected);
    assert.deepEqual(liveFiles.map(file => file.priority), [1, 1, 0]);
  });
});

test('a first-time request refreshes its qBittorrent session after final evidence', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    let finalEvidenceRead = false;
    const input = options({ request, ledger, readEvidence: async () => {
      finalEvidenceRead = true;
      return absent();
    },
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: async () => {
        throw new Error('old session must not be used');
      } });
    const result = await submitMissingCandidate({ ...input,
      renewQbittorrent: async (sid) => {
        assert.equal(finalEvidenceRead, true);
        assert.equal(sid, 'syntheticSID');
        return { state: 'authenticated', sessionId: 'freshSID',
          fetchImpl: qbittorrentFetch(calls) };
      },
    });
    assert.equal(result.state, 'stopped_observed');
    assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
  }));

test('server submission rejects a related installment before reserving or adding a torrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    const qbitCalls = [];
    const sideStory = { ...candidate, title: 'Example: Side Story - 01' };
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async (url) => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...sideStory, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: qbittorrentFetch(qbitCalls) });
    const result = await submitMissingCandidate({ ...input,
      candidate: sideStory,
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
        items: [{ anidbId: 43, title: 'Example: Side Story', relation: 'SideStory' }] }),
    });
    assert.deepEqual(result, { state: 'held', reason: 'related_installment_mismatch', inspectionRejected: true });
    assert.equal(ledger.inspectRequestAttempts(request.id).state, 'no_attempt');
    assert.equal(qbitCalls.length, 0);
  }));

test('stopped submission accepts the exact selected S21 when the title has a separate sequel', async () => {
  const episodeIds = [2021];
  const name = 'Example - S21v2 [1080p].mkv';
  const info = Buffer.from(`d6:lengthi1000e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae`);
  const hash = createHash('sha1').update(info).digest('hex');
  const savePath = `/Downloads/negev/${hash}`;
  const selected = { ...candidate, title: 'Example - S21v2 [1080p]' };
  const detail = { ...baseDetail, title: 'EXAMPLE', episodes: [
    baseDetail.episodes[0], { id: 2021, number: 21, type: 'Special' }] };
  await withLedgers(async ({ request, ledger }) => {
    let adds = 0;
    const queries = [];
    const evidence = absent();
    const input = options({
      request, ledger,
      readEvidence: async () => ({ ...evidence, episodeIds,
        importFence: { ...evidence.importFence, episodeIds } }),
      prowlarrFetch: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith('/search')) {
          queries.push(parsed.searchParams.get('query'));
          return Response.json([{ ...selected, protocol: 'torrent', downloadUrl: proxy }]);
        }
        return new Response(Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]), {
          headers: { 'content-type': 'application/x-bittorrent' },
        });
      },
      qbittorrentFetch: async (url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
        if (endpoint.endsWith('/add')) { adds++; return new Response('Ok.'); }
        if (endpoint.endsWith('/info') && adds === 0) return Response.json([]);
        if (endpoint.endsWith('/files')) return Response.json([{ ...files[0], name }]);
        if (endpoint.endsWith('/properties')) return Response.json({ save_path: savePath, download_path: '' });
        return Response.json([{ ...torrent, hash, save_path: savePath }]);
      },
    });
    const result = await submitMissingCandidate({ ...input, candidate: selected, detail,
      searchQuery: 'Example', expectedHash: hash, episodeIds,
      plannedFiles: [{ name, size: 1000, episodeIds }],
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
        items: [{ anidbId: 43, title: 'Example Second Season', relation: 'Sequel' }] }),
    });
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.equal(adds, 1);
    assert.deepEqual(queries, ['Example']);
    assert.deepEqual(ledger.getFilePlan(result.attemptId), [{ name, size: 1000, episodeIds }]);
  }, { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds });
});

test('an alias-only stopped submission revalidates its server-approved title', async () =>
  withLedgers(async ({ request, ledger }) => {
    const queries = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async (url) => {
        if (new URL(url).pathname.endsWith('/search')) {
          queries.push(new URL(url).searchParams.get('query'));
          return Response.json([{ ...candidate, protocol: 'torrent',
            downloadUrl: proxy }]);
        }
        return new Response(bytes, { headers: {
          'content-type': 'application/x-bittorrent' } });
      }, qbittorrentFetch: qbittorrentFetch([]) });
    const result = await submitMissingCandidate({ ...input,
      detail: { ...baseDetail, title: 'Example' },
      searchQuery: 'Official English',
      releaseQueries: async ({ anidbId }) => {
        assert.equal(anidbId, 42);
        return ['Official English'];
      } });
    assert.equal(result.state, 'stopped_observed');
    assert.deepEqual(queries, ['Official English']);
  }));

test('an exact-episode stopped submission reuses and revalidates its search query', async () =>
  withLedgers(async ({ request, ledger }) => {
    const queries = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async (url) => {
        if (new URL(url).pathname.endsWith('/search')) {
          queries.push(new URL(url).searchParams.get('query'));
          return Response.json([{ ...candidate, protocol: 'torrent',
            downloadUrl: proxy }]);
        }
        return new Response(bytes, { headers: {
          'content-type': 'application/x-bittorrent' } });
      }, qbittorrentFetch: qbittorrentFetch([]) });
    const result = await submitMissingCandidate({ ...input,
      searchQuery: 'Example 01' });
    assert.equal(result.state, 'stopped_observed');
    assert.deepEqual(queries, ['Example 01']);
  }));

test('a shortened same-ID title query survives final stopped submission', async () =>
  withLedgers(async ({ request, ledger }) => {
    const japanese = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
    const selected = { ...candidate,
      title: '[SubsPlease] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 1080p' };
    const queries = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async (url) => {
        if (new URL(url).pathname.endsWith('/search')) {
          queries.push(new URL(url).searchParams.get('query'));
          return Response.json([{ ...selected, protocol: 'torrent',
            downloadUrl: proxy }]);
        }
        return new Response(bytes, { headers: {
          'content-type': 'application/x-bittorrent' } });
      }, qbittorrentFetch: qbittorrentFetch([]) });
    const result = await submitMissingCandidate({ ...input,
      candidate: selected,
      detail: { ...baseDetail,
        title: `${japanese}: ${'Long subtitle '.repeat(12)}` },
      searchQuery: `${japanese} 01`,
      releaseQueries: async () => ['Magic Repo Man'] });
    assert.equal(result.state, 'stopped_observed');
    assert.deepEqual(queries, [`${japanese} 01`]);
  }));

test('a short retrieval hint needs a fresh exact Shoko identity at submission', async () =>
  withLedgers(async ({ request, ledger }) => {
    const selected = { ...candidate,
      title: '[Group] Kashita Maryoku wa A Different Tale - 01' };
    const detail = { ...baseDetail,
      title: 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu: ' +
        'Long subtitle '.repeat(12) };
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => { providerCalls++; return Response.json([]); },
      qbittorrentFetch: qbittorrentFetch([]) });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      candidate: selected, detail, searchQuery: 'Kashita Maryoku wa 01',
      releaseQueries: async () => ['Magic Repo Man'] }),
    { state: 'held', reason: 'release_title_mismatch', inspectionRejected: true });
    assert.equal(providerCalls, 0);
    const result = await submitMissingCandidate({ ...input,
      candidate: selected, detail, searchQuery: 'Kashita Maryoku wa 01',
      releaseQueries: async () => ['Magic Repo Man'],
      prowlarr: { ...input.prowlarr, fetchImpl: async (url) =>
        new URL(url).pathname.endsWith('/search')
          ? Response.json([{ ...selected, protocol: 'torrent', downloadUrl: proxy }])
          : new Response(bytes, { headers: {
            'content-type': 'application/x-bittorrent' } }) },
      offlineLookup: async ({ filename }) => ({ status: 200, release: {
        ProviderName: 'Offline Importer', IsCorrupted: false,
        ID: 'offline://42-1001', OriginalFilename: filename,
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
          PercentageStart: 0, PercentageEnd: 100 }],
      } }),
    });
    assert.equal(result.state, 'stopped_observed');
  }));

test('a caller-supplied release query outside the trusted AniDB titles cannot reach an indexer', async () =>
  withLedgers(async ({ request, ledger }) => {
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => { providerCalls++; },
      qbittorrentFetch: async () => { providerCalls++; } });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      detail: { ...baseDetail, title: 'Canonical Title' },
      searchQuery: 'Unrelated Show',
      releaseQueries: async () => ['Official English'] }),
    { state: 'held', reason: 'untrusted_release_query' });
    assert.equal(providerCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('an unambiguous series file creates the provisional subset without a caller plan', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    const detail = { state: 'details', complete: true, total: 2, restricted: false,
      anidbId: 42, kind: 'series', title: 'Example', episodes: [
        { id: 1001, number: 1, type: 'Episode' },
        { id: 1002, number: 2, type: 'Episode' },
      ] };
    const result = await submitMissingCandidate({ ...input, detail,
      episodeIds: undefined, plannedFiles: undefined });
    assert.equal(result.state, 'stopped_observed');
    assert.deepEqual(ledger.getAttempt(result.attemptId).episodeIds, [1001]);
    assert.deepEqual(ledger.getFilePlan(result.attemptId), [
      { name: '01.mkv', size: 1000, episodeIds: [1001] }]);
    assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
  }));

test('a one-video AniDB movie request follows the same stopped acquisition path', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger,
      readEvidence: async () => ({ ...absent(), episodeIds: [5001],
        importFence: { state: 'settled', anidbId: 42, episodeIds: [5001],
          beforeObservedAtMs: 199, afterObservedAtMs: 200 } }),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    const detail = { state: 'details', complete: true, total: 1, restricted: false,
      anidbId: 42, kind: 'movie', title: 'Example',
      episodes: [{ id: 5001, number: 1, type: 'Episode' }] };
    const result = await submitMissingCandidate({ ...input, detail,
      episodeIds: undefined, plannedFiles: undefined });
    assert.equal(result.state, 'stopped_observed');
    assert.deepEqual(ledger.getAttempt(result.attemptId).episodeIds, [5001]);
    assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
  }, { state: 'ready', anidbId: 42, kind: 'movie',
    monitorFuture: false, episodeIds: [5001] }));

test('a wrong video-to-episode plan holds before reservation or qBittorrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    let qbCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: async () => { qbCalls++; } });
    const result = await submitMissingCandidate({ ...input,
      plannedFiles: [{ name: 'Other.mkv', size: 1000, episodeIds: [1001] }] });
    assert.deepEqual(result, { state: 'held', reason: 'file_plan_mismatch' });
    assert.equal(qbCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('an inaccessible staging mount holds before reserving an attempt', async () =>
  withLedgers(async ({ request, ledger }) => {
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => { providerCalls++; },
      qbittorrentFetch: async () => { providerCalls++; } });
    input.qbittorrent.verifyStagingRoot = async () =>
      ({ state: 'held', reason: 'staging_root_unverified' });
    assert.deepEqual(await submitMissingCandidate(input),
      { state: 'held', reason: 'staging_root_unverified' });
    assert.equal(providerCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('a supplied file plan cannot bypass the trusted release-title gate', async () =>
  withLedgers(async ({ request, ledger }) => {
    let qbCalls = 0;
    const wrongCandidate = { ...candidate, title: 'Different Anime - 01' };
    let providerCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async () => ++providerCalls === 1
        ? Response.json([{ ...wrongCandidate, protocol: 'torrent',
          downloadUrl: proxy }])
        : new Response(bytes, { headers: {
          'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: async () => { qbCalls++; } });
    const result = await submitMissingCandidate({ ...input,
      candidate: wrongCandidate });
    assert.equal(providerCalls, 0);
    assert.deepEqual(result,
      { state: 'held', reason: 'release_title_mismatch', inspectionRejected: true });
    assert.equal(qbCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('a supplied episode map is recomputed from the current AniDB detail', async () =>
  withLedgers(async ({ request, ledger }) => {
    let qbCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(),
      qbittorrentFetch: async () => { qbCalls++; } });
    const result = await submitMissingCandidate({ ...input,
      episodeIds: [1002], plannedFiles: [{ name: '01.mkv', size: 1000,
        episodeIds: [1002] }] });
    assert.deepEqual(result, { state: 'held', reason: 'file_plan_mismatch' });
    assert.equal(qbCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('a changed torrent hash after preflight cannot reserve or reach qBittorrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    let qbCalls = 0;
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(),
      qbittorrentFetch: async () => { qbCalls++; throw Error('unexpected qBittorrent call'); } });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      expectedHash: 'b'.repeat(40) }),
    { state: 'held', reason: 'preflight_torrent_changed' });
    assert.equal(qbCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('an externally owned torrent hash advances without reserving a target', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(),
      qbittorrentFetch: async (url, init) => {
        calls.push({ path: new URL(url).pathname, method: init.method });
        return Response.json([{ ...torrent, category: 'anime-sonar-imported',
          save_path: '/Downloads' }]);
      } });
    assert.deepEqual(await submitMissingCandidate({ ...input,
      expectedHash: hash }),
    { state: 'held', reason: 'candidate_hash_in_use' });
    assert.equal(ledger.getAttempt(1), null);
    assert.deepEqual(calls, [{ path: '/api/v2/torrents/info', method: 'GET' }]);
  }));

test('a present target or unavailable Prowlarr cannot send a torrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    let qbCalls = 0;
    const qbittorrentFetch = async () => { qbCalls++; throw Error('unexpected downloader call'); };
    const present = absent();
    present.shoko.files = [{ fileId: 7, anidbId: 42, episodeIds: [1001],
      coverage: [{ episodeId: 1001, start: 0, end: 100 }], storageKey: 'file-a' }];
    present.plex.parts = [{ libraryId: 102, readable: true, storageKey: 'file-a' }];
    const blocked = await submitMissingCandidate(options({ request, ledger,
      readEvidence: async () => present, prowlarrFetch: prowlarrFetch(), qbittorrentFetch }));
    assert.deepEqual(blocked, { state: 'held', reason: 'target_already_available', episodeId: 1001 });
    const outage = await submitMissingCandidate(options({ request, ledger,
      readEvidence: async () => absent(), prowlarrFetch: async () => new Response(null, { status: 503 }),
      qbittorrentFetch }));
    assert.equal(outage.state, 'held');
    assert.equal(qbCalls, 0);
    assert.equal(ledger.getAttempt(1), null);
  }));

test('an unsafe mount holds before qBittorrent add and keeps the attempt inspectable', async () =>
  withLedgers(async ({ request, ledger }) => {
    const qbCalls = [];
    const result = await submitMissingCandidate(options({ request, ledger,
      readEvidence: async () => absent(), prowlarrFetch: prowlarrFetch(),
      qbittorrentFetch: qbittorrentFetch(qbCalls),
      inspectMounts: async () => ({ ...mounts,
        qbittorrent: [...mounts.qbittorrent, mount('/srv/library', '/Downloads/negev/Show')] }) }));
    assert.deepEqual(result, { state: 'held', reason: 'staging_destination_shadowed' });
    assert.deepEqual(qbCalls.map(({ method }) => method), ['GET', 'GET']);
    assert.equal(ledger.getAttempt(1).status, 'reserved');
  }));

test('an observed candidate stays owned without replaying its torrent', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    assert.equal((await submitMissingCandidate(input)).state, 'stopped_observed');
    const replay = await submitMissingCandidate({ ...input,
      readEvidence: async () => { throw new Error('Import observer unavailable'); },
      prowlarr: { ...input.prowlarr, fetchImpl: prowlarrFetch() },
      qbittorrent: { ...input.qbittorrent, fetchImpl: async (url, init) => {
        const endpoint = new URL(url).pathname;
        calls.push({ endpoint, method: init.method });
        assert.equal(init.method, 'GET');
        return Response.json(endpoint.endsWith('/files') ? files :
          endpoint.endsWith('/properties')
            ? { save_path: savePath, download_path: '' } : [torrent]);
      } } });
    assert.deepEqual(replay, { state: 'held', reason: 'target_busy' });
    assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
  }));

test('one saved request advances through the bounded processor to one stopped torrent', async () =>
  withLedgers(async ({ request, ledger, dbPath }) => {
    const queue = openAcquisitionRequestQueue(dbPath);
    const calls = [];
    try {
      const input = options({ request, ledger, readEvidence: async () => absent(),
        prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls, 2) });
      const processRequest = createAcquisitionRequestProcessor({
        readRequest: () => request,
        now: () => 201,
        discoverCandidates: async () => ({ state: 'candidates',
          requestId: request.id, anidbId: 42, items: [{ ...candidate,
            evidence: 'unverified' }] }),
        previewCandidate: async () => ({ state: 'preflight',
          requestId: request.id, anidbId: 42, torrentHash: hash,
          episodeIds: [1001], files: input.plannedFiles }),
        loadDetail: async () => baseDetail,
        submitCandidate: (selection) => submitMissingCandidate({ ...input,
          ...selection }),
      });
      const worker = createAcquisitionPageWorker({ queue, processRequest,
        limit: 1, now: () => 201 });
      const first = await worker.runOnce();
      assert.equal(first.results[0].state, 'stopped_observed');
      assert.equal(queue.getResult(request.id).attemptId,
        first.results[0].attemptId);
      assert.equal(ledger.getAttempt(first.results[0].attemptId).status,
        'torrent_observed');
      assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
      assert.deepEqual(await worker.runOnce(),
        { state: 'pass_complete', pass: 1, results: [] });
    } finally { queue.close(); }
  }));


test('final submission independently rejects an unsupported absolute offset before reservation or qbit I/O',async()=>withLedgers(async({request,ledger})=>{
 const encode=v=>Buffer.isBuffer(v)?Buffer.concat([Buffer.from(v.length+':'),v]):typeof v==='string'?encode(Buffer.from(v)):typeof v==='number'?Buffer.from('i'+v+'e'):Array.isArray(v)?Buffer.concat([Buffer.from('l'),...v.map(encode),Buffer.from('e')]):Buffer.concat([Buffer.from('d'),...Object.keys(v).sort().flatMap(k=>[encode(k),encode(v[k])]),Buffer.from('e')]);
 const info={files:[{length:1000,path:['Example - 13.mkv']},{length:1000,path:['Example - 14.mkv']}],name:'Example','piece length':16384,pieces:Buffer.alloc(20,1)};
 const torrentBytes=encode({info}),chosen={...candidate,title:'Example 13-14 Complete Batch',size:2000};let providerCalls=0,qbitCalls=0;
 const prowlarrFetch=async()=>++providerCalls===1?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{"content-type":"application/x-bittorrent"}});
 const result=await submitMissingCandidate({...options({request,ledger,readEvidence:async()=>{throw Error('must not reserve');},prowlarrFetch,qbittorrentFetch:async()=>{qbitCalls++;throw Error('must not add');}}),candidate:chosen,episodeIds:undefined,plannedFiles:undefined,
 readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:43,title:'Example Second Season',relation:'sequel'}]}),loadDetail:async()=>({...baseDetail,page:1,nextPage:null}),offlineLookup:async()=>({status:200,release:{CrossReferences:[]}})});
 assert.equal(result.state,'held');assert.equal(result.reason,'absolute_numbering_unverified');assert.equal(qbitCalls,0);assert.equal(ledger.getAttempt(1),null);
}));

test('dispatch includes only independently identified missing bonuses and excludes uncertain extras',async()=>withLedgers(async({request,ledger})=>{
 const encode=v=>Buffer.isBuffer(v)?Buffer.concat([Buffer.from(v.length+':'),v]):typeof v==='string'?encode(Buffer.from(v)):typeof v==='number'?Buffer.from('i'+v+'e'):Array.isArray(v)?Buffer.concat([Buffer.from('l'),...v.map(encode),Buffer.from('e')]):Buffer.concat([Buffer.from('d'),...Object.keys(v).sort().flatMap(k=>[encode(k),encode(v[k])]),Buffer.from('e')]);
 const names=['01.mkv','Extras/Example OVA 1.mkv','Extras/Unknown.mkv'];const info={name:'Example',files:names.map((n,i)=>({length:i?50:1000,path:n.split('/')})),'piece length':16384,pieces:Buffer.alloc(20,1)};const torrentBytes=encode({info}),bonusHash=createHash('sha1').update(encode(info)).digest('hex');const chosen={...candidate,size:1100};let reads=0,priority,adds=0;const liveFiles=names.map((name,index)=>({name,index,size:index?50:1000,priority:1,progress:0}));
 const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:async()=>++reads===1?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:async(url,init)=>{const p=new URL(url).pathname;if(p.endsWith('/version'))return new Response('v5.3.0');if(p.endsWith('/add')){adds++;return new Response('Ok.')}if(p.endsWith('/filePrio')){priority=String(init.body);liveFiles[2].priority=0;return new Response('Ok.')}if(p.endsWith('/info')&&adds===0)return Response.json([]);if(p.endsWith('/files'))return Response.json(liveFiles);if(p.endsWith('/properties'))return Response.json({save_path:'/Downloads/negev/'+bonusHash,download_path:''});return Response.json([{...torrent,hash:bonusHash,save_path:'/Downloads/negev/'+bonusHash}]);}});
 const result=await submitMissingCandidate({...input,candidate:chosen,detail:{...baseDetail,total:3,nextPage:null,episodes:[...baseDetail.episodes.map(e=>({...e,title:'Episode '+e.number})),{id:2001,number:1,type:'Special',title:'OVA'}]},readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readBonusOwnership:async()=>({state:'missing'}),loadDetail:async()=>null,offlineLookup:async({filename})=>filename.includes('Unknown')?{status:204}:{status:200,release:{ProviderName:'Offline Importer',ID:'offline://42-2001',OriginalFilename:filename,IsCorrupted:false,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:2001,PercentageStart:0,PercentageEnd:100}]}}});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.equal(adds,1);assert.match(priority,/id=2/);assert.equal(ledger.getBonusPlan(result.attemptId).length,1);assert.deepEqual(ledger.getFilePlan(result.attemptId),input.plannedFiles);
}));


for (const proof of ['exact', 'wrong_anime', 'wrong_episode', 'inconclusive', 'missing']) {
  test('a season-labelled alias submission requires exact Shoko preview: ' + proof, async () =>
    withLedgers(async ({ request, ledger }) => {
      const chosen = { ...candidate,
        title: '[Group] Silver Orchard Season 02 S02 [2025] COMPLETE 1080p' };
      const calls = [];
      const previews = [];
      const input = options({ request, ledger, readEvidence: async () => absent(),
        prowlarrFetch: async (url) => new URL(url).pathname.endsWith('/search')
          ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
          : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
        qbittorrentFetch: qbittorrentFetch(calls) });
      const animeId = proof === 'wrong_anime' ? 43 : 42;
      const episodeId = proof === 'wrong_episode' ? 1002 : 1001;
      const result = await submitMissingCandidate({ ...input, candidate: chosen,
        detail: { ...baseDetail, title: 'Gin no Niwa (2025)' },
        searchQuery: 'Silver Orchard (2025)',
        releaseQueries: async () => ['Silver Orchard (2025)'],
        ...(proof === 'missing' ? {} : { offlineLookup: async ({ filename }) => {
          previews.push(filename);
          return proof === 'inconclusive' ? { status: 204 } : { status: 200, release: {
            ProviderName: 'Offline Importer', IsCorrupted: false,
            ID: 'offline://' + animeId + '-' + episodeId, OriginalFilename: filename,
            CrossReferences: [{ AnidbAnimeID: animeId, AnidbEpisodeID: episodeId,
              PercentageStart: 0, PercentageEnd: 100 }],
          } };
        } }),
      });
      if (proof === 'exact') {
        assert.equal(result.state, 'stopped_observed');
        assert.deepEqual(ledger.getFilePlan(result.attemptId), input.plannedFiles);
        assert.deepEqual(previews, ['01.mkv']);
        assert.equal(calls.filter((call) => call.endpoint.endsWith('/add')).length, 1);
      } else {
        assert.deepEqual(result, { state: 'held', reason: 'release_title_mismatch', inspectionRejected: true });
        assert.equal(ledger.inspectRequestAttempts(request.id).state, 'no_attempt');
        assert.equal(calls.length, 0);
      }
    }));
}

test('exact year-and-season alias crosses real preflight, processor, planning and stopped submission', async () =>
  withLedgers(async ({ request, ledger }) => {
    const chosen = { ...candidate, seeders: 10, evidence: 'unverified',
      title: '[Group] Silver Orchard Season 02 S02 [2025] COMPLETE 1080p' };
    const detail = { ...baseDetail, page: 1, nextPage: null, title: 'Gin no Niwa (2025)',
      episodes: baseDetail.episodes.map(episode => ({ ...episode, title: 'Episode' })) };
    const aliases = async () => ['Silver Orchard (2025)'];
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async url => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: qbittorrentFetch(calls,2) });
    const offlineLookup = async ({ filename }) => ({ status: 200, release: {
      ProviderName: 'Offline Importer', IsCorrupted: false, OriginalFilename: filename,
      ID: 'offline://42-1001', CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
        PercentageStart: 0, PercentageEnd: 100 }],
    } });
    const preview = args => previewRequestCandidate({ ...args, readRequest: () => request,
      loadDetail: async () => detail, releaseQueries: aliases, offlineLookup,
      prepare: args => prepareStoppedCandidate({ ...input.prowlarr, ...args }) });
    const preflight = await preview({ requestId: request.id, candidate: chosen });
    assert.equal(preflight.state, 'preflight', JSON.stringify(preflight));
    assert.equal(preflight.shokoPreview, 'exact');
    const processor = createAcquisitionRequestProcessor({ readRequest: () => request,
      loadDetail: async () => detail,
      discoverCandidates: async () => ({ state: 'candidates', requestId: request.id,
        anidbId: 42, items: [chosen] }),
      previewCandidate: preview,
      submitCandidate: args => submitMissingCandidate({ ...input, ...args,
        releaseQueries: aliases, offlineLookup }),
    });
    const result = await processor({ requestId: request.id });
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.equal(calls.filter(call => call.endpoint.endsWith('/add')).length, 1);
    assert.deepEqual(ledger.getFilePlan(result.attemptId), [{ name: '01.mkv', size: 1000, episodeIds: [1001] }]);
  }));


test('a season-labelled batch checks every file before reservation or addition', async () =>
  withLedgers(async ({ request, ledger }) => {
    const encode = (value) => Buffer.isBuffer(value)
      ? Buffer.concat([Buffer.from(value.length + ':'), value])
      : typeof value === 'string' ? encode(Buffer.from(value))
      : typeof value === 'number' ? Buffer.from('i' + value + 'e')
      : Array.isArray(value) ? Buffer.concat([Buffer.from('l'), ...value.map(encode), Buffer.from('e')])
      : Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort()
        .flatMap((key) => [encode(key), encode(value[key])]), Buffer.from('e')]);
    const torrentBytes = encode({ info: { name: 'Silver Orchard',
      files: [{ length: 1000, path: ['01.mkv'] }, { length: 1000, path: ['02.mkv'] }],
      'piece length': 16384, pieces: Buffer.alloc(20, 1) } });
    const chosen = { ...candidate, size: 2000,
      title: '[Group] Silver Orchard Season 02 S02 [2025] COMPLETE' };
    const previews = [];
    let qbitCalls = 0;
    const input = options({ request, ledger,
      readEvidence: async () => { throw new Error('must not reserve'); },
      prowlarrFetch: async (url) => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(torrentBytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: async () => { qbitCalls++; throw new Error('must not add'); } });
    const result = await submitMissingCandidate({ ...input, candidate: chosen,
      episodeIds: undefined, plannedFiles: undefined,
      detail: { ...baseDetail, title: 'Gin no Niwa (2025)' },
      searchQuery: 'Silver Orchard (2025)',
      releaseQueries: async () => ['Silver Orchard (2025)'],
      offlineLookup: async ({ filename }) => {
        previews.push(filename);
        return filename === '02.mkv' ? { status: 204 } : { status: 200, release: {
          ProviderName: 'Offline Importer', IsCorrupted: false,
          ID: 'offline://42-1001', OriginalFilename: filename,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: 0, PercentageEnd: 100 }],
        } };
      },
    });
    assert.deepEqual(result, { state: 'held', reason: 'release_title_mismatch', inspectionRejected: true });
    assert.deepEqual(previews, ['01.mkv', '02.mkv']);
    assert.equal(qbitCalls, 0);
    assert.equal(ledger.inspectRequestAttempts(request.id).state, 'no_attempt');
  }));

test('final submission rejects season-one metadata against trusted season-two aliases before any reservation',async()=>withLedgers(async({request,ledger})=>{
  const qbitCalls=[];
  const wrong={...candidate,title:'[EMBER] The Apothecary Diaries (2023) (Season 1) [BDRip] [1080p]'};
  const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...wrong,protocol:'torrent',downloadUrl:proxy}]):new Response(bytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:qbittorrentFetch(qbitCalls)});
  const result=await submitMissingCandidate({...input,candidate:wrong,detail:{...baseDetail,title:'The Apothecary Diaries (2025)'},searchQuery:'The Apothecary Diaries',
    releaseQueries:async()=>['The Apothecary Diaries S2','Kusuriya no Hitorigoto 2nd Season'],
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:43,title:'Kusuriya no Hitorigoto',relation:'Prequel'}]})});
  assert.equal(result.reason,'related_installment_mismatch');
  assert.equal(ledger.inspectRequestAttempts(request.id).state,'no_attempt');
  assert.equal(qbitCalls.length,0);
}));

for (const proof of ['unknown', 'positive']) test(`Add revalidates an older short-work receipt against bare season shorthand: ${proof}`, async () =>
  withLedgers(async ({ request, ledger }) => {
    const chosen = { ...candidate, title: 'Example S07 - 01' };
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async url => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: qbittorrentFetch(calls, 2),
    });
    const detail = { ...baseDetail, title: 'Example Snowy Day', format: 'OVA',
      total: 1, episodes: baseDetail.episodes.slice(0, 1) };
    const result = await submitMissingCandidate({ ...input, candidate: chosen, detail,
      expectedHash: hash, searchQuery: 'Example', releaseQueries: async () => ['Example'],
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42, items: [] }),
      offlineLookup: async ({ filename }) => proof === 'unknown' ? { status: 204 } :
        { status: 200, release: { ID: 'offline://42-1001', ProviderName: 'Offline Importer',
          OriginalFilename: filename, IsCorrupted: false, CrossReferences: [
            { AnidbAnimeID: 42, AnidbEpisodeID: 1001, PercentageStart: 0, PercentageEnd: 100 },
          ] } },
    });
    if (proof === 'unknown') {
      assert.equal(result.reason, 'related_installment_mismatch', JSON.stringify(result));
      assert.equal(ledger.inspectRequestAttempts(request.id).state, 'no_attempt');
      assert.equal(calls.length, 0);
    } else {
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.equal(calls.filter(call => call.endpoint.endsWith('/add')).length, 1);
    }
  }, { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1001] }));

for(const [title,alias]of [['Example Season 2','Example Second Season'],['Example Final Season','Example Season 4']])test(`final submission accepts trusted textual season title: ${title}`,async()=>withLedgers(async({request,ledger})=>{
 const encode=v=>Buffer.isBuffer(v)?Buffer.concat([Buffer.from(v.length+':'),v]):typeof v==='string'?encode(Buffer.from(v)):typeof v==='number'?Buffer.from('i'+v+'e'):Buffer.concat([Buffer.from('d'),...Object.keys(v).sort().flatMap(k=>[encode(k),encode(v[k])]),Buffer.from('e')]);
 const stem=title.includes('Final')?title:alias,filename=stem+' - 01.mkv';const metainfo={length:1000,name:filename,'piece length':16384,pieces:Buffer.alloc(20,1)},infoBytes=encode(metainfo),localHash=createHash('sha1').update(infoBytes).digest('hex'),torrentBytes=encode({info:metainfo}),localPath=`/Downloads/negev/${localHash}`;
 const chosen={...candidate,title:alias+' [1080p]'};const calls=[];let infoReads=0;
 const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:async(url,init)=>{
  const endpoint=new URL(url).pathname;calls.push(endpoint);if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/add'))return new Response('Ok.');if(endpoint.endsWith('/info')&&++infoReads===1)return Response.json([]);if(endpoint.endsWith('/files'))return Response.json([{index:0,name:filename,size:1000,priority:1,progress:0}]);if(endpoint.endsWith('/properties'))return Response.json({save_path:localPath,download_path:''});return Response.json([{...torrent,hash:localHash,save_path:localPath}]);
 }});
 const result=await submitMissingCandidate({...input,candidate:chosen,detail:{...baseDetail,title},plannedFiles:[{name:filename,size:1000,episodeIds:[1001]}],searchQuery:alias,releaseQueries:async()=>[alias],readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:41,title:'Example',relation:'Prequel'}]})});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.equal(calls.filter(p=>p.endsWith('/add')).length,1);assert.deepEqual(ledger.getFilePlan(result.attemptId),[{name:filename,size:1000,episodeIds:[1001]}]);
}));

for(const outage of [false,true])test('final submission without filename provider '+(outage?'retains temporary scope failure':'rejects genuine scope gap'),async()=>withLedgers(async({request,ledger})=>{
 const encode=v=>Buffer.isBuffer(v)?Buffer.concat([Buffer.from(v.length+':'),v]):typeof v==='string'?encode(Buffer.from(v)):typeof v==='number'?Buffer.from('i'+v+'e'):Array.isArray(v)?Buffer.concat([Buffer.from('l'),...v.map(encode),Buffer.from('e')]):Buffer.concat([Buffer.from('d'),...Object.keys(v).sort().flatMap(k=>[encode(k),encode(v[k])]),Buffer.from('e')]);
 const torrentBytes=encode({info:{files:[{length:1000,path:['Example - 13.mkv']},{length:1000,path:['Example - 14.mkv']}],name:'Example','piece length':16384,pieces:Buffer.alloc(20,1)}}),chosen={...candidate,title:'Example Season 2 Batch',size:2000};let qbitCalls=0;
 const result=await submitMissingCandidate({...options({request,ledger,readEvidence:async()=>{throw Error('must not reserve')},prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:async()=>{qbitCalls++;throw Error('must not add')}}),candidate:chosen,detail:{...baseDetail,title:'Example Season 2'},episodeIds:undefined,plannedFiles:undefined,
  readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===42?[{anidbId:43,title:'Earlier Example',relation:'prequel'}]:[]}),
  loadDetail:async()=>outage?{state:'detail_pending',anidbId:43}:{...baseDetail,anidbId:43,title:'Earlier Example',total:12,complete:true,page:1,nextPage:null,episodes:Array.from({length:12},(_,i)=>({id:5001+i,number:i===0?99:i+1,type:'Episode',title:'Earlier '+i}))}});
 assert.deepEqual(result,{state:'held',reason:outage?'provider_unavailable':'absolute_numbering_unverified',...(outage?{inspectionRetryable:true}:{})});assert.equal(qbitCalls,0);assert.equal(ledger.getAttempt(1),null);
}));

for(const renewed of [false,true])for(const mode of ['normal','pending','reject','throw']){
 test(`hash preflight disposes terminal403 ${renewed?'after renewal':'without renewal'} with ${mode} cancellation`,async()=>withLedgers(async({request,ledger})=>{
  const responses=[];let calls=0,renewals=0;
  const forbidden=()=>{
   let cancellations=0;
   const response=new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('unused'));},cancel(){cancellations++;if(mode==='pending')return new Promise(()=>{});if(mode==='reject')return Promise.reject(Error('synthetic rejection'));}}),{status:403});
   if(mode==='throw')response.body.cancel=()=>{cancellations++;throw Error('synthetic cancellation failure');};
   responses.push(()=>cancellations);return response;
  };
  const fetchImpl=async()=>{calls++;return forbidden();};
  const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:prowlarrFetch(),qbittorrentFetch:fetchImpl});
  let timer;
  try{
   const run=submitMissingCandidate({...input,expectedHash:hash,...(renewed?{renewQbittorrent:async()=>{renewals++;assert.equal(responses[0](),1,'dispose before renewal');return {state:'authenticated',sessionId:'freshSID',fetchImpl};}}:{})});
   const result=await Promise.race([run,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('cleanup blocked hash preflight')),500);})]);
   assert.deepEqual(result,{state:'held',reason:'provider_http_403'});assert.equal(calls,renewed?2:1);assert.equal(renewals,renewed?1:0);
   assert.deepEqual(responses.map(count=>count()),renewed?[1,1]:[1]);assert.equal(ledger.getAttempt(1),null);
   await new Promise(resolve=>setImmediate(resolve));
  }finally{clearTimeout(timer);}
 }));
}

test('a definitive refusal settles bonuses recorded after the earlier main-plan timestamp',async()=>withLedgers(async({request,ledger})=>{
 const encode=v=>Buffer.isBuffer(v)?Buffer.concat([Buffer.from(v.length+':'),v]):typeof v==='string'?encode(Buffer.from(v)):typeof v==='number'?Buffer.from('i'+v+'e'):Array.isArray(v)?Buffer.concat([Buffer.from('l'),...v.map(encode),Buffer.from('e')]):Buffer.concat([Buffer.from('d'),...Object.keys(v).sort().flatMap(k=>[encode(k),encode(v[k])]),Buffer.from('e')]);
 const names=['01.mkv','Extras/Example OVA 1.mkv','Extras/Unknown.mkv'];const info={name:'Example',files:names.map((n,i)=>({length:i?50:1000,path:n.split('/')})),'piece length':16384,pieces:Buffer.alloc(20,1)};const torrentBytes=encode({info}),bonusHash=createHash('sha1').update(encode(info)).digest('hex');const chosen={...candidate,size:1100};let clock=2000,reads=0,priority,adds=0;const liveFiles=names.map((name,index)=>({name,index,size:index?50:1000,priority:1,progress:0}));
 const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:async()=>++reads===1?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:async(url,init)=>{const p=new URL(url).pathname;if(p.endsWith('/version'))return new Response('v5.3.0');if(p.endsWith('/add')){adds++;return new Response(null,{status:403})}if(p.endsWith('/filePrio')){priority=String(init.body);liveFiles[2].priority=0;return new Response('Ok.')}if(p.endsWith('/info')&&adds===0)return Response.json([]);if(p.endsWith('/files'))return Response.json(liveFiles);if(p.endsWith('/properties'))return Response.json({save_path:'/Downloads/negev/'+bonusHash,download_path:''});return Response.json([{...torrent,hash:bonusHash,save_path:'/Downloads/negev/'+bonusHash}]);}});
 const result=await submitMissingCandidate({...input,now:()=>clock++,candidate:chosen,detail:{...baseDetail,total:3,nextPage:null,episodes:[...baseDetail.episodes.map(e=>({...e,title:'Episode '+e.number})),{id:2001,number:1,type:'Special',title:'OVA'}]},readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readBonusOwnership:async()=>({state:'missing'}),loadDetail:async()=>null,offlineLookup:async({filename})=>filename.includes('Unknown')?{status:204}:{status:200,release:{ProviderName:'Offline Importer',ID:'offline://42-2001',OriginalFilename:filename,IsCorrupted:false,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:2001,PercentageStart:0,PercentageEnd:100}]}}});
 assert.equal(result.reason,'provider_http_403',JSON.stringify(result));assert.equal(adds,1);assert.equal(ledger.listPendingBonuses({nowMs:10000}).length,0,'definitively refused pack must not retain an active bonus');
}));


for(const owned of [false,true])test('final binding classifies subtitle against exact retained main and bonus plans (owned='+owned+')',async()=>withLedgers(async({request,ledger})=>{
 const {encode}=await import('./helpers/stopped-pack.mjs');
 const stem=owned?'Example.Special01':'Example - 02.Special01',names=['Example - 01.mkv','Example - 02.mkv',stem+'.mkv','Subs/'+stem+'.en.ass'];
 const meta={name:'Example',files:names.map((n,i)=>({length:i<2?1000:50,path:n.split('/')})),'piece length':16384,pieces:Buffer.alloc(20,1)},localHash=createHash('sha1').update(encode(meta)).digest('hex'),localBytes=encode({info:meta}),localPath='/Downloads/negev/'+localHash;
 const chosen={...candidate,title:'Example Complete 1080p'},live=names.map((name,index)=>({name,index,size:index<2?1000:50,priority:1,progress:0}));let added=false,adds=0,clock=2000;
 const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(localBytes,{headers:{'content-type':'application/x-bittorrent'}}),qbittorrentFetch:async(url,init)=>{
 const endpoint=new URL(url).pathname;if(endpoint.endsWith('/version'))return new Response('v5.3.0');if(endpoint.endsWith('/info'))return Response.json(added?[{...torrent,hash:localHash,save_path:localPath,amount_left:2100}]:[]);if(endpoint.endsWith('/add')){added=true;adds++;return new Response('Ok.');}if(endpoint.endsWith('/filePrio')){const body=new URLSearchParams(init.body);for(const id of body.get('id').split('|'))live[Number(id)].priority=0;return new Response('Ok.');}if(endpoint.endsWith('/files'))return Response.json(live);if(endpoint.endsWith('/properties'))return Response.json({save_path:localPath,download_path:''});throw Error(endpoint);}});
 const metadata={...baseDetail,total:3,page:1,nextPage:null,episodes:[...baseDetail.episodes.map(e=>({...e,title:'Regular'})),{id:2001,number:1,type:'Special',title:'Bonus'}]};
 const result=await submitMissingCandidate({...input,now:()=>clock++,candidate:chosen,plannedFiles:[{name:names[0],size:1000,episodeIds:[1001]}],detail:metadata,loadDetail:async()=>metadata,readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readBonusOwnership:async()=>({state:owned?'owned':'missing'}),offlineLookup:async({filename})=>{const id=filename.includes('Special')?2001:filename.includes('02')?1002:1001;return {status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};}});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.equal(adds,1);assert.equal(live[3].priority,owned?0:1);assert.equal(ledger.getTorrentSelection(result.attemptId).excludedFileNames.includes(names[3]),owned);
}));


for(const mode of ['same-bytes-new-guid','different-eligible-auto','manual','uncertain-add','unsafe-preflight'])test('verified Auto replacement after an unsent listing disappears: '+mode,async()=>withLedgers(async({request,requests,ledger,dbPath})=>{
  const {DatabaseSync}=await import('node:sqlite');let current=candidate,currentBytes=bytes,currentHash=hash,ready=false,added=false,adds=0;
  if(mode==='manual'){
    const c=requests.getReleaseControl(request.id,101);
    assert.equal(requests.updateReleaseControl(request.id,c.revision,{mode:'manual',phase:'chosen',selection:{candidate,preview:{state:'preflight',requestId:request.id,anidbId:42,torrentHash:hash,episodeIds:[1001],files:[{name:'01.mkv',size:1000,episodeIds:[1001]}]}}},101).state,'updated');
  }
  const provider=async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...current,protocol:'torrent',downloadUrl:proxy}]):new Response(currentBytes,{headers:{'content-type':'application/x-bittorrent'}});
  const downloader=async(url)=>{
    const endpoint=new URL(url).pathname;
    if(endpoint.endsWith('/version'))return new Response('v5.3.0',{status:ready||mode==='uncertain-add'?200:503});
    if(endpoint.endsWith('/add')){adds++;if(mode==='uncertain-add')throw Error('unknown add acknowledgement');added=true;return new Response('Ok.');}
    if(endpoint.endsWith('/info'))return Response.json(added?[{...torrent,hash:currentHash,save_path:'/Downloads/negev/'+currentHash}]:[]);
    if(endpoint.endsWith('/files'))return Response.json(files);
    if(endpoint.endsWith('/properties'))return Response.json({save_path:'/Downloads/negev/'+currentHash,download_path:''});
    throw Error('Unexpected downloader endpoint '+endpoint);
  };
  const input=options({request,ledger,readEvidence:async()=>absent(),prowlarrFetch:provider,qbittorrentFetch:downloader});
  const first=await submitMissingCandidate(input);assert.equal(first.state,'held',JSON.stringify(first));
  const db=new DatabaseSync(dbPath,{readOnly:true});let original;
  try{original=db.prepare('SELECT * FROM acquisition_attempts').get();}finally{db.close();}
  assert.equal(original.status,mode==='uncertain-add'?'dispatch_unknown':'reserved');assert.equal(original.expected_hash,hash);
  assert.equal(adds,mode==='uncertain-add'?1:0);ready=true;current={...candidate,guid:'replacement-guid'};
  if(mode==='different-eligible-auto'){
    const nextInfo=Buffer.from(info.toString().replace('aaaaaaaaaaaaaaaaaaaa','bbbbbbbbbbbbbbbbbbbb'));
    currentBytes=Buffer.concat([Buffer.from('d4:info'),nextInfo,Buffer.from('e')]);currentHash=createHash('sha1').update(nextInfo).digest('hex');
  }
  if(mode==='unsafe-preflight')currentBytes=Buffer.from('not a torrent');
  // Real parser/transport + exact absence/mount/plan guards precede replacement.
  const reopened=openAcquisitionLedger(dbPath);
  try{
    const probe=reopened.inspectCandidateTargets({requestId:request.id,candidate:current,episodeIds:[1001]});
    if(['same-bytes-new-guid','different-eligible-auto'].includes(mode))assert.equal(probe.state,'eligible',JSON.stringify(probe));
    const second=await submitMissingCandidate({...input,ledger:reopened,candidate:current});
    const success=['same-bytes-new-guid','different-eligible-auto'].includes(mode);
    assert.equal(second.state,success?'stopped_observed':'held',JSON.stringify(second));
    assert.equal(adds,success||mode==='uncertain-add'?1:0);
    const check=new DatabaseSync(dbPath,{readOnly:true});try{
      assert.equal(check.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(original.id).active,success?0:1);
      if(success){assert.notEqual(second.attemptId,original.id);assert.equal(reopened.getAttempt(second.attemptId).torrentHash,currentHash);
        assert.equal(reopened.beginDispatch({attemptId:original.id,nowMs:202}).reason,'candidate_released');}
    }finally{check.close();}
  }finally{reopened.close();}
}));


for(const straddle of [false,true])test('real stopped pack omits a wholly excluded combined video: straddle='+straddle,async()=>withLedgers(async({request,ledger})=>{
  const {encode}=await import('./helpers/stopped-pack.mjs');
  const episodes=Array.from({length:6},(_,i)=>({id:1001+i,number:i+1,type:'Episode'}));
  const videos=[{name:'Example - 01-02.mkv',size:20,episodeIds:[1001,1002]},...episodes.slice(2).map((e,i)=>({name:'Example - 0'+(i+3)+'.mkv',size:10,episodeIds:[e.id]}))];
  const payloadFiles = [...videos, { name: 'CD/Track 01.flac', size: 5 }];
  const metainfo={name:'Example',files:payloadFiles.map(f=>({length:f.size,path:f.name.split('/')})),'piece length':16384,pieces:Buffer.alloc(20,97)};
  const torrentBytes=encode({info:metainfo}),packHash=createHash('sha1').update(encode(metainfo)).digest('hex'),path='/Downloads/negev/'+packHash;
  const chosen={...candidate,title:'Example Season 1',size:65};let added=false,adds=0;
  const liveFiles=payloadFiles.map((f,index)=>({index,name:f.name,size:f.size,priority:1,progress:0}));
  const ids=request.episodeIds;
  const input=options({request,ledger,readEvidence:async()=>({...absent(),episodeIds:ids,importFence:{...absent().importFence,episodeIds:ids}}),
    prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(torrentBytes,{headers:{'content-type':'application/x-bittorrent'}}),
    qbittorrentFetch:async(url,init)=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/version'))return new Response('v5.3.0');
      if(endpoint.endsWith('/add')){added=true;adds++;return new Response('Ok.');}
      if(endpoint.endsWith('/filePrio')){const p=new URLSearchParams(init.body);for(const i of p.get('id').split('|').map(Number))liveFiles[i].priority=Number(p.get('priority'));return new Response('');}
      if(endpoint.endsWith('/info'))return Response.json(added?[{...torrent,hash:packHash,save_path:path,amount_left:65}]:[]);
      if(endpoint.endsWith('/files'))return Response.json(liveFiles);
      if(endpoint.endsWith('/properties'))return Response.json({save_path:path,download_path:''});
      throw Error('unexpected '+endpoint);
    }});
  const result=await submitMissingCandidate({...input,candidate:chosen,detail:{...baseDetail,total:6,episodes},episodeIds:undefined,plannedFiles:undefined});
  assert.equal(result.state,straddle?'held':'stopped_observed',JSON.stringify(result));assert.equal(adds,straddle?0:1);
  if(!straddle){assert.equal(liveFiles[0].priority,0);assert.equal(liveFiles.at(-1).priority,0);assert.ok(liveFiles.slice(1,-1).every(f=>f.priority===1));assert.deepEqual(ledger.getAttempt(result.attemptId).episodeIds,[1003,1004,1005,1006]);}
},{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:straddle?[1002,1003,1004,1005,1006]:[1003,1004,1005,1006]}));

test('final submission vetoes contrary registry evidence before any torrent mutation', async () => {
  await withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    const result = await submitMissingCandidate({ ...input, inspectCorrespondence: async evidence => {
      assert.equal(evidence.torrentHash, hash);
      assert.deepEqual(evidence.files, input.plannedFiles);
      return { state: 'contradicted' };
    } });
    assert.equal(result.reason, 'file_wrong_identity');
    assert.equal(calls.length, 0);
  });
});

for(const prefix of ['', '[Team] ', '3x01 ', 'S03P2 ', 'NCOP ', 'PV01 ', '[Group] 3×01 ', '  NCOP ', 'suffix']){
test('a mixed-season preflight is re-derived after reopening the ledger '+prefix, async () => {
  const { encode } = await import('./helpers/stopped-pack.mjs');
  const names = ['Season 1/'+(prefix==='suffix'?'Example S01E01 3x02':prefix+'Example S01E01')+'.mkv', 'Season 1/Example S01E02.mkv',
    'Season 2/Example S02E01.mkv', 'Season 2/Example S02E02.mkv', 'Specials/Example S00E01.mkv'];
  const metainfo = { name: 'Example', files: names.map(name => ({ length: 1000, path: name.split('/') })),
    'piece length': 16384, pieces: Buffer.alloc(20, 97) };
  const make = info => ({ bytes: encode({ info }), hash: createHash('sha1').update(encode(info)).digest('hex') });
  const original = make(metainfo);
  const changed = make({ ...metainfo, pieces: Buffer.alloc(20, 98) });
  const chosen = { ...candidate, title: 'Example - S01-S02+OVA', size: 5000, seeders: 10, evidence: 'unverified' };
  const related = async () => ({ state: 'related_titles', anidbId: 42,
    items: [{ anidbId: 43, title: 'Example Season 2', relation: 'Sequel' }] });
  const bonusOptions = { readBonusOwnership: async () => ({ state: 'missing' }),
    readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }) };
  const offline = wrong => async ({ filename }) => {
    const id = filename.includes('S00') ? 1023 : filename.includes('E01') ? 1001 : 1002;
    const animeId = wrong ? 43 : 42;
    return { status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
      OriginalFilename: filename, ID: `offline://${animeId}-${id}`,
      CrossReferences: [{ AnidbAnimeID: animeId, AnidbEpisodeID: id, PercentageStart: 0, PercentageEnd: 100 }] } };
  };
  const prowlarr = descriptor => async url => new URL(url).pathname.endsWith('/search')
    ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
    : new Response(descriptor.bytes, { headers: { 'content-type': 'application/x-bittorrent' } });
  const torrentRoot = '/Downloads/negev/' + original.hash;
  const live = names.map((name, index) => ({ index, name, size: 1000, priority: 1, progress: 0 }));
  let added = 0;
  const qbittorrent = async (url, init) => {
    const endpoint = new URL(url).pathname;
    if (endpoint.endsWith('/version')) return new Response('v5.3.0');
    if (endpoint.endsWith('/add')) { added++; return new Response('Ok.'); }
    if (endpoint.endsWith('/filePrio')) {
      const form = new URLSearchParams(init.body);
      for (const id of form.get('id').split('|').map(Number)) live[id].priority = Number(form.get('priority'));
      return new Response('');
    }
    if (endpoint.endsWith('/info')) return Response.json(added ? [
      { ...torrent, hash: original.hash, save_path: torrentRoot, amount_left: 5000 },
    ] : []);
    if (endpoint.endsWith('/files')) return Response.json(live);
    if (endpoint.endsWith('/properties')) return Response.json({ save_path: torrentRoot, download_path: '' });
    throw new Error(endpoint);
  };
  await withLedgers(async ({ request, dbPath }) => {
    const detail = { ...baseDetail, page: 1, nextPage: null, total: 3,
      episodes: [...baseDetail.episodes.map(episode => ({ ...episode, title: 'Episode' })),
        { id: 1023, number: 1, type: 'Special', title: 'Story extra' }] };
    const preview = await previewRequestCandidate({ requestId: request.id, candidate: chosen,
      readRequest: () => request, loadDetail: async () => detail,
      readRelatedTitles: related, offlineLookup: offline(false), ...bonusOptions,
      prepare: async () => ({ state: 'prepared_stopped', files: live, version: 'v1',
        expected: { hash: original.hash }, totalBytes: 5000 }) });
    const conflict=prefix!=='' && prefix!=='[Team] ';
    if(conflict)assert.equal(preview.state,'held');
    else assert.equal(preview.state, 'preflight', JSON.stringify(preview));
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const run = (descriptor, wrong, submission = {}) => submitMissingCandidate({
        ...options({ request, ledger, readEvidence: async () => ({ ...absent(), episodeIds: [1001, 1002],
          importFence: { ...absent().importFence, episodeIds: [1001, 1002] } }),
          prowlarrFetch: prowlarr(descriptor), qbittorrentFetch: qbittorrent }),
        candidate: chosen, detail, searchQuery: preview.searchQuery, expectedHash: preview.torrentHash,
        plannedFiles: preview.files, episodeIds: preview.episodeIds, readRelatedTitles: related,
        offlineLookup: offline(wrong), ...bonusOptions, ...submission,
      });
      if(conflict){
        const held=await run(original,false,{expectedHash:original.hash,searchQuery:'Example',episodeIds:[1001,1002],
          plannedFiles:live.slice(0,2).map((x,i)=>({name:x.name,size:x.size,episodeIds:[1001+i]}))});
        assert.equal(held.state,'held');assert.equal(added,0);return;
      }
      assert.equal((await run(original, true)).reason, 'shoko_preview_wrong_identity');
      assert.equal((await run(changed, false)).reason, 'preflight_torrent_changed');
      const staleBonus = { ...ledger, getRecordedBonusPlan: () => ({ state: 'planned',
        files: [{ name: names[4], size: 1000, anidbId: 42, episodeIds: [1023], kind: 'special' }] }) };
      assert.equal((await run(original, false, { ledger: staleBonus })).reason, 'bonus_plan_mismatch');
      assert.equal(added, 0);
      const processor = createAcquisitionRequestProcessor({ readRequest: () => ({ ...request, title: 'Example' }),
        loadDetail: async () => detail, readRelatedTitles: related, offlineLookup: offline(false),
        discoverCandidates: async () => ({ state: 'candidates', requestId: request.id, anidbId: 42, items: [chosen] }),
        previewCandidate: async () => preview,
        submitCandidate: submission => run(original, false, submission),
      });
      const result = await processor({ requestId: request.id });
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.equal(added, 1);
      assert.deepEqual(live.map(file => file.priority), [1, 1, 0, 0, 0]);
    } finally { ledger.close(); }
  });
});
}

for (const scenario of ['shared alias', 'clear alias', 'mixed residual','watch singleton']) test(`a registered season pack requires fresh proof on final stopped add (${scenario})`, async () => {
  for (const completeProof of [false, true]) {
    await withLedgers(async ({ request, ledger }) => {
      const { encode } = await import('./helpers/stopped-pack.mjs');
      const residual = scenario === 'mixed residual';
      const single=scenario==='watch singleton';
      const names = residual ? ['Example 01v2 [DVD][AABBCCDD].mkv', 'Example - 02 [AABBCCEE].mkv',
        'Example - 02 [AABBCCFF].mkv', 'Other Story OVA [AABBCCAB].mkv'] :
        ['Example - 01 [AABBCCDD].mkv', 'Example - 02 [AABBCCEE].mkv'];
      if(single)names.pop();
      const raw = { name: 'Example Season Pack', files: names.map(name => ({ length: 1000, path: [name] })),
        'piece length': 16384, pieces: Buffer.alloc(20, 97) };
      const metainfo = encode({ info: raw });
      const packHash = createHash('sha1').update(encode(raw)).digest('hex');
      const root = '/Downloads/negev/' + packHash;
      const chosen = { ...candidate, title: single?'Example - 01':residual ? '[Group] Example Season 1 + OVA' :
        '[Group] Example (2020) Season 1 | Shared Name', size: names.length * 1000 };
      const selected = names.slice(0, residual ? 1 : 2).map((name, index) => ({ name, size: 1000, episodeIds: [1001 + index],
        registeredEd2k: (index ? 'B' : 'A').repeat(32) }));
      const episodeIds = selected.flatMap(file => file.episodeIds);
      const priorities = names.map(() => 1);
      let adds = 0;
      const input = options({ request, ledger, readEvidence: async () => ({
        ...absent(), episodeIds,
        importFence: { ...absent().importFence, episodeIds },
      }), prowlarrFetch: async url => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...chosen, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(metainfo, { headers: { 'content-type': 'application/x-bittorrent' } }),
      qbittorrentFetch: async (url, init) => {
        const endpoint = new URL(url).pathname;
        if (endpoint.endsWith('/version')) return new Response('v5.3.0');
        if (endpoint.endsWith('/info')) return Response.json(adds
          ? [{ ...torrent, hash: packHash, save_path: root, amount_left: chosen.size }] : []);
        if (endpoint.endsWith('/add')) { adds++; return new Response('Ok.'); }
        if (endpoint.endsWith('/filePrio')) {
          const body = new URLSearchParams(init.body);
          for (const index of body.get('id').split('|')) priorities[Number(index)] = Number(body.get('priority'));
          return new Response('');
        }
        if (endpoint.endsWith('/files')) return Response.json(names.map((name, index) =>
          ({ name, index, size: 1000, progress: 0, priority: priorities[index] })));
        if (endpoint.endsWith('/properties')) return Response.json({ save_path: root, download_path: '' });
        throw new Error('Unexpected qBittorrent path ' + endpoint);
      } });
      const outcome = await submitMissingCandidate({ ...input, candidate: chosen,
        ...(single?{request:{...request,monitorFuture:true}}:{}),
        detail: { ...baseDetail, page: 1, nextPage: null },
        episodeIds, plannedFiles: selected, expectedHash: packHash,
        ...(residual ? { searchQuery: 'Example 01 DVD' } : {}),
        releaseQueries: async () => ['Shared Name (2020)'],
        readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
          items: scenario === 'shared alias' ? [{ anidbId: 43, title: 'Shared Name', aliases: ['Shared Name OAD'], relation: 'Side Story' }] :
            residual ? [{ anidbId: 43, title: 'Other Story', relation: 'Side Story' }] : [] }),
        readRegisteredIdentity: async ({ file }) => selected.find((value, index) =>
          (completeProof || !single && !residual && index === 0) && value.name === file.name && value.episodeIds[0] === file.episodeIds[0])?.registeredEd2k,
      });
      if (completeProof) {
        assert.equal(outcome.state, 'stopped_observed', JSON.stringify(outcome));
        assert.equal(adds, 1);
        assert.deepEqual(ledger.getFilePlan(outcome.attemptId), selected);
        if (residual) {
          assert.deepEqual(ledger.getTorrentSelection(outcome.attemptId).excludedFileNames, names.slice(1).sort());
          assert.deepEqual(priorities, [1, 0, 0, 0]);
        }
      } else {
        assert.equal(outcome.state, 'held', JSON.stringify(outcome));
        assert.equal(adds, 0);
      }
    });
  }
});

test('a saved OVA preview cannot send a regular season episode on the franchise alias alone', async () =>
  withLedgers(async ({ request, ledger }) => {
    const name = 'Example.S07E01.Another.Story.mkv';
    const metainfo = Buffer.from(`d6:lengthi1000e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae`);
    const expectedHash = createHash('sha1').update(metainfo).digest('hex');
    const selected = { ...candidate, title: 'Example S07E01 Another Story' };
    const calls = [];
    const result = await submitMissingCandidate({ ...options({
      request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: async url => new URL(url).pathname.endsWith('/search')
        ? Response.json([{ ...selected, protocol: 'torrent', downloadUrl: proxy }])
        : new Response(Buffer.concat([Buffer.from('d4:info'), metainfo, Buffer.from('e')]), {
            headers: { 'content-type': 'application/x-bittorrent' },
          }),
      qbittorrentFetch: qbittorrentFetch(calls),
    }), candidate: selected, expectedHash, searchQuery: 'Example',
      detail: { ...baseDetail, title: 'Example: Snowy Day', format: 'OVA' },
      releaseQueries: async () => ['Example'],
      plannedFiles: [{ name, size: 1000, episodeIds: [1001] }],
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42, items: [] }),
      offlineLookup: async () => ({ status: 204 }),
    });
    assert.equal(result.reason, 'related_installment_mismatch', JSON.stringify(result));
    assert.equal(ledger.inspectRequestAttempts(request.id).state, 'no_attempt');
    assert.deepEqual(calls, []);
  }, { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1001] }));

test('a cached pack cannot authorize an individual descriptor at submission',async()=>
  withLedgers(async({request,ledger})=>{
    const calls=[];
    const input=options({request,ledger,readEvidence:async()=>absent(),
      prowlarrFetch:prowlarrFetch(),qbittorrentFetch:qbittorrentFetch(calls)});
    const result=await submitMissingCandidate({...input,requireCompleteSeason:true});
    assert.equal(result.reason,'preflight_mapping_changed');
    assert.equal(calls.some(c=>c.endpoint.endsWith('/add')),false);
  }));

for(const version of ['1.0 You Are (Not) Alone','1.11 You Are (Not) Alone','1.11v2 You Are (Not) Alone','2.22v2 You Can (Not) Advance','3.0+1.01v3 Thrice Upon a Time','2.22 You Can (Not) Advance','3.0+1.01 Thrice Upon a Time'])
test('movie decimal installment checked before reservation '+version,()=>withLedgers(async({request,ledger})=>{
 const title='Example: 1.0 You Are (Not) Alone',name='Example '+version+' (2007) [1080p].mkv';
 const chosen={...candidate,title:'[Team] '+title+' [1080p]',seeders:10};
 const info=Buffer.from('d6:lengthi1000e4:name'+name.length+':'+name+'12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
 const bytes=Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]);
 const hash=createHash('sha1').update(info).digest('hex'),root='/Downloads/negev/'+hash;
 const detail={state:'details',page:1,nextPage:null,complete:true,total:1,restricted:false,anidbId:42,kind:'movie',format:'Movie',title,
   episodes:[{id:5001,number:1,type:'Episode',title:'Feature'}]};
 const related=async()=>({state:'related_titles',anidbId:42,items:[]});
 const preview=await previewRequestCandidate({requestId:request.id,candidate:chosen,readRequest:()=>request,
   loadDetail:async()=>detail,readRelatedTitles:related,offlineLookup:async()=>({status:204}),
   prepare:async()=>({state:'prepared_stopped',files:[{...files[0],name}],version:'v1',expected:{hash},totalBytes:1000})});
 let adds=0;
 const input=options({request,ledger,readEvidence:async()=>({...absent(),episodeIds:[5001],importFence:{...absent().importFence,episodeIds:[5001]}}),
  prowlarrFetch:async url=>new URL(url).pathname.endsWith('/search')?Response.json([{...chosen,protocol:'torrent',downloadUrl:proxy}]):new Response(bytes,{headers:{'content-type':'application/x-bittorrent'}}),
  qbittorrentFetch:async url=>{
   const op=new URL(url).pathname.split('/').pop();
   if(op==='add'){adds++;return new Response('Ok.')}
   if(op==='version')return new Response('v5.3.0');
   return Response.json(({info:adds?[{...torrent,hash,save_path:root}]:[],files:[{...files[0],name}],properties:{save_path:root,download_path:''}})[op]);
  }});
 const result=await submitMissingCandidate({...input,candidate:chosen,detail,episodeIds:undefined,plannedFiles:undefined,
   readRelatedTitles:related,offlineLookup:async()=>({status:204})});
 const correct=version.startsWith('1.');
 assert.equal(adds,Number(correct),JSON.stringify({result,preview:preview.reason}));
 assert.equal(preview.state,correct?'preflight':'held',JSON.stringify(preview));
 assert.equal(result.state,correct?'stopped_observed':'held');
},{state:'ready',anidbId:42,kind:'movie',monitorFuture:false,episodeIds:[5001]}));

test('a decimal revision of a compound film number never proves or contradicts it by itself',async()=>{
 const {selectedFileConflict}=await import('../src/acquisition/selected-file-evidence.mjs');
 const title='Example: 3.0+1.01 Thrice Upon a Time';
 for(const [version,conflict] of [['3.0+1.0',false],['3.33',true],['1.11',true],['3.0+2.0',true]]){
  const held=selectedFileConflict({detail:{kind:'movie',title},aliases:[],candidate:{title,seeders:10},
   files:[{name:'Example '+version+' (2021) [1080p].mkv'}]});
  assert.equal(!!held,conflict,version);
 }
});

for (const kind of ['clean','source','unknown','initials','first','second','bare','rival'])
test('title diagnostics preserve actual reservation and reopened Start for '+kind,async t=>{
  const {stoppedPack}=await import('./helpers/stopped-pack.mjs');
  const single=['clean','source','unknown','initials'].includes(kind), count=single?1:6;
  const episodes=Array.from({length:12},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2023-02-10'}));
  const ids=episodes.map(e=>e.id);
  const numbers=Array.from({length:count},(_,i)=>single?2:kind==='second'?i+7:i+1);
  const names=numbers.map(n=> (kind==='unknown'?'Distant Name':kind==='initials'?'XYZ':'Example')+(kind==='bare'?' Lesson'+String.fromCharCode(65+n):' S01E'+String(n).padStart(2,'0'))+(kind==='source'?' BluRay':' WEB-DL')+'.mkv');
  const title='Example'+(kind==='rival'?' Rival':'')+(single?' S01E02':kind==='second'?' S01 (07-12)':' S01 (01-06)')+' [1080p WEB-DL]';
  const x=await stoppedPack(t,{anidbId:42,episodeIds:ids,count,selected:[],reserve:false,exactSingle:single,fileNames:names,releaseTitle:title,priorityFailure:'none'});
  x.state.clock=Date.UTC(2026,11,28);
  const detail={anidbId:42,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,page:1,nextPage:null,total:12,title:'Example',endDate:'2023-04-01',airDate:'2023-01-01',episodeCount:12,episodes};
  const request={id:x.requestId,title:detail.title,anidbId:42,episodeIds:ids,status:'held',kind:'series',monitorFuture:false};
  const opts={readRequest:()=>request,loadDetail:async()=>detail,releaseQueries:async()=>['Example'],readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),offlineLookup:async()=>({status:204}),readPublicCoverage:({episodeIds})=>({availableEpisodeIds:episodeIds.filter(id=>id===1001),verifiedTargets:Number(episodeIds.includes(1001)),targetCount:episodeIds.length})};
  const candidate=x.candidate;
  const holds=[];
  const preview=await previewRequestCandidate({...opts,requestId:request.id,candidate,prepare:async()=>x.prepared,verifiedAvailableEpisodeIds:[1001],onTitleHold:(...v)=>holds.push(v)});
  const picked=numbers.filter(n=>n!==1).map(n=>1000+n);
  const plannedFiles=names.flatMap((name,i)=>numbers[i]===1?[]:[{name,size:100,episodeIds:[1000+numbers[i]]}]);
  const result=await submitMissingCandidate({...opts,candidate,request,detail,expectedHash:x.hash,searchQuery:'Example',episodeIds:picked,plannedFiles,ledger:x.ledger,publicLibraryIds:[102],
  readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
  prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
  Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
  qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
  let start;if(result.state==='stopped_observed'){x.useAttempt(result.attemptId);x.reopen();start=await x.start(opts)}

  const valid=['clean','first','second'].includes(kind);
  if(valid){
    assert.equal(preview.state,'preflight');
    assert.equal(result.state,'stopped_observed');
    assert.equal(start?.state,'start_unknown');
    assert.deepEqual(x.files.map(f=>f.priority),numbers.map(n=>Number(n!==1)));
  }else{
    const reason=kind==='bare'?'ambiguous_or_unrequested_video':'release_title_mismatch';
    assert.equal(preview.reason,reason);
    assert.equal(result.reason,reason);
    if(kind!=='bare')assert.equal(holds[0][0],kind==='source'?4:kind==='rival'?3:6);
  }
  assert.equal(x.state.adds,Number(valid));
  assert.equal(x.state.starts,Number(valid));
});

test('a dated same-ID main title can plan an explicitly matching season only with fresh exact evidence', async t => {
  const {stoppedPack}=await import('./helpers/stopped-pack.mjs');
  const {parseAniDbTitleDump}=await import('../src/catalogue/anidb-title-index.mjs');
  const {createAniMapRawDetailReader}=await import('../src/catalogue/animap-raw-detail.mjs');
  const {createFastDetailReader}=await import('../src/catalogue/fast-detail-reader.mjs');
  const names=['Kita no Hoshi ga Mieru! (2026)','A Star in the North! (2026)'];
  const entry=parseAniDbTitleDump(['42|1|x-jat|'+names[0],'42|4|en|'+names[1],
    '42|2|en|Kita no Hoshi ga Mieru 2nd Season','42|2|en|A Star in the North! Season 2'].join('\n')).get(42);
  const releaseQueries=Object.assign(async()=>entry.releaseQueries,{aliases:()=>[...entry.aliases]});
  const raw=createAniMapRawDetailReader({fetchImpl:async()=>Response.json({anime:{
    '@id':'42','@restricted':'false',type:'TV Series',episodecount:'2',startdate:'2026-01-01',enddate:'2026-01-08',
    titles:{title:names.map((x,i)=>({'#text':x,'@lang':i?'en':'x-jat','@type':i?'official':'main'}))},
    episodes:{episode:baseDetail.episodes.map(e=>({'@id':String(e.id),epno:{'@type':'1','#text':String(e.number)},
      airdate:'2026-01-08',title:{'#text':'Chapter '+e.number}}))}}})});
  const loadDetail=createFastDetailReader({prefer:'shoko',fallbackOnExplicitMissing:true,
    shoko:async()=>({state:'detail_pending',anidbId:42,titleMissing:true}),archive:input=>raw.read(input)});
  const detail=await loadDetail({anidbId:42,page:1});
  assert.equal(detail.title,names[1]);
  const stem='Kita no Hoshi ga Mieru';
  const x=await stoppedPack(t,{selected:[1,2],reserve:false,priorityFailure:'none',
    releaseTitle:'[Team] '+stem+'! (Season 02) [1080p][Batch]',
    fileNames:[1,2].map(n=>stem+' - S02E0'+n+'.mkv')});
  x.state.clock=Date.UTC(2026,10,1);
  const chosen=x.candidate;
  const request=x.requests.getRequest(x.requestId);
  const exact=async({filename})=>{
    const id=filename.includes('E01')?1001:1002;
    return {status:200,release:{ProviderName:'Offline Importer',ID:'offline://42-'+id,OriginalFilename:filename,
      IsCorrupted:false,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};
  };
  const evidence={releaseQueries,loadDetail,offlineLookup:exact,
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]})};
  const check=overrides=>previewRequestCandidate({...evidence,requestId:request.id,readRequest:()=>request,
    candidate:chosen,prepare:async({query})=>{
      assert.ok(entry.releaseQueries.includes(query));
      return x.prepared;
    },...overrides});
  const preview=await check({});
  assert.equal(preview.state,'preflight',JSON.stringify(preview));
  assert.equal(preview.shokoPreview,'exact');
  for(const overrides of [
    {offlineLookup:async()=>({status:204})},
    {offlineLookup:async()=>({status:503})},
    {offlineLookup:async x=>x.filename.includes('E02')?{status:204}:exact(x)},
    {candidate:{...chosen,title:chosen.title.replace('02','01')}},
    {candidate:{...chosen,title:chosen.title.replace('(Season 02)','')}},
    {candidate:{...chosen,title:chosen.title.replace(stem,stem+' Another Story')}},
    {releaseQueries:Object.assign(async()=>entry.releaseQueries,{aliases:()=>[...entry.aliases,stem+' Season 3']})},
    {readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:41,relation:'Prequel',title:stem}]})}
  ])assert.equal((await check(overrides)).state,'held');
  const run=(offlineLookup,listing=chosen)=>submitMissingCandidate({...evidence,offlineLookup,candidate:listing,request,detail,
    searchQuery:preview.searchQuery,plannedFiles:preview.files,episodeIds:preview.episodeIds,expectedHash:x.hash,
    ledger:x.ledger,publicLibraryIds:[102],readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
    prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],
      fetchImpl:async url=>new URL(url).pathname.endsWith('/search')
        ?Response.json([{...listing,protocol:'torrent',downloadUrl:proxy.replace('/3/','/7/')}])
        :new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
    qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',
      sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
  assert.equal((await run(async()=>({status:204}))).state,'held');
  for(const tag of ['[Season One]','[First Season]','(Season One)','(First Season)']){
    const listing={...chosen,title:chosen.title+' '+tag};
    assert.equal((await check({candidate:listing})).state,'held');
    assert.equal((await run(exact,listing)).state,'held');
  }
  assert.equal(x.state.adds,0);
  const result=await run(exact);
  assert.equal(result.state,'stopped_observed',JSON.stringify(result));
  assert.equal(x.state.adds,1);
  x.useAttempt(result.attemptId);
  x.reopen();
  const contrary=Object.assign(async()=>entry.releaseQueries,{aliases:()=>[...entry.aliases,stem+' Season 3']});
  await x.start({...evidence,releaseQueries:contrary});
  assert.equal(x.state.starts,0);
  x.reopen();
  await x.start(evidence);
  assert.equal(x.state.starts,1);
});

const pinCases=['same','case','absent','changed','duplicate','mixed','reverse','empty','malformed','busy',
  'expired','matching-changed','matching-unknown'];
for (const scenario of [...pinCases.map(revision=>'pin-'+revision),
  'empty', 'prediction', 'registered', 'range', 'matching', 'upgrade', 'legacy',
  'repeated','bracketed','spaced','saved-repeat','saved-bracket','saved-dot',
  'x','words','underscored','saved-x','saved-words','saved-ep','adjacent','saved-adjacent','prefix','saved-prefix'])
test('single regular coordinates across submission and first Start: '+scenario, async t => {
  const {stoppedPack}=await import('./helpers/stopped-pack.mjs');
  const previous = ['upgrade','legacy'].includes(scenario) || scenario.startsWith('saved-');
  const coordinate={repeated:'S01E02 [S1E2v2]',bracketed:'[S01E02]',spaced:'S01 E02',
    'saved-repeat':'S01E02 S01E02','saved-bracket':'(S01E02)','saved-dot':'S01.E02',
    x:'01×02',words:'Season 1 Episode 02',underscored:'S01_E02',
    'saved-x':'1x02','saved-words':'Season 1 Episode 02','saved-ep':'S01Ep02',adjacent:'[S01E02][1080p]',
    'saved-adjacent':'S01E02[WEB]',prefix:'[1080p][S01E02]','saved-prefix':'[WEB](S01E02)'}[scenario]??'S01E02';
  const title='Example '+coordinate+(scenario==='range'?' - E09':'')+' [1080p WEB-DL]';
  const ids=[1001,1002];
  const pin=scenario.startsWith('pin-') ? scenario.slice(4) : null;
  const id=scenario==='matching'||pin?.startsWith('matching-')?1002:1001;
  const name=(id===1002?'S01E02':'S01E01')+(pin?' [AABBCCDD]':'')+'.mkv';
  const x=await stoppedPack(t,{anidbId:42,episodeIds:ids,count:1,selected:[1],reserve:previous,
    exactSingle:true,fileNames:[name],releaseTitle:title,priorityFailure:'none'});
  x.state.clock=Date.UTC(2026,11,28);
  const detail={anidbId:42,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,
    page:1,nextPage:null,total:2,title:'Example',endDate:'2023-04-01',airDate:'2023-01-01',episodeCount:2,
    episodes:ids.map((id,i)=>({id,number:i+1,type:'Episode',title:'Lesson',airDate:'2023-02-10'}))};
  const request={id:x.requestId,title:detail.title,anidbId:42,episodeIds:ids,status:'held',kind:'series',monitorFuture:false};
  const opts={readRequest:()=>request,loadDetail:async()=>detail,releaseQueries:async()=>['Example'],
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
    offlineLookup:async({filename})=>scenario==='prediction'?{status:200,release:{ProviderName:'Offline Importer',
      ID:'offline://42-1001',OriginalFilename:filename,IsCorrupted:false,
      CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:100}]}}:{status:204}};
  const candidate=x.candidate;
  const registered=Boolean(pin)||scenario==='registered';
  const pinned='A'.repeat(32);
  if(registered) opts.readRegisteredIdentity=async ({file})=>file.name===name && file.episodeIds[0]===id?pinned:null;
  const valid=registered || ['matching','range'].includes(scenario);
  if(previous){
    assert.equal((await x.submit()).state,'stopped_observed');
    if(scenario==='legacy')x.dropSelection();
  }else{
    const preview=await previewRequestCandidate({...opts,requestId:request.id,candidate,registeredEpisodeIds:registered?[id]:undefined,prepare:async()=>x.prepared});
    const result=await submitMissingCandidate({...opts,candidate,request,detail,expectedHash:x.hash,searchQuery:'Example',
      episodeIds:[id],plannedFiles:preview.files??[{name,size:100,episodeIds:[id],...(registered?{registeredEd2k:pinned}:{})}],ledger:x.ledger,publicLibraryIds:[102],
      readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
      prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>
        new URL(url).pathname.endsWith('/search')?Response.json([{...candidate,protocol:'torrent',
          downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
          new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
      qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',
        fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
    if(!valid){
      assert.deepEqual([preview.reason,result.reason,x.state.adds],['ambiguous_episode_numbering','ambiguous_episode_numbering',0]);
      return;
    }
    assert.equal(preview.reason??preview.state,'preflight');
    assert.equal(result.reason??result.state,'stopped_observed');
    if(registered)assert.equal(preview.files[0].registeredEd2k,pinned);
    x.useAttempt(result.attemptId);
  }
  x.reopen();
  if(pin){
    const {createAniDbCorrespondence}=await import('../src/identity/anidb-correspondence.mjs');
    const row={anidb_file_id:77,anidb_id:42,anidb_episode_id:id,size:100,crc32:'aabbccdd',ed2k:pinned};
    const changed={...row,ed2k:'F'.repeat(32)};
    const results={same:[row],case:[{...row,ed2k:pinned.toLowerCase()}],changed:[changed],
      duplicate:[changed,changed],mixed:[row,changed],reverse:[changed,row],empty:[],absent:[{...row,ed2k:null}],
      malformed:[{...row,ed2k:'bad'}],expired:[changed],'matching-changed':[changed],'matching-unknown':[]};
    let calls=0;
    const inspect=createAniDbCorrespondence({now:()=>x.state.clock,fetchImpl:async()=>{
      calls++;
      if(pin==='busy')return new Response(null,{status:503});
      return Response.json(pin==='expired' && calls===1?[row]:results[pin]);
    }});
    opts.inspectCorrespondence=async input=>{
      if(pin==='expired'){
        await inspect(input);
        x.state.clock+=7*3600_000;
      }
      return inspect(input);
    };
    const start=await x.start(opts);
    const allowed=['same','case','matching-unknown'].includes(pin);
    const different=['changed','duplicate','mixed','reverse','expired','matching-changed'].includes(pin);
    assert.equal(start.reason??start.state,allowed?'start_unknown':different?'file_wrong_identity':'file_identity_unverified');
    assert.equal(x.state.starts,Number(allowed));
    assert.equal(calls,pin==='expired'?2:1);
    return;
  }
  const start=await x.start(opts);
  assert.equal(start.reason??start.state,valid?'start_unknown':'ambiguous_episode_numbering');
  assert.equal(x.state.starts,Number(valid));
});

test('single coordinate veto requires two distinct local regular numbers and one video', async () => {
  const {conflictingSingleEpisode}=await import('../src/acquisition/selected-file-evidence.mjs');
  const detail={kind:'series',episodes:[1,2].map(number=>({type:'Episode',number,id:1000+number}))};
  const check=(title,name='Ex S01E01v2.mkv',extra=[],ids=[1001])=>
    conflictingSingleEpisode(detail,title,[{name,episodeIds:ids}],[{name},...extra.map(name=>({name}))]);
  assert.equal(check('Example S01E02 [1080p]'),true);
  for(const prefix of ['[WEB](S01E02)','[1080p][S01E02v2]','[WEB][S01E02][1080p]',
    '[WEB]S01E02','(WEB)[S01E02]','[WEB-DL 1080p][S01E02]','1080p[S01E02]','720p(S01E02)']){
    const title='[Cloud] Example '+prefix;
    assert.equal(check(title),true,title);
    assert.equal(check('Example S01E01',title+'.mkv',[],[1002]),true,title);
    assert.equal(check(title,'Example S01E02.mkv',[],[1002]),false,title);
  }
  for(const title of ['[WEB][S01E02] Example','[Cloud][WEB][S01E02] Example','Example [Cloud][S01E02]',
    'Example [1080p][S01E02][E09]','Example [WEB][S01E02] - 09','Example [WEB][S01E02][Batch]',
    'Example [WEB][S01E02][S02E03]','Example [WEB][S01E02.5]','Example [WEB)[S01E02]',
    '1080p[S01E02] Example','[Cloud] 1080p[S01E02] Example','Example1080p[S01E02]',
    'Example 1080p[S01E02] - E09','Example 1080p[S01E02][S02E03]'])
    assert.equal(check(title),false,title);
  for (const label of ['S01-E02','S01E02 (S01E02)','[S01E02]','S01.E02','Ｓ０１Ｅ０２ [S1E2]',
    'S01 - E02','1x02','01×02','Season 1 Episode 02','S01Ep02','[S01E02v2]',
    '[S01E02][1080p]','(S01E02)[WEB]','S01E02[1080p]','[S01E02][v2]','[S01E02] [E02]','[S01E02][S01E02]'])
    assert.equal(check('Example '+label),true,label);
  for (const label of ['[S01E02] Example','Example S01E02 [S01E01]','Example S01E02 [S01E02-E12]',
    'Example S01E02 S01E02 - 12','Example [S01E02] - 12','Example S01E02 (S01E02) Batch',
    'Example [S01E02v2] E01','Example [S01E02.5]','Example S01E02 S02E02',
    'Example S01.E02 1x01','Example 1x02 [S01E01]','Example [S01E02] SP01',
    'Example [1x02] 1x03','Example 1x02-1x09','Example 1x02 - S01E12','Example 1920x1080',
    'Example 1x02.5','Example S01 E02 + 03','Example [S01E02] (Movie)',
    'Example [S01E02] [01-12]','Example 1x02 (01-12)','Example S01.E02 01-12',
    'Example [S01E02][01-12]','Example [S01E02][E01]','Example [S01E02][S01E09]',
    'Example [S01E02][OVA]','Example [S01E02][1080p','Example (S01E02)[Batch]'])
    assert.equal(check(label),false,label);
  assert.equal(check('Example S01E02','S01E01.mkv',['S01E01.srt']),true);
  for(const label of ['S01E02-E12','S01E02 - 12','S01E02 ~ 12','S01E02–12','S01E02 S01E01',
    'S01E02 (Batch)','S01E01','S02E02','S00E02','S01E14','01-02','E02','02']){
    assert.equal(check('Example '+label),false,label);
  }
  assert.equal(check('Example S01E02','S01E13.mkv'),false);
  assert.equal(check('Example S01E02','S01E01.mkv',['NCOP.mkv']),false);
  assert.equal(check('Example S01E02','S01E01.mkv',[],[1002]),false);
  assert.equal(check('Example S01E02','S01E01.mkv',[],[1001,1002]),false);
});

for(const scenario of ['reverse','colon','symbol','word','ordinary','late-rival','one','unverified','rival','suffix','season','year','changed']){
 test('registered regular full title conjunction through reopened Start: '+scenario,async t=>{
  const {stoppedPack}=await import('./helpers/stopped-pack.mjs');
  const series=scenario==='colon'?'Sky Legend: Blue & Red':scenario==='word'?'Sky Legend Blue and Red':'Sky Legend Blue & Red';
  const stem=['word','reverse'].includes(scenario)?'Sky Legend Blue & Red':'Sky Legend Blue and Red';
  const name=stem+(scenario==='suffix'?' Returns':scenario==='year'?' (2020)':'')+
    (scenario==='season'?' S02E01.mkv':' S01E01.mkv');
  const ids=scenario==='one'?[1001]:[1001,1002],title=(scenario==='reverse'?'Sky Legend Blue and Red':series.replace(':',''))+' S01E01 [1080p WEB-DL]';
  const x=await stoppedPack(t,{anidbId:42,episodeIds:ids,count:1,selected:[1],reserve:false,
    exactSingle:true,fileNames:[name],releaseTitle:title,priorityFailure:'none'});
  x.state.clock=Date.UTC(2026,11,28);
  const detail={anidbId:42,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,
    page:1,nextPage:null,total:ids.length,title:series,endDate:'2023-04-01',airDate:'2023-01-01',episodeCount:2,
    episodes:ids.map((id,i)=>({id,number:i+1,type:'Episode',title:'Lesson',airDate:'2023-02-10'}))};
  const request={id:x.requestId,title:series,anidbId:42,episodeIds:ids,status:'held',kind:'series',monitorFuture:false};
  const id=1001,candidate=x.candidate,registered=scenario!=='unverified',pinned='A'.repeat(32);
  const opts={readRequest:()=>request,loadDetail:async()=>detail,releaseQueries:async()=>[series],
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:scenario==='rival'?
      [{anidbId:41,title:stem,relation:'Prequel'}]:[]}),offlineLookup:async()=>({status:204})};
  if(registered)opts.readRegisteredIdentity=async()=>pinned;
  if(scenario==='ordinary')opts.offlineLookup=async()=>({status:200,release:{ProviderName:'Offline Importer',
    IsCorrupted:false,OriginalFilename:name,ID:'offline://41-900',CrossReferences:[{AnidbAnimeID:41,
      AnidbEpisodeID:900,PercentageStart:0,PercentageEnd:100}]}});
  const preview=await previewRequestCandidate({...opts,requestId:request.id,candidate,registeredEpisodeIds:registered&&scenario!=='ordinary'?[id]:undefined,prepare:async()=>x.prepared});
  if(scenario==='changed')opts.readRegisteredIdentity=async()=>'B'.repeat(32);
    const result=await submitMissingCandidate({...opts,candidate,request,detail,expectedHash:x.hash,searchQuery:series,
      episodeIds:[id],plannedFiles:[{name,size:100,episodeIds:[id],...(registered?{registeredEd2k:pinned}:{})}],ledger:x.ledger,publicLibraryIds:[102],
      readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
      prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>
        new URL(url).pathname.endsWith('/search')?Response.json([{...candidate,protocol:'torrent',
          downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
          new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
      qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',
        fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});

  if(['reverse','colon','symbol','word','late-rival','one','ordinary'].includes(scenario)){
    assert.deepEqual([preview.reason??preview.state,result.reason??result.state],['preflight','stopped_observed']);
    x.useAttempt(result.attemptId);
    x.reopen();
    if(scenario==='late-rival')opts.readRelatedTitles=async()=>({state:'related_titles',anidbId:42,items:[{anidbId:41,title:stem,relation:'Prequel'}]});
    const start=await x.start(opts);
    if(scenario==='late-rival'){assert.equal(start.state,'held');assert.equal(x.state.starts,0);return;}
    assert.equal(start.reason??start.state,'start_unknown');
    assert.equal(x.state.starts,1);
  }else{
    if(scenario!=='changed')assert.equal(preview.state,'held');
    assert.equal(result.state,'held');
    assert.equal(x.state.adds,0);
  }
 });
}

for (const alternate of [false,true]) {
 for (const scenario of ['full','reopened','lost','changed','wrong-episode','rival','no-crc','suffix','special','unverified','owned','late-rival','submit-rival','late-number','other-plan','busy','two-crcs','contradiction','missing-detail','incomplete','withdrawn','opposite','unpinned',
    ...(alternate?['nf',...['S02P01','Season Two','Second Season','SP01','2x02','02x02','Movie','OAV','PV01','02×02'].flatMap(tag=>['caption:'+tag,'member:'+tag]),'tag-season','tag-ova','file-season','file-short','tag-control','absent-format','late-format','group-coordinate','file-coordinate','wrong-season','plural','no-full','untrusted','late-alias','late-loss','late-switch']:[])]) {
  test((alternate?'conjunction subtitle':'exact single registration')+' within a season: '+scenario,async t=>{
    const {stoppedPack}=await import('./helpers/stopped-pack.mjs');
    const series=alternate?'Sky Legend: Blue & Red':'Sky Legend', ids=[1001,1002], id=1001;
    const stem=alternate?'Blue and Red'+(scenario==='plural'?'s':''):series;
    const name=(scenario.startsWith('member:')?'['+scenario.slice(7)+'] ':{ 'file-coordinate':'[S01E03] ', 'file-season':'[Season 2] ', 'file-short':'[S02] ' }[scenario]??'')+stem+(scenario==='suffix'?' Returns':scenario==='special'?' OVA':'')+
      (alternate?scenario==='nf'?' S01E01 1080p NF WEB-DL DUAL AAC2.0 H.264':' S01E01 1080p AMZN WEB-DL':'')+
      (scenario==='no-crc'?'':scenario==='two-crcs'?' [AAAAABCD] [1234ABCD]':' [1234ABCD]')+'.mkv';
    const title=(alternate?(scenario.startsWith('caption:')?'['+scenario.slice(8)+'] ':{'group-coordinate':'[S01E03] ','wrong-season':'[S02] ','tag-season':'[Season 2] ','tag-ova':'[OVA] ','tag-control':'[GroupV2] '}[scenario]??'[Group] '):'')+stem+(scenario==='opposite'?' S01E01 [S02] [1080p WEB-DL]':scenario==='unpinned'?' - 01 [1080p WEB-DL]':scenario==='wrong-episode'?' S01E02':' S01E01')+
      (alternate?(scenario==='nf'?' 1080p NF WEB-DL DUAL AAC2.0 H.264':' 1080p AMZN WEB-DL DUAL DDP2.0 H.264')+(scenario==='no-full'?'':' ('+
        (scenario==='untrusted'?'Lost Legend: Blue & Red':series)+', Dual-Audio, Multi-Subs)'):' [1080p WEB-DL]');
    const x=await stoppedPack(t,{anidbId:42,episodeIds:ids,count:1,selected:[1],reserve:false,
      exactSingle:true,fileNames:[name],releaseTitle:title,priorityFailure:'none'});
    x.state.clock=Date.UTC(2026,11,28);
    const detail={anidbId:42,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,
      page:1,nextPage:null,total:2,title:series,endDate:'2023-04-01',airDate:'2023-01-01',episodeCount:2,
      episodes:ids.map((id,i)=>({id,number:i+1,type:'Episode',title:'Lesson',airDate:'2023-02-10'}))};
    const request={id:x.requestId,title:series,anidbId:42,episodeIds:ids,status:'held',kind:'series',monitorFuture:false};
    if(scenario==='absent-format')delete detail.format;
    const candidate=scenario==='other-plan'?{...x.candidate,targetEpisodeId:1002}:x.candidate, reads=[];
    let rival=scenario==='rival', proof=scenario==='busy'?{state:'held',reason:'provider_unavailable'}:scenario==='unverified'?null:'A'.repeat(32);
    const opts={readRequest:()=>request,loadDetail:async()=>detail,releaseQueries:async()=>[series],
      readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:rival?
        [{anidbId:41,title:series,relation:'Prequel'}]:[]}),offlineLookup:async()=>({status:204}),
      readRegisteredIdentity:async({file})=>{
        reads.push(file.episodeIds[0]);
        return file.name===name && file.episodeIds[0]===(scenario==='contradiction'?1002:id) ? proof : null;
      }};
    const preview=await previewRequestCandidate({...opts,requestId:request.id,candidate,
      verifiedAvailableEpisodeIds:scenario==='owned'?[id]:[],prepare:async()=>x.prepared});
    if(!['full','reopened','lost','changed','late-rival','late-number','submit-rival','missing-detail','incomplete','withdrawn','late-alias','late-loss','late-switch','nf','tag-control','late-format'].includes(scenario)){
      assert.equal(preview.state,'held');
      assert.ok(reads.length<=1);
      if (scenario==='owned') assert.deepEqual(reads,[]);
      assert.equal(x.state.adds,0);
      return;
    }
    assert.equal(preview.state,'preflight',preview.reason);
    assert.deepEqual(reads,[id]);
    assert.deepEqual(preview.files,[{name,size:100,episodeIds:[id],registeredEd2k:proof}]);
    rival=scenario==='submit-rival';
    if(scenario==='lost')proof=null;
    if(scenario==='changed')proof='B'.repeat(32);
    const result=await submitMissingCandidate({...opts,candidate,request,detail,expectedHash:x.hash,searchQuery:series,
      episodeIds:[id],plannedFiles:preview.files,ledger:x.ledger,publicLibraryIds:[102],
      readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
      prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>
        new URL(url).pathname.endsWith('/search')?Response.json([{...candidate,protocol:'torrent',
          downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
          new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
      qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',
        fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
    if(['lost','changed','submit-rival'].includes(scenario)){
      assert.equal(result.state,'held');assert.equal(x.state.adds,0);return;
    }
    assert.equal(result.state,'stopped_observed',result.reason);
    x.useAttempt(result.attemptId);
    if(scenario!=='full')x.reopen();
    rival=scenario==='late-rival';
    if(scenario==='late-number')detail.episodes.reverse().forEach((e,i)=>{e.number=i+1;});
    if(scenario==='missing-detail')opts.loadDetail=undefined;
    if(scenario==='incomplete')detail.complete=false;
    if(scenario==='withdrawn')opts.inspectCorrespondence=async()=>({state:'contradicted'});
    if(scenario==='late-format')delete detail.format;
    if(scenario==='late-alias'){
      detail.title='Sky Legend: Yellow & Gold';
      opts.releaseQueries=async()=>[detail.title];
    }
    if(scenario==='late-loss')proof=null;
    if(scenario==='late-switch')proof='C'.repeat(32);
    const hold=rival||['late-number','missing-detail','incomplete','withdrawn','late-alias','late-loss','late-switch','late-format'].includes(scenario);
    const start=await x.start(opts);
    assert.equal(start.state,hold?'held':'start_unknown');
    assert.equal(x.state.starts,hold?0:1);
  });
 }
}

test('a matching saved preview cannot override an opposing advertised v1 hash at submission', async () =>
  withLedgers(async ({ request, ledger }) => {
    const calls = [];
    const input = options({ request, ledger, readEvidence: async () => absent(),
      prowlarrFetch: prowlarrFetch(), qbittorrentFetch: qbittorrentFetch(calls) });
    const result = await submitMissingCandidate({ ...input, expectedHash: hash, searchQuery: 'Example',
      releaseQueries: async () => ['Example'], candidate: { ...candidate, infoHash: 'b'.repeat(40) } });
    assert.equal(result.reason, 'preflight_torrent_changed');
    assert.deepEqual(calls, []);
  }));
