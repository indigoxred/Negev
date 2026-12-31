import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp,rm } from 'node:fs/promises';
import { openCandidateCheckCache } from '../src/acquisition/candidate-check-cache.mjs';
import { decodePackComparison } from '../src/acquisition/pack-comparison.mjs';
import { createHash } from 'node:crypto';
import { createAcquisitionRequestProcessor } from
  '../src/acquisition/acquisition-request-processor.mjs';

const assertAttempt = (result, attemptId) => {
  assert.equal(result.state, 'stopped_observed');
  assert.equal(result.attemptId, attemptId);
};

const request = { id: 4, anidbId: 42, kind: 'series', status: 'held',
  episodeIds: [1001, 1002] };
const candidate = (n) => ({ indexerId: 7, guid: `candidate-${n}`,
  title: `Example - 0${n}`, size: 1000, evidence: 'unverified' });
const detail = { state: 'details', complete: true, total: 2, anidbId: 42,
  title: 'Example', kind: 'series', restricted: false,
  episodes: [{ id: 1001, number: 1, type: 'Episode' },
    { id: 1002, number: 2, type: 'Episode' }] };
const preflight = { state: 'preflight', requestId: 4, anidbId: 42,
  torrentHash: 'a'.repeat(40), episodeIds: [1001],
  files: [{ name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] }] };

test('future-only Auto cannot re-acquire a previously playable Manual episode', async () => {
  let episodeIds = [1001];
  const selected = candidate(2);
  const searches = [];
  const attempts = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => ({ ...request, episodeIds, monitorFuture: true }),
    readReleaseControl: () => ({ mode: 'auto', phase: 'consumed',
      futureOnlyOptedInOn: '2026-11-01', futureOnlyExcludedEpisodeIds: [1001] }),
    today: () => '2026-11-03',
    readPublicCoverage: async row => ({ targetCount: row.episodeIds.length,
      verifiedTargets: 0, availableEpisodeIds: [] }),
    discoverCandidates: async input => {
      searches.push(input.searchTargetEpisodeId);
      return { state: 'candidates', requestId: 4, anidbId: 42, items: [selected] };
    },
    previewCandidate: async () => ({ ...preflight, episodeIds: [1002],
      files: [{ name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }] }),
    loadDetail: async () => ({ ...detail, episodes: [
      { ...detail.episodes[0], airDate: '2026-10-01' },
      { ...detail.episodes[1], airDate: '2026-11-02' },
    ] }),
    submitCandidate: async input => {
      attempts.push(input.episodeIds);
      return { state: 'stopped_observed', attemptId: 5 };
    },
  });
  assert.equal((await process({ requestId: 4 })).reason, 'release_selection_pending');
  assert.deepEqual(searches, []);
  episodeIds = [1001, 1002];
  assertAttempt(await process({ requestId: 4 }), 5);
  assert.deepEqual(searches, [1002]);
  assert.deepEqual(attempts, [[1002]]);
});

test('Auto inspects a requested Special title but still filters wrong seasons before metainfo', async () => {
  const selected = { ...candidate(21), title: 'Example - S21v2 [1080p]' };
  const episodeIds = [2021];
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => ({ ...request, title: 'Example', episodeIds }),
    loadDetail: async () => ({ ...detail, total: 3,
      episodes: [...detail.episodes, { id: 2021, number: 21, type: 'Special' }] }),
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
      items: [{ anidbId: 43, title: 'Example Second Season', relation: 'Sequel' }] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4, anidbId: 42,
      items: [{ ...candidate(22), title: 'Example - S22 [1080p]' },
        { ...candidate(23), title: 'Example S21E01v2 [1080p]' },
        { ...candidate(24), title: 'Example S21v2 [1080p]' }, selected] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.title);
      return { ...preflight, episodeIds,
        files: [{ name: 'Example - S21v2 [1080p].mkv', size: 1000, episodeIds }] };
    },
    submitCandidate: async (input) => {
      assert.deepEqual(input.episodeIds, episodeIds);
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, [selected.title]);
});

test('a persisted manual choice bypasses search, pins metainfo and uses the normal guarded submit',async()=>{
  let searches=0,submits=0,consumed=0,changed=false;
  const selected={...candidate(2),title:'Example - 01 1080p',seeders:20};
  const process=createAcquisitionRequestProcessor({readRequest:()=>request,
    readReleaseControl:()=>({phase:'chosen',revision:2,selection:{candidate:selected,preview:preflight}}),
    consumeReleaseChoice:()=>{consumed++;},discoverCandidates:async()=>{searches++;},
    previewCandidate:async()=>({...preflight,torrentHash:(changed?'b':'a').repeat(40)}),
    loadDetail:async()=>detail,submitCandidate:async input=>{
      assert.equal(input.candidate.guid,selected.guid);assert.deepEqual(input.episodeIds,[1001]);
      submits++;return {state:'stopped_observed',attemptId:11};}});
  changed=true;assert.equal((await process({requestId:4})).reason,'release_choice_changed');
  assert.equal(submits,0);changed=false;
  assert.equal((await process({requestId:4})).state,'stopped_observed');
  assert.equal(searches,0);assert.equal(submits,1);assert.equal(consumed,1);
});

test('a Manual regular season choice rechecks its exact registered manifest and rejects a changed digest', async () => {
  const selected = { ...candidate(2), title: 'Example Season 1', seeders: 20 };
  const exact = { ...preflight, episodeIds: [1001, 1002], files: [1001, 1002].map(id => ({
    name: `Example - 0${id - 1000} [AABBCC0${id - 1000}].mkv`, size: 1000, episodeIds: [id], registeredEd2k: 'A'.repeat(32),
  })) };
  let registeredEpisodeIds, submissions = 0, changed = false;
  const process = createAcquisitionRequestProcessor({ readRequest: () => request,
    readReleaseControl: () => ({ phase: 'chosen', revision: 2, mode: 'manual', selection: { candidate: selected, preview: exact } }),
    consumeReleaseChoice: () => true, discoverCandidates: async () => assert.fail('unexpected search'),
    previewCandidate: async input => {
      registeredEpisodeIds = input.registeredEpisodeIds;
      return changed ? { ...exact, files: [{ ...exact.files[0], registeredEd2k: 'B'.repeat(32) }, exact.files[1]] } : exact;
    },
    loadDetail: async () => detail,
    readRegisteredIdentity: async ({ file }) => exact.files.find(row => row.name === file.name &&
      row.episodeIds[0] === file.episodeIds[0])?.registeredEd2k ?? null,
    submitCandidate: async ({ plannedFiles }) => {
      assert.deepEqual(plannedFiles, exact.files);
      submissions++;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  const result = await process({ requestId: 4 });
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.deepEqual(registeredEpisodeIds, [1001, 1002]);
  changed = true;
  assert.equal((await process({ requestId: 4 })).reason, 'release_choice_changed');
  assert.equal(submissions, 1);
});

for (const mode of ['manual', 'auto']) test(`a saved ${mode} residual keeps the season scope for exact dispatch`, async () => {
  const selected = { ...candidate(2), title: 'Example Season 1 + OVA', seeders: 20 };
  const name = 'Example 01v2 [DVD][AABBCCDD].mkv';
  const file = { name, size: 1000, episodeIds: [1001], registeredEd2k: 'A'.repeat(32) };
  const exact = { ...preflight, files: [file], mappingFiles: [
    { name, size: 1000 },
    { name: 'Example - 02 [AABBCCEE].mkv', size: 1000 },
    { name: 'Example - 02 [AABBCCFF].mkv', size: 1000 },
    { name: 'Example OVA [AABBCCAB].mkv', size: 1000 },
  ] };
  const process = createAcquisitionRequestProcessor({ readRequest: () => request,
    readReleaseControl: () => ({ phase: 'chosen', revision: 2, mode, selection: { candidate: selected, preview: exact } }),
    readPublicCoverage: async () => ({ targetCount: 2, verifiedTargets: 1, availableEpisodeIds: [1002] }),
    consumeReleaseChoice: () => true, discoverCandidates: async () => assert.fail('unexpected search'),
    previewCandidate: async ({ registeredEpisodeIds }) => {
      assert.deepEqual(registeredEpisodeIds, [1001]);
      return exact;
    },
    loadDetail: async () => detail,
    readRegisteredIdentity: async ({ file: checked }) => {
      assert.equal(checked.name, name, 'unrelated files must not require provider proof');
      return file.registeredEd2k;
    },
    submitCandidate: async submission => {
      assert.deepEqual(submission.request.episodeIds, [1001, 1002]);
      assert.deepEqual(submission.episodeIds, [1001]);
      assert.deepEqual(submission.plannedFiles, [file]);
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
});

test('a pinned registered Special retains its own proof path in a mixed request', async () => {
  const special = { id: 2001, number: 1, type: 'Special' };
  const selected = { ...candidate(2), title: 'Example Specials', seeders: 20 };
  const file = { name: 'Example S01 [AABBCCDD].mkv', size: 1000,
    episodeIds: [special.id], registeredEd2k: 'A'.repeat(32) };
  const exact = { ...preflight, episodeIds: [special.id], files: [file], mappingFiles: [
    { name: file.name, size: file.size }, { name: 'Example - 01 [AABBCCEE].mkv', size: 1000 },
  ] };
  const process = createAcquisitionRequestProcessor({
    readRequest: () => ({ ...request, episodeIds: [1001, special.id] }),
    readReleaseControl: () => ({ phase: 'chosen', revision: 2, mode: 'manual', selection: { candidate: selected, preview: exact } }),
    consumeReleaseChoice: () => true, discoverCandidates: async () => assert.fail('unexpected search'),
    previewCandidate: async () => exact,
    loadDetail: async () => ({ ...detail, total: 3, episodes: [...detail.episodes, special] }),
    readRegisteredIdentity: async ({ file: checked }) => checked.name === file.name ? file.registeredEd2k : null,
    submitCandidate: async submission => {
      assert.deepEqual(submission.request.episodeIds, [special.id]);
      assert.deepEqual(submission.plannedFiles, [file]);
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
});

test('Auto refines a search only when the rest of the season is verified playable', async () => {
  const scopes = [];
  let availableEpisodeIds = [1002];
  const process = createAcquisitionRequestProcessor({ readRequest: () => request,
    readPublicCoverage: async () => ({ targetCount: 2, verifiedTargets: availableEpisodeIds.length, availableEpisodeIds }),
    discoverCandidates: async input => {
      scopes.push(input);
      return { state: 'candidates', requestId: 4, anidbId: 42, items: [] };
    },
    loadDetail: async () => detail,
    previewCandidate: async () => assert.fail('no candidates to inspect'),
    submitCandidate: async () => assert.fail('no candidates to submit'),
  });
  await process({ requestId: 4 });
  availableEpisodeIds = [];
  await process({ requestId: 4 });
  assert.equal(scopes[0].searchTargetEpisodeId, 1001);
  assert.equal(scopes[0].refineResidual, true);
  assert.equal(scopes[1].refineResidual, undefined);
});
test('an unanswered interactive choice blocks search without blocking other pipeline stages',async()=>{
  let calls=0;const process=createAcquisitionRequestProcessor({readRequest:()=>request,
    readReleaseControl:()=>({phase:'proposal',mode:'auto'}),
    discoverCandidates:async()=>{calls++;},previewCandidate:async()=>{},loadDetail:async()=>detail,
    submitCandidate:async()=>{calls++;}});
  assert.equal((await process({requestId:4})).reason,'release_selection_pending');assert.equal(calls,0);
});
test('restart consumes only an exactly owned chosen torrent and can check another episode while it downloads',async()=>{
 let consumed=0,searches=0;
 const process=createAcquisitionRequestProcessor({readRequest:()=>request,
   readReleaseControl:()=>({phase:'chosen',revision:2,selection:{candidate:candidate(1),preview:preflight}}),
   consumeReleaseChoice:()=>{consumed++;},
   readChosenAttempt:async()=>({torrentHash:preflight.torrentHash,files:preflight.files}),
   discoverCandidates:async()=>{searches++;return {state:'candidates',requestId:4,anidbId:42,items:[]};},
   previewCandidate:async()=>{},loadDetail:async()=>detail,submitCandidate:async()=>{throw Error('Unexpected download');}});
 assert.equal((await process({requestId:4})).reason,'no_release_candidates');
 assert.equal(consumed,1);assert.equal(searches,1);
});

test('an uncertain owned episode cannot block an independently missing episode or receive another grab', async () => {
  const selected = [], targets = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: async () => ({ verifiedTargets: 0, targetCount: 2,
      availableEpisodeIds: [], uncertainEpisodeIds: [1001] }),
    discoverCandidates: async (input) => {
      targets.push(input.searchTargetEpisodeId);
      return { state: 'candidates', requestId: 4, anidbId: 42,
        items: [candidate(1), candidate(2)] };
    },
    previewCandidate: async ({ candidate: item }) => item.guid === 'candidate-1'
      ? preflight : { ...preflight, episodeIds: [1002], files: [{
        name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }] },
    loadDetail: async () => detail,
    submitCandidate: async ({ episodeIds }) => {
      selected.push(episodeIds); return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assert.equal((await process({ requestId: 4 })).state, 'stopped_observed');
  assert.deepEqual(targets, [1002]);
  assert.deepEqual(selected, [[1002]]);
});

test('transient preflight failures advance to later releases and use a provider retry, not an empty-release verdict', async () => {
  let ready = false;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, maxPreflights: 3,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [1, 2, 3, 4].map(candidate) }),
    previewCandidate: async ({ candidate: item }) => ready && item.guid === 'candidate-4'
      ? preflight : { state: 'held', reason: 'provider_unavailable' },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'release_preflight_unavailable');
  assert.equal(first.nextCandidateOffset, 3);
  ready = true;
  assert.equal((await process({ requestId: 4, candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint })).state, 'stopped_observed');
});

test('an incomplete search cannot silently choose a 720p fallback', async () => {
  let submits = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, searchIncomplete: true,
      items: [{ ...candidate(1), title: 'Example - 01 720p',
        seeders: 12 }] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async () => { submits++; },
  });
  const result = await process({ requestId: 4 });
  assert.equal(result.state, 'held');
  assert.equal(result.reason, 'release_search_incomplete');
  assert.equal(submits, 0);
});

test('an incomplete alias search can use a strong verified 1080p result', async () => {
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, searchIncomplete: true,
      items: [{ ...candidate(1), title: 'Example - 01 1080p',
        seeders: 12 }] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async () =>
      ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
});

test('a completed series selects a verified full-season plan before an episode', async () => {
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example - 01 BD 1080p', seeders: 12 },
        { ...candidate(2), title: 'Example Season 1 WEB 720p', seeders: 5 },
      ] }),
    previewCandidate: async ({ candidate: item }) => item.guid === 'candidate-2'
      ? { ...preflight, episodeIds: [1001, 1002], files: [
        { name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] },
        { name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] },
      ] }
      : preflight,
    loadDetail: async () => ({ ...detail, airDate: '2016-04-05',
      endDate: '2016-06-28' }),
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(selected, 'candidate-2');
});

test('a spaced-range 1080p pack is inspected before 480p episode fallback', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: '[Group] Example - 01 - 12 (1080p)',
          seeders: 12 },
        { ...candidate(2), title: '[Group] Example - 01 (480p)',
          seeders: 12 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return item.guid === 'candidate-1' ? { ...preflight,
        episodeIds: [1001, 1002], files: [
          { name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] },
          { name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] },
        ] } : preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-1']);
});

test('a completed-season pack check does not preview known single episodes', async () => {
  const inspected = [];
  const releases = Array.from({ length: 25 }, (_, index) => ({
    ...candidate(index + 1), title: `Example - S01E${String(index + 1).padStart(2, '0')} WEB 1080p`,
    seeders: 100 - index }));
  releases.push({ ...candidate(26), title: 'Example Season 1 WEB 1080p',
    seeders: 5 });
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    preferShokoPreview: true, maxPreflights: 3,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: releases }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => { throw Error('must not submit'); },
  });
  assert.equal((await process({ requestId: 4 })).reason,
    'season_pack_scan_complete');
  assert.deepEqual(inspected, ['candidate-26']);
});

test('a changing result set cannot restart completed-season pack phases', async () => {
  let items = [{ ...candidate(1), title: 'Example - 01 WEB 1080p', seeders: 10 }];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items }),
    previewCandidate: async () => ({ state: 'held', reason: 'unsafe_or_unselected_file' }),
    loadDetail: async () => detail,
    submitCandidate: async () => { throw Error('must not submit'); },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'season_pack_scan_complete');
  items = [{ ...candidate(2), title: 'Example - 02 WEB 1080p', seeders: 10 }];
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.reason, 'season_pack_uncertain_complete');
  const third = await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint });
  assert.equal(third.reason, 'no_safe_release');
});

test('a new strong 1080p candidate precedes an older unvisited 480p fallback', async () => {
  let items = [
    { ...candidate(1), title: 'Example - 01 WEB 1080p', seeders: 10 },
    { ...candidate(2), title: 'Example - 01 WEB 480p', seeders: 10 },
  ];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, maxPreflights: 1,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'airing', items }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-3' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 99 }),
  });
  const first = await process({ requestId: 4 });
  items = [...items, { ...candidate(3), title: 'Example - 01 WEB 1080p',
    seeders: 12 }];
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 99);
  assert.deepEqual(seen, ['candidate-1', 'candidate-3']);
});

test('promoting a new 1080p candidate preserves the cursor and 480p fallback', async () => {
  let items = [
    { ...candidate(1), title: 'Example - 01 WEB 1080p', seeders: 10 },
    { ...candidate(2), title: 'Example - 01 WEB 480p', seeders: 10 },
  ];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, maxPreflights: 1,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'airing', items }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-2' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 99 }),
  });
  const first = await process({ requestId: 4 });
  items = [...items, { ...candidate(3), title: 'Example - 01 WEB 1080p',
    seeders: 12 }];
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.reason, 'no_safe_release');
  assert.equal(second.nextCandidateOffset, 2);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint }), 99);
  assert.deepEqual(seen, ['candidate-1', 'candidate-3', 'candidate-2']);
});

test('an inconclusive 1080p preview outranks an exact 480p preview', async () => {
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'airing', items: [
        { ...candidate(1), title: 'Example - 01 WEB 1080p', seeders: 10 },
        { ...candidate(2), title: 'Example - 01 WEB 480p', seeders: 10 },
      ] }),
    previewCandidate: async ({ candidate: item }) => ({ ...preflight,
      shokoPreview: item.guid === 'candidate-1' ? 'uncertain' : 'exact' }),
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 99 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 99);
  assert.equal(selected, 'candidate-1');
});

test('completed-season quality is independent of the three-preview page boundary', async () => {
  const picked = [];
  for (const pageSize of [3, 4]) {
    const releases = [1, 2, 3, 4].map((number) => ({ ...candidate(number),
      title: `Example Season 1 WEB ${number === 4 ? '480p' : '1080p'} v${number}`,
      seeders: 10 }));
    const process = createAcquisitionRequestProcessor({
      readRequest: () => request, requireReleasePolicy: true,
      preferShokoPreview: true, maxPreflights: pageSize,
      discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
        anidbId: 42, releaseState: 'completed', items: releases }),
      previewCandidate: async ({ candidate: item }) => ({ ...preflight,
        shokoPreview: item.guid === 'candidate-4' ? 'exact' : 'uncertain',
        episodeIds: [1001, 1002], files: [1, 2].map((number) => ({
          name: `Example - 0${number}.mkv`, size: 1000,
          episodeIds: [1000 + number] })) }),
      loadDetail: async () => detail,
      submitCandidate: async ({ candidate: item }) => {
        picked.push({ pageSize, guid: item.guid });
        return { state: 'stopped_observed', attemptId: 99 };
      },
    });
    let result = await process({ requestId: 4 });
    for (let turn = 0; result.state === 'held' && turn < 6; turn++) {
      result = await process({ requestId: 4,
        candidateOffset: result.nextCandidateOffset,
        candidateFingerprint: result.nextCandidateFingerprint });
    }
    assertAttempt(result, 99);
  }
  assert.deepEqual(picked, [{ pageSize: 3, guid: 'candidate-1' },
    { pageSize: 4, guid: 'candidate-1' }]);
});

test('likely registration cannot downgrade a completed pack across candidate pages',async()=>{
 const picked=[];
 const releases=[1,2,3,4].map(i=>({...candidate(i),title:`Example batch WEB ${i===4?'720p':'1080p'}`,seeders:20}));
 const process=createAcquisitionRequestProcessor({readRequest:()=>request,requireReleasePolicy:true,
   preferShokoPreview:true,preferRegisteredCorrespondence:true,
   discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',items:releases}),
   previewCandidate:async({candidate:c})=>({...preflight,shokoPreview:'uncertain',episodeIds:[1001,1002],
     files:[1,2].map(n=>({name:`Example - 0${n}.mkv`,size:1000,episodeIds:[1000+n]})),
     correspondence:{files:[1,2].map(n=>({name:`Example - 0${n}.mkv`,size:1000,state:c.guid==='candidate-4'?'likely':'unknown'}))}}),
   loadDetail:async()=>detail,submitCandidate:async({candidate:c})=>{picked.push(c.guid);return {state:'stopped_observed',attemptId:99};}});
 let result=await process({requestId:4});
 for(let turn=0;result.state==='held'&&turn<6;turn++)result=await process({requestId:4,candidateOffset:result.nextCandidateOffset,candidateFingerprint:result.nextCandidateFingerprint});
 assertAttempt(result,99);assert.deepEqual(picked,['candidate-1']);
});

test('a slow candidate sweep keeps advancing through its finite candidate list', async () => {
  let clock = 100;
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    now: () => clock,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      clock = 900_101;
      return { state: 'held', reason: 'candidate_changed' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => { throw new Error('Unexpected submission'); },
  });
  const result = await process({ requestId: 4, scanStartedMs: 100 });
  assert.equal(result.reason, 'release_preflight_unavailable');
  assert.equal(result.nextCandidateOffset, 0);
  assert.equal(seen.length, 2);
});

test('fuzzy other-episode hits do not consume a target preview', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    maxPreflights: 1,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [
        { ...candidate(1), title: 'Example - 02 WEB 1080p',
          targetEpisodeId: 1001, targetedEpisode: false, seeders: 500 },
        { ...candidate(2), title: 'Example - 01 WEB 1080p',
          seeders: 20 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 99 }),
  });
  assertAttempt(await process({ requestId: 4 }), 99);
  assert.deepEqual(inspected, ['candidate-2']);
});

test('a later exact Shoko pack outranks an uncertain pack across bounded pages', async () => {
  let selected;
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    preferShokoPreview: true, maxPreflights: 2,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [1, 2, 3].map((number) =>
        ({ ...candidate(number), title: `Example Season 1 BD 1080p v${number}`,
          seeders: 10 - number })) }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return { ...preflight, episodeIds: [1001, 1002],
        shokoPreview: item.guid === 'candidate-3' ? 'exact' : 'uncertain',
        files: [1, 2].map((number) => ({ name: `Example - 0${number}.mkv`,
          size: 1000, episodeIds: [1000 + number] })) };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 14 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'season_pack_search_pending');
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 14);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-2', 'candidate-3']);
  assert.equal(selected, 'candidate-3');
});

test('an uncertain full pack still wins before individual episode fallback', async () => {
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true,
    preferShokoPreview: true, maxPreflights: 2,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example Season 1 WEB 1080p', seeders: 5 },
        { ...candidate(2), title: 'Example - 01 BD 1080p', seeders: 10 },
      ] }),
    previewCandidate: async ({ candidate: item }) => item.guid === 'candidate-1'
      ? { ...preflight, shokoPreview: 'uncertain', episodeIds: [1001, 1002],
        files: [1, 2].map((number) => ({ name: `Example - 0${number}.mkv`,
          size: 1000, episodeIds: [1000 + number] })) }
      : { ...preflight, shokoPreview: 'exact' },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 15 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'season_pack_scan_complete');
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 15);
  assert.equal(selected, 'candidate-1');
});

test('a completed series can use an episode only after the season pack fails preflight', async () => {
  const inspected = [];
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example - 01 BD 1080p', seeders: 12 },
        { ...candidate(2), title: 'Example Season 1 WEB 720p', seeders: 5 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return item.guid === 'candidate-2'
        ? { state: 'held', reason: 'ambiguous_or_unrequested_video' }
        : preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  const scan = await process({ requestId: 4 });
  assert.equal(scan.reason, 'season_pack_scan_complete');
  assert.equal(scan.nextCandidateOffset, 2);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: scan.nextCandidateOffset,
    candidateFingerprint: scan.nextCandidateFingerprint }), 11);
  assert.deepEqual(inspected, ['candidate-2', 'candidate-1']);
  assert.equal(selected, 'candidate-1');
});

test('completed-season coverage requires every missing episode ID, not equal counts', async () => {
  const fullRequest = { ...request, episodeIds: [1001, 1002, 1003, 1004] };
  const fullDetail = { ...detail, total: 4, episodes: [
    ...detail.episodes,
    { id: 1003, number: 3, type: 'Episode' },
    { id: 1004, number: 4, type: 'Episode' },
  ] };
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => fullRequest, requireReleasePolicy: true,
    readPublicCoverage: async () => ({ targetCount: 4, verifiedTargets: 1,
      availableEpisodeIds: [1004] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example Season 1 BD 1080p', seeders: 8 },
        { ...candidate(2), title: 'Example Season 1 WEB 1080p', seeders: 5 },
      ] }),
    previewCandidate: async ({ candidate: item }) => ({ ...preflight,
      episodeIds: item.guid === 'candidate-1'
        ? [1001, 1002, 1004] : [1001, 1002, 1003, 1004],
      files: (item.guid === 'candidate-1' ? [1, 2, 4] : [1, 2, 3, 4])
        .map((number) => ({ name: `Example - 0${number}.mkv`, size: 1000,
          episodeIds: [1000 + number] })),
    }),
    loadDetail: async () => fullDetail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(selected, 'candidate-2');
});

test('an unhinted full pack wins after a bounded sweep beyond an episode', async () => {
  const inspected = [];
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, maxPreflights: 2,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example - 01 BD 1080p', seeders: 12 },
        { ...candidate(2), title: 'Example - 02 BD 1080p', seeders: 10 },
        { ...candidate(3), title: 'Example Complete BD', seeders: 4 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return item.guid === 'candidate-3'
        ? { ...preflight, episodeIds: [1001, 1002], files: [
          { name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] },
          { name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] },
        ] } : { ...preflight, episodeIds: [item.guid === 'candidate-1' ?
          1001 : 1002], files: [{ name: `Example - 0${item.guid === 'candidate-1' ?
          1 : 2}.mkv`, size: 1000, episodeIds: [item.guid === 'candidate-1' ?
          1001 : 1002] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 12 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 12);
  assert.deepEqual(inspected, ['candidate-3']);
  assert.equal(selected, 'candidate-3');
});

test('episode fallback waits for all bounded pack pages, then resumes promptly', async () => {
  const inspected = [];
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, maxPreflights: 2,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items: [
        { ...candidate(1), title: 'Example Season 1 BD 1080p', seeders: 8 },
        { ...candidate(2), title: 'Example Batch WEB 720p', seeders: 5 },
        { ...candidate(3), title: 'Example - 01 BD 1080p', seeders: 4 },
        { ...candidate(4), title: 'Example - 02 WEB 720p', seeders: 3 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return ['candidate-1', 'candidate-2'].includes(item.guid)
        ? { state: 'held', reason: 'unsafe_or_unselected_file' }
        : { ...preflight, episodeIds: [item.guid === 'candidate-3' ? 1001 : 1002],
          files: [{ name: `Example - 0${item.guid === 'candidate-3' ? 1 : 2}.mkv`,
            size: 1000, episodeIds: [item.guid === 'candidate-3' ? 1001 : 1002] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      selected = item.guid;
      return { state: 'stopped_observed', attemptId: 13 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'season_pack_search_pending');
  assert.equal(first.nextCandidateOffset, 2);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.reason, 'season_pack_scan_complete');
  assert.equal(second.nextCandidateOffset, 4);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint }), 13);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-2',
    'candidate-3']);
  assert.equal(selected, 'candidate-3');
});

test('strict release policy never preflights zero-seed or dub-only releases', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [
        { ...candidate(1), title: 'Example - 01 English Dub 1080p', seeders: 50 },
        { ...candidate(2), title: 'Example - 01 BD 1080p', seeders: 0 },
        { ...candidate(3), title: 'Example - 01 WEB 1080p', seeders: 12 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-3']);
});

test('strict release policy tries BD before WEB and keeps 480p as a last fallback', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [
        { ...candidate(1), title: 'Example WEB 480p', seeders: 50 },
        { ...candidate(2), title: 'Example BD 1080p', seeders: 10 },
        { ...candidate(3), title: 'Example WEB 1080p', seeders: 20 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return item.guid === 'candidate-2' ?
        { state: 'held', reason: 'unsafe_or_unselected_file' } : preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-2', 'candidate-3']);
});

test('prefers an exact Shoko filename preview within a bounded candidate page', async () => {
  const inspected = [];
  let submitted;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return { ...preflight, shokoPreview: item.guid === 'candidate-2'
        ? 'exact' : 'uncertain' };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-2']);
  assert.equal(submitted, 'candidate-2');
});

test('retains one uncertain candidate when Shoko has no exact filename preview', async () => {
  let submitted;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => ({ ...preflight, shokoPreview: 'uncertain' }),
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(submitted, 'candidate-1');
});

test('a recovered target allows only an exact Shoko-previewed replacement', async () => {
  let submitted;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readRecoveredTargets: async () => [1001],
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => ({ ...preflight,
      shokoPreview: item.guid === 'candidate-2' ? 'exact' : 'uncertain' }),
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(submitted, 'candidate-2');
});

test('a recovered target cannot make a second speculative download', async () => {
  let submits = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readRecoveredTargets: async () => [1001],
    preferShokoPreview: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1)] }),
    previewCandidate: async () => ({ ...preflight,
      shokoPreview: 'uncertain' }),
    loadDetail: async () => detail,
    submitCandidate: async () => { submits++; return {
      state: 'stopped_observed', attemptId: 11 }; },
  });
  assert.equal((await process({ requestId: 4 })).reason, 'no_safe_release');
  assert.equal(submits, 0);
});

test('rotates missing regular episode search by queue pass', async () => {
  const targeted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 2,
      availableEpisodeIds: [] }),
    discoverCandidates: async ({ searchTargetEpisodeId }) => {
      targeted.push(searchTargetEpisodeId);
      return { state: 'candidates', requestId: 4, anidbId: 42, items: [] };
    },
    previewCandidate: async () => { throw Error('no candidate'); },
    loadDetail: async () => detail,
    submitCandidate: async () => { throw Error('no candidate'); },
  });
  assert.equal((await process({ requestId: 4, pass: 1 })).reason, 'no_release_candidates');
  assert.equal((await process({ requestId: 4, pass: 2 })).reason, 'no_release_candidates');
  assert.deepEqual(targeted, [1001, 1002]);
});

test('preflights a more seeded release first without weakening exact checks', async () => {
  const inspected = [];
  let submitted;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [
        { ...candidate(1), seeders: 1 },
        { ...candidate(2), seeders: 36 },
        { ...candidate(3), seeders: 0 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted = item.guid;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-2']);
  assert.equal(submitted, 'candidate-2');
});

test('known related installments do not consume the three metainfo checks', async () => {
  const inspected = [];
  let relationReads = 0;
  const original = { id: 4, anidbId: 461, title: 'Kanojo to Kanojo no Neko',
    kind: 'series', status: 'held', episodeIds: [5336] };
  const originalDetail = { ...detail, anidbId: 461,
    title: 'Kanojo to Kanojo no Neko', total: 1,
    episodes: [{ id: 5336, number: 1, type: 'Episode' }] };
  const wrong = ['Everything Flows', 'Everything Flow', 'Everything Flows',
    'Everything Flows'].map((suffix, i) => ({ ...candidate(i + 1),
      title: `[Group] Kanojo to Kanojo no Neko - ${suffix} - 01`,
      targetedEpisode: true, seeders: 20 - i }));
  const correct = { ...candidate(5),
    title: '[Arid] Kanojo to Kanojo no Neko: Their Standing Points',
    seeders: 7 };
  const process = createAcquisitionRequestProcessor({ maxPreflights: 1,
    readRequest: () => original,
    readRelatedTitles: async () => {
      relationReads++;
      return { state: 'related_titles', anidbId: 461, items: [
        { anidbId: 11874,
          title: 'Kanojo to Kanojo no Neko: Everything Flows',
          relation: 'Sequel' },
      ] };
    },
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 461, items: [...wrong, correct] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return { ...preflight, anidbId: 461, episodeIds: [5336],
        files: [{ name: 'Kanojo to Kanojo no Neko - 01.mkv', size: 1000,
          episodeIds: [5336] }] };
    },
    loadDetail: async () => originalDetail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(relationReads, 1);
  assert.deepEqual(inspected, ['candidate-5']);
});

test('prioritizes an exact episode query before more seeded generic results', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 1, targetCount: 2,
      availableEpisodeIds: [1001] }),
    discoverCandidates: async ({ searchTargetEpisodeId }) => {
      assert.equal(searchTargetEpisodeId, 1002);
      return { state: 'candidates', requestId: 4, anidbId: 42,
        items: [{ ...candidate(1), seeders: 100 },
          { ...candidate(2), seeders: 2, targetedEpisode: true }] };
    },
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return { ...preflight, episodeIds: [1002],
        files: [{ name: 'Example - 02.mkv', size: 1000,
          episodeIds: [1002] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  assertAttempt(await process({ requestId: 4 }), 12);
  assert.deepEqual(inspected, ['candidate-2']);
});

test('a zero-seeder episode hit yields to a seeded same-title release', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [
        { ...candidate(1), seeders: 0, targetedEpisode: true },
        { ...candidate(2), seeders: 7 },
      ] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 11 }),
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-2']);
});

test('new episode target leads the unvisited sweep on a later queue pass', async () => {
  const inspected = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 1,
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 2,
      availableEpisodeIds: [] }),
    discoverCandidates: async ({ searchTargetEpisodeId }) => ({
      state: 'candidates', requestId: 4, anidbId: 42,
      items: [
        { ...candidate(1), seeders: 2,
          targetedEpisode: searchTargetEpisodeId === 1001 },
        { ...candidate(2), seeders: 100 },
        { ...candidate(3), seeders: 1,
          targetedEpisode: searchTargetEpisodeId === 1002 },
      ],
    }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      return item.guid === 'candidate-3' ? { ...preflight,
        episodeIds: [1002], files: [{ name: 'Example - 02.mkv', size: 1000,
          episodeIds: [1002] }] } :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 13 }),
  });
  const first = await process({ requestId: 4, pass: 1 });
  assert.equal(first.reason, 'no_safe_release');
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4, pass: 2,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 13);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-3']);
});

test('a submitted episode advances the saved candidate cursor for other episodes', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      const episodeId = item.guid === 'candidate-1' ? 1001 : 1002;
      return { ...preflight, episodeIds: [episodeId],
        files: [{ name: `Example - ${episodeId === 1001 ? '01' : '02'}.mkv`, size: 1000,
          episodeIds: [episodeId] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return { state: 'stopped_observed', attemptId: seen.length + 10 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assertAttempt(second, 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('an owned busy target yields to another episode without a second grab', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      const episodeId = item.guid === 'candidate-1' ? 1001 : 1002;
      return { ...preflight, episodeIds: [episodeId],
        files: [{ name: `Example - ${episodeId === 1001 ? '01' : '02'}.mkv`,
          size: 1000, episodeIds: [episodeId] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-1'
        ? { state: 'held', reason: 'target_busy' }
        : { state: 'stopped_observed', attemptId: 12 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'target_busy');
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assertAttempt(second, 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('an externally owned hash yields to a different release on the next turn', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-1'
        ? { state: 'held', reason: 'candidate_hash_in_use' }
        : { state: 'stopped_observed', attemptId: 12 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'candidate_hash_in_use');
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assertAttempt(second, 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('bounded automatic path skips unsafe preflight and submits one exact stopped candidate', async () => {
  const inspected = [];
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42,
      items: [candidate(1), candidate(2), candidate(3)] }),
    previewCandidate: async ({ candidate: selected }) => {
      inspected.push(selected.guid);
      return selected.guid === 'candidate-1'
        ? { state: 'held', reason: 'ambiguous_or_unrequested_video' }
        : preflight;
    },
    loadDetail: async () => detail,
    submitCandidate: async (input) => {
      submitted.push(input);
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-2']);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0], { request, candidate: candidate(2), detail,
    episodeIds: [1001], plannedFiles: preflight.files, unsentReplacements: [],
    expectedHash: preflight.torrentHash });
});

test('an alias preflight passes its query to the guarded stopped submission', async () => {
  let selected;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, items: [candidate(1)] }),
    previewCandidate: async () => ({ ...preflight,
      searchQuery: 'Official English' }),
    loadDetail: async () => detail,
    submitCandidate: async (input) => {
      selected = input;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assert.equal((await process({ requestId: 4 })).state, 'stopped_observed');
  assert.equal(selected.searchQuery, 'Official English');
});

test('an alias episode query is retrieval evidence, not the identity title', async () => {
  let submitted = false;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, items: [{ ...candidate(1),
        title: 'Official English S01E01 WEB 1080p' }] }),
    previewCandidate: async () => ({ ...preflight,
      searchQuery: 'Official English 01',
      identityTitle: 'Official English',
      files: [{ name: 'Official English S01E01.mkv', size: 1000,
        episodeIds: [1001] }] }),
    loadDetail: async () => detail,
    submitCandidate: async ({ searchQuery }) => {
      submitted = true;
      assert.equal(searchQuery, 'Official English 01');
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 11);
  assert.equal(submitted, true);
});

test('unsafe or malformed release observations never reach stopped submission', async () => {
  for (const found of [
    { state: 'held', reason: 'release_search_unavailable' },
    { state: 'candidates', requestId: 4, anidbId: 99, items: [candidate(1)] },
    { state: 'candidates', requestId: 4, anidbId: 42, items: [] },
  ]) {
    let submits = 0;
    const process = createAcquisitionRequestProcessor({
      readRequest: () => request, discoverCandidates: async () => found,
      previewCandidate: async () => preflight, loadDetail: async () => detail,
      submitCandidate: async () => { submits++; },
    });
    assert.equal((await process({ requestId: 4 })).state, 'held');
    assert.equal(submits, 0);
  }
});

test('an unsafe changed catalogue or preflight identity cannot submit', async () => {
  for (const change of [
    { preview: { ...preflight, anidbId: 99 } },
    { preview: { ...preflight, episodeIds: [9999] } },
    { detail: { ...detail, restricted: null } },
    { detail: { ...detail, episodes: detail.episodes.slice(1), total: 1 } },
    { detail: { ...detail, episodes: [
      { ...detail.episodes[0], number: 2 },
      { ...detail.episodes[1], number: 1 },
    ] } },
  ]) {
    let submits = 0;
    const process = createAcquisitionRequestProcessor({
      readRequest: () => request,
      discoverCandidates: async () => ({ state: 'candidates',
        requestId: 4, anidbId: 42, items: [candidate(1)] }),
      previewCandidate: async () => change.preview ?? preflight,
      loadDetail: async () => change.detail ?? detail,
      submitCandidate: async () => { submits++; },
    });
    assert.equal((await process({ requestId: 4 })).state, 'held');
    assert.equal(submits, 0);
  }
});

test('later candidate batches can reach a fourth release without rechecking the first three', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42,
      items: [candidate(1), candidate(2), candidate(3), candidate(4)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-4' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.state, 'held');
  assert.equal(first.reason, 'no_safe_release');
  assert.equal(first.nextCandidateOffset, 3);
  assert.match(first.nextCandidateFingerprint, /^[0-9a-f]{64}:/);
  assertAttempt(await process({ requestId: 4, candidateOffset: 3,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2',
    'candidate-3', 'candidate-4']);
});

test('changed provider order preserves the saved candidate sweep', async () => {
  let order = [candidate(1), candidate(2), candidate(3), candidate(4)];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: order }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-4' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 3);
  order = [candidate(4), candidate(1), candidate(2), candidate(3)];
  assert.equal((await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint })).state,
  'stopped_observed');
  assert.deepEqual(seen, ['candidate-1', 'candidate-2',
    'candidate-3', 'candidate-4']);
});

test('a newly discovered release cannot restart the current candidate sweep', async () => {
  let items = [candidate(1), candidate(2), candidate(3), candidate(4)];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 1,
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-5' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 1);
  items = [{ ...candidate(5), seeders: 30 }, ...items];
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.nextCandidateOffset, 2);
  assert.equal(second.reason, 'no_safe_release');
  const third = await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint });
  assert.equal(third.nextCandidateOffset, 3);
  const fourth = await process({ requestId: 4,
    candidateOffset: third.nextCandidateOffset,
    candidateFingerprint: third.nextCandidateFingerprint });
  assert.equal(fourth.nextCandidateOffset, 4);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: fourth.nextCandidateOffset,
    candidateFingerprint: fourth.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2', 'candidate-3',
    'candidate-4', 'candidate-5']);
});

test('new targeted releases do not starve older unvisited candidates', async () => {
  let items = [candidate(1), candidate(2), candidate(3), candidate(4)];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 1,
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-4' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  items = [{ ...candidate(5), seeders: 30, targetedEpisode: true },
    candidate(2), candidate(3), candidate(4)];
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  items = [{ ...candidate(6), seeders: 40, targetedEpisode: true },
    candidate(3), candidate(4), { ...candidate(5), targetedEpisode: true }];
  const third = await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint });
  assertAttempt(await process({ requestId: 4,
    candidateOffset: third.nextCandidateOffset,
    candidateFingerprint: third.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2', 'candidate-3', 'candidate-4']);
});

test('a saved cursor from the previous fingerprint format resets safely once', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 1,
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => { throw Error('must not submit'); },
  });
  const first = await process({ requestId: 4, candidateOffset: 1,
    candidateFingerprint: `${'a'.repeat(64)}:${'b'.repeat(64)},${'c'.repeat(64)}` });
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.nextCandidateOffset, 0);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('a v1 quality cursor revisits candidates skipped by transient provider failure', async () => {
  const seen = [];
  const items = [candidate(1), candidate(2)].map((item) => ({
    ...item, title: `${item.title} 1080p`, seeders: 20 }));
  const hash = (value) => createHash('sha256').update(JSON.stringify(value))
    .digest('hex');
  const oldFingerprint = hash(['quality-policy-v1', 1001, 1002]);
  const oldOrder = items.map((item) => hash([item.indexerId, item.guid])).join(',');
  const process = createAcquisitionRequestProcessor({
    requireReleasePolicy: true, maxPreflights: 1, now: () => 900_101,
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items, releaseState: 'airing' }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return { state: 'held', reason: 'provider_unavailable' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => { throw Error('must not submit'); },
  });
  const result = await process({ requestId: 4, candidateOffset: 1,
    scanStartedMs: 100,
    candidateFingerprint: `${oldFingerprint}:${oldOrder}|` });
  // Upgrade revisits the skipped candidate, then lets the remaining page run.
  // Its durable quality hint survives until the bounded sweep returns to it.
  assert.equal(result.nextCandidateOffset, 1);
  assert.deepEqual(seen, ['candidate-1']);
  const second = await process({ requestId: 4,
    candidateOffset: result.nextCandidateOffset,
    candidateFingerprint: result.nextCandidateFingerprint });
  assert.equal(second.nextCandidateOffset, 0);
  const third = await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint });
  assert.equal(third.reason, 'release_preflight_unavailable');
  assert.deepEqual(seen, ['candidate-1', 'candidate-2', 'candidate-1']);
});

test('seeder ranking churn cannot starve a later candidate', async () => {
  let flip = false;
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 2,
    readRequest: () => request,
    discoverCandidates: async () => {
      flip = !flip;
      return { state: 'candidates', requestId: 4, anidbId: 42,
        items: [
          { ...candidate(1), seeders: flip ? 10 : 9 },
          { ...candidate(2), seeders: flip ? 9 : 10 },
          { ...candidate(3), seeders: 8 },
          { ...candidate(4), seeders: 7 },
        ] };
    },
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-4' ? preflight :
        { state: 'held', reason: 'unsafe_or_unselected_file' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 2);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2',
    'candidate-3', 'candidate-4']);
});

test('a newly aired target invalidates the saved candidate position', async () => {
  let requestedIds = [1001];
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    maxPreflights: 1,
    readRequest: () => ({ ...request, episodeIds: requestedIds }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return requestedIds.includes(1002) && item.guid === 'candidate-1'
        ? { ...preflight, episodeIds: [1002],
          files: [{ name: 'Example - 02.mkv', size: 1000,
            episodeIds: [1002] }] }
        : { state: 'held', reason: 'no_matching_episode' };
    },
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'stopped_observed', attemptId: 12 }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 1);
  requestedIds = [1001, 1002];
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-1']);
});

test('fully verified public coverage skips repeat indexer searches', async () => {
  const calls = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => {
      calls.push('coverage');
      return { verifiedTargets: 2, targetCount: 2 };
    },
    discoverCandidates: async () => { throw Error('indexer was queried'); },
    previewCandidate: async () => { throw Error('preview was queried'); },
    loadDetail: async () => { throw Error('detail was queried'); },
    submitCandidate: async () => { throw Error('torrent was submitted'); },
  });
  assert.deepEqual(await process({ requestId: 4, candidateOffset: 3 }),
    { state: 'held', reason: 'request_fully_available',
      nextCandidateOffset: 0 });
  assert.deepEqual(calls, ['coverage']);
});

test('partial public coverage still searches for missing requested episodes', async () => {
  let searches = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 1, targetCount: 2 }),
    discoverCandidates: async () => { searches++;
      return { state: 'candidates', requestId: 4, anidbId: 42, items: [] }; },
    previewCandidate: async () => { throw Error('no candidate'); },
    loadDetail: async () => { throw Error('no detail'); },
    submitCandidate: async () => { throw Error('no submission'); },
  });
  assert.equal((await process({ requestId: 4 })).reason, 'no_release_candidates');
  assert.equal(searches, 1);
});

test('preflight skips an exact already playable episode within the same bounded run', async () => {
  const previews = [];
  const submissions = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 1, targetCount: 2,
      availableEpisodeIds: [1001] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      previews.push(item.guid);
      return item.guid === 'candidate-1' ? preflight : {
        ...preflight, episodeIds: [1002],
        files: [{ name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }],
      };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submissions.push(item.guid);
      return { state: 'stopped_observed', attemptId: 12 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 12);
  assert.deepEqual(previews, ['candidate-1', 'candidate-2']);
  assert.deepEqual(submissions, ['candidate-2']);
});

test('an already playable first candidate does not hide a later missing episode', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-1' ? preflight : {
        ...preflight, episodeIds: [1002],
        files: [{ name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }],
      };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => item.guid === 'candidate-1'
      ? { state: 'held', reason: 'target_already_available' }
      : { state: 'stopped_observed', attemptId: 12 },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'target_already_available');
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4, candidateOffset: 1,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('a Shoko hold on a recently playable candidate yields to a missing episode', async () => {
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 1, targetCount: 2,
      availableEpisodeIds: [1001] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => item.guid === 'candidate-1'
      ? preflight : { ...preflight, episodeIds: [1002],
        files: [{ name: 'Example - 02.mkv', size: 1000,
          episodeIds: [1002] }] },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted.push(item.guid);
      return item.guid === 'candidate-1'
        ? { state: 'held', reason: 'target_not_proven_unimported', episodeId: 1001 }
        : { state: 'stopped_observed', attemptId: 12 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 12);
  assert.deepEqual(submitted, ['candidate-2']);
});

test('an uncertainty outside the selected targets cannot advance a candidate', async () => {
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 2,
      availableEpisodeIds: [] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'held',
      reason: 'target_not_proven_unimported', episodeId: 9999 }),
  });
  assert.deepEqual(await process({ requestId: 4 }),
    { state: 'held', reason: 'target_not_proven_unimported' });
});

test('a selected episode with unproven Shoko absence yields to a disjoint missing episode', async () => {
  const process = createAcquisitionRequestProcessor({ readRequest: () => request,
    readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 2, availableEpisodeIds: [] }),
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => item.guid === 'candidate-1' ? preflight : {
      ...preflight, episodeIds: [1002], files: [{ name: 'Example - 02.mkv', size: 1000,
        episodeIds: [1002] }] },
    loadDetail: async () => detail,
    submitCandidate: async ({ episodeIds }) => episodeIds[0] === 1001
      ? { state: 'held', reason: 'target_not_proven_unimported', episodeId: 1001 }
      : { state: 'stopped_observed', attemptId: 12 } });
  const first = await process({ requestId: 4 });
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4, candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
});

test('a terminally rejected release yields to a later eligible release', async () => {
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: selected }) => {
      submitted.push(selected.guid);
      return selected.guid === 'candidate-1'
        ? { state: 'held', reason: 'candidate_rejected' }
        : { state: 'stopped_observed', attemptId: 12 };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'candidate_rejected');
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(submitted, ['candidate-1', 'candidate-2']);
});

for (const reason of ['candidate_retired', 'candidate_claimed']) test(`${reason} yields to a later candidate`, async () => {
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: selected }) => selected.guid === 'candidate-1'
      ? { state: 'held', reason }
      : { state: 'stopped_observed', attemptId: 12 },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, reason);
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
});

test('an uncertain first-time target remains held across another release', async () => {
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates',
      requestId: 4, anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async () => preflight,
    loadDetail: async () => detail,
    submitCandidate: async () => ({ state: 'held',
      reason: 'uncertain_attempt_exhausted' }),
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'uncertain_attempt_exhausted');
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.reason, 'uncertain_attempt_exhausted');
  assert.equal(second.nextCandidateOffset, 0);
});

test('an exhausted uncertain episode does not starve a later distinct episode', async () => {
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2), candidate(3)] }),
    previewCandidate: async ({ candidate: item }) => {
      const episodeId = item.guid === 'candidate-3' ? 1002 : 1001;
      return { ...preflight, episodeIds: [episodeId],
        files: [{ name: `Example - ${episodeId === 1001 ? '01' : '02'}.mkv`,
          size: 1000, episodeIds: [episodeId] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted.push(item.guid);
      return item.guid === 'candidate-3'
        ? { state: 'stopped_observed', attemptId: 12 }
        : { state: 'held', reason: 'uncertain_attempt_exhausted' };
    },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'uncertain_attempt_exhausted');
  assert.equal(first.nextCandidateOffset, 1);
  const second = await process({ requestId: 4,
    candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint });
  assert.equal(second.reason, 'uncertain_attempt_exhausted');
  assert.equal(second.nextCandidateOffset, 2);
  const third = await process({ requestId: 4,
    candidateOffset: second.nextCandidateOffset,
    candidateFingerprint: second.nextCandidateFingerprint });
  assertAttempt(third, 12);
  assert.deepEqual(submitted, ['candidate-1', 'candidate-2', 'candidate-3']);
});

test('active old claims are skipped within the bounded preview pass', async () => {
  const inspected = [];
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2), candidate(3)] }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      const episodeId = item.guid === 'candidate-3' ? 1002 : 1001;
      return { ...preflight, episodeIds: [episodeId],
        files: [{ name: `Example - ${episodeId === 1001 ? '01' : '02'}.mkv`,
          size: 1000, episodeIds: [episodeId] }] };
    },
    inspectCandidateTargets: ({ episodeIds }) => ({ state:
      episodeIds[0] === 1001 ? 'skip_active' : 'eligible' }),
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => {
      submitted.push(item.guid);
      return { state: 'stopped_observed', attemptId: 12 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 12);
  assert.deepEqual(inspected, ['candidate-1', 'candidate-2', 'candidate-3']);
  assert.deepEqual(submitted, ['candidate-3']);
});

test('a page of active claims advances the candidate cursor without submission', async () => {
  let submissions = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2), candidate(3), candidate(4)] }),
    previewCandidate: async () => preflight,
    inspectCandidateTargets: () => ({ state: 'skip_active' }),
    loadDetail: async () => { throw Error('detail read'); },
    submitCandidate: async () => { submissions++; },
  });
  const result = await process({ requestId: 4 });
  assert.equal(result.reason, 'no_safe_release');
  assert.equal(result.nextCandidateOffset, 3);
  assert.equal(submissions, 0);
});

test('an import awaiting Plex does not hide a later missing episode candidate', async () => {
  const seen = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [candidate(1), candidate(2)] }),
    previewCandidate: async ({ candidate: item }) => {
      seen.push(item.guid);
      return item.guid === 'candidate-1' ? preflight : {
        ...preflight, episodeIds: [1002],
        files: [{ name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }],
      };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item }) => item.guid === 'candidate-1'
      ? { state: 'held', reason: 'target_not_proven_missing', episodeId: 1001 }
      : { state: 'stopped_observed', attemptId: 12 },
  });
  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'target_not_proven_missing');
  assert.equal(first.nextCandidateOffset, 1);
  assertAttempt(await process({ requestId: 4, candidateOffset: 1,
    candidateFingerprint: first.nextCandidateFingerprint }), 12);
  assert.deepEqual(seen, ['candidate-1', 'candidate-2']);
});

test('a saved linked-work choice resumes its exact files after another pack file is released', async () => {
  const files = [...preflight.files, { name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }];
  const saved = { ...preflight, packOwnedEpisodeIds: [1002] };
  const selected = candidate(1);
  let submitted = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => ({ ...request, linkedExtraWork: true, packOwnedEpisodeIds: [] }),
    readReleaseControl: () => ({ mode: 'manual', phase: 'chosen', selection: { candidate: selected, preview: saved } }),
    loadDetail: async () => detail,
    discoverCandidates: async () => assert.fail('Manual consent already exists'),
    previewCandidate: async () => ({ ...preflight, episodeIds: [1001, 1002], files, packOwnedEpisodeIds: [] }),
    submitCandidate: async ({ episodeIds, plannedFiles }) => {
      assert.deepEqual(episodeIds, [1001]);
      assert.deepEqual(plannedFiles, saved.files);
      submitted++;
      return { state: 'stopped_observed', attemptId: 5 };
    },
  });
  assertAttempt(await process({ requestId: 4 }), 5);
  assert.equal(submitted, 1);
});

test('a surviving eligible pack is revisited when a new candidate arrives between season phases', async () => {
  const existing = { ...candidate(41), title: 'Example Season 1 BD 1080p', seeders: 20 };
  const incoming = { ...candidate(42), title: 'Example Season 1 WEB 720p', seeders: 3 };
  let items = [existing];
  const inspected = [];
  const submitted = [];
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, preferShokoPreview: true,
    preferRegisteredCorrespondence: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, releaseState: 'completed', items }),
    previewCandidate: async ({ candidate: item }) => {
      inspected.push(item.guid);
      if (item === incoming) return { state: 'held', reason: 'invalid_metainfo' };
      return { ...preflight, episodeIds: [1001, 1002], shokoPreview: 'inconclusive',
        files: [{ name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] },
          { name: 'Example - 02.mkv', size: 1000, episodeIds: [1002] }] };
    },
    loadDetail: async () => detail,
    submitCandidate: async ({ candidate: item, episodeIds }) => {
      submitted.push(item.guid);
      assert.deepEqual(episodeIds, [1001, 1002]);
      return { state: 'stopped_observed', attemptId: 61 };
    },
  });

  const first = await process({ requestId: 4 });
  assert.equal(first.reason, 'season_pack_scan_complete');
  assert.deepEqual(submitted, []);

  items = [existing, incoming];
  assertAttempt(await process({ requestId: 4, candidateOffset: first.nextCandidateOffset,
    candidateFingerprint: first.nextCandidateFingerprint }), 61);
  assert.deepEqual(inspected, [existing.guid, existing.guid]);
  assert.deepEqual(submitted, [existing.guid]);
});

import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('replacement import holds yield across durable claims and rotate at the final candidate',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'yield-'));
  const path=join(dir,'test.sqlite');
  const ledger=openRequestLedger(path);
  ledger.submit({requesterId:1,requestKey:'catchup',nowMs:1,
    intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001,1002],monitorFuture:true}});
  ledger.close();
  let queue=openAcquisitionRequestQueue(path);
  t.after(()=>{queue.close();rmSync(dir,{recursive:true,force:true});});
  const submitted=[];
  let nowMs=1000;
  for(let i=0;i<11;i++){
    const claim=queue.claimNext({nowMs,priorityRequestId:1});
    assert.equal(claim.requestId,1);
    const worker=createAcquisitionRequestProcessor({
      readRequest:()=>({...request,id:1,monitorFuture:true}),
      discoverCandidates:async()=>({state:'candidates',requestId:1,anidbId:42,
        items:[candidate(1),{...candidate(1),guid:'alternate'},candidate(2)]}),
      previewCandidate:async({candidate:item})=>item.guid==='candidate-2'?
        {...preflight,requestId:1,episodeIds:[1002],files:[{name:'Example - 02.mkv',size:1000,episodeIds:[1002]}]}:
        {...preflight,requestId:1},
      loadDetail:async()=>detail,
      submitCandidate:async({candidate:item})=>{
        submitted.push(item.guid);
        if(item.guid==='candidate-2'&&i>=3)return {state:'stopped_observed',attemptId:12};
        return {state:'held',reason:'import_activity_unverified'};
      }
    });
    const result=await worker({...claim,candidateRound:queue.getCandidateRound(1)});
    if(result.state==='stopped_observed')break;
    assert.equal(result.reason,'import_activity_unverified');
    assert.equal(queue.recordResult({...result,requestId:1,pass:claim.pass,checkedMs:nowMs}).state,'recorded');
    assert.equal(queue.recordResult({...result,requestId:1,pass:claim.pass,checkedMs:nowMs}).reason,'stale_claim');
    const due=queue.getResult(1).nextDueMs;
    assert.ok(due>=nowMs+60000);
    nowMs=due;
    queue.close();queue=openAcquisitionRequestQueue(path);
  }
  assert.deepEqual(submitted,['candidate-1','alternate','candidate-2','candidate-1','alternate','candidate-2']);
  assert.equal(queue.getCandidateRound(1),1);
});

test('a Manual Pick held at the import fence never rotates or consumes the selection',async()=>{
  const selected={...candidate(1),title:'Example - 01 1080p',seeders:20};
  let consumed=0;
  const process=createAcquisitionRequestProcessor({readRequest:()=>request,
    readReleaseControl:()=>({mode:'manual',phase:'chosen',revision:2,selection:{candidate:selected,preview:preflight}}),
    consumeReleaseChoice:()=>{consumed++;},discoverCandidates:async()=>assert.fail(),
    previewCandidate:async()=>preflight,loadDetail:async()=>detail,
    submitCandidate:async()=>({state:'held',reason:'import_activity_unverified'})});
  const result=await process({requestId:4});
  assert.equal(result.reason,'import_activity_unverified');
  assert.equal(result.nextCandidateOffset,undefined);
  assert.equal(consumed,0);
});

test('an overlapping pack hold yields even if the pack disappears and new releases arrive',async()=>{
  let turn=0;
  const seen=[];
  const process=createAcquisitionRequestProcessor({readRequest:()=>request,
    discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,
      items:turn++===0?[{...candidate(3),title:'Example Complete'},candidate(2)]:[candidate(1),candidate(2)]}),
    previewCandidate:async({candidate:c})=>{
      const ids=c.guid==='candidate-3'?[1001,1002]:[1002];
      return {...preflight,episodeIds:ids,files:ids.map(id=>({name:'Example - 0'+(id-1000)+'.mkv',size:1000,episodeIds:[id]}))};
    },loadDetail:async()=>detail,
    submitCandidate:async({candidate:c})=>{seen.push(c.guid);return seen.length===1?
      {state:'held',reason:'replacement_scope_unverified'}:{state:'stopped_observed',attemptId:31};}});
  const first=await process({requestId:4});
  assert.equal(first.reason,'replacement_scope_unverified');
  assertAttempt(await process({requestId:4,candidateOffset:first.nextCandidateOffset,
    candidateFingerprint:first.nextCandidateFingerprint}),31);
  assert.deepEqual(seen,['candidate-3','candidate-2']);
});

test('only a verified Auto watch without a prior group decision may learn continuity',async()=>{
 for (const option of [{},{preference:null},{preference:{group:'Team'}},{mode:'manual'},{closed:true},{partial:true}]){
  const learned=[];
  const process=createAcquisitionRequestProcessor({
    readRequest:()=>({...request,monitorFuture:true,watchClosed:option.closed}),
    readReleaseControl:()=>({mode:'auto',phase:'consumed',revision:7,...option}),
    readPublicCoverage:async()=>({targetCount:2,verifiedTargets:2,...(!option.partial?{availableEpisodeIds:request.episodeIds}:{})}),
    rememberSubscription:(id,revision,available)=>learned.push([id,revision,[...available]]),
    discoverCandidates:assert.fail,previewCandidate:assert.fail,loadDetail:assert.fail,submitCandidate:assert.fail
  });
  await process({requestId:4});
  assert.deepEqual(learned,Object.keys(option).length?[]:[[4,7,request.episodeIds]]);
 }
});

test('completed single fallback inspects missing episodes before stronger owned hints and keeps misleading labels',async()=>{
  const {createRequestCandidateDiscovery}=await import('../src/acquisition/request-candidate-discovery.mjs');
  const ids=[1001,1002,1003,1004];
  const readRequest=()=>({...request,episodeIds:ids,monitorFuture:false});
  const loadDetail=async()=>({...detail,format:'TV Series',total:4,airDate:'2020-01-01',endDate:'2020-04-01',
    page:1,nextPage:null,episodes:ids.map((id,i)=>({id,number:i+1,title:'Episode '+(i+1),type:'Episode'}))});
  const items=[1,1,1,4,2,3].map((n,i)=>({...candidate(i),title:'[Team'+i+'] Example - 0'+n+' [1080p]',seeders:100-i*10}));
  const discoverCandidates=createRequestCandidateDiscovery({readRequest,loadDetail,pause:async()=>{},
    searchReleases:async()=>({state:'candidates',items})});
  const reads=[];
  const process=createAcquisitionRequestProcessor({readRequest,loadDetail,discoverCandidates,
    adaptive:true,requireReleasePolicy:true,maxPreflights:5,
    discoveryScope:(_id,targets)=>({owned:targets.filter(id=>id===1001)}),
    readPublicCoverage:async()=>({targetCount:4,verifiedTargets:2,availableEpisodeIds:[1001,1004]}),
    previewCandidate:async({candidate,isOwnedSingle})=>{
      reads.push([candidate.guid,isOwnedSingle?.(1001),isOwnedSingle?.(1002),isOwnedSingle?.(1004)]);
      return {...preflight};
    },
    submitCandidate:async()=>assert.fail('owned')});
  const result=await process({requestId:4});
  assert.deepEqual(reads.slice(0,2).map(row=>row[0]).sort(),['candidate-4','candidate-5'],JSON.stringify({result,reads}));
  for(const [, ...flags] of reads)assert.deepEqual(flags,[true,false,false]);
  assert.equal(new Set(reads.map(row=>row[0])).size,5);
  assert.equal(result.nextCandidateOffset,5);
  await process({requestId:4,pass:2,candidateOffset:5,candidateFingerprint:result.nextCandidateFingerprint});
  assert.equal(new Set(reads.map(row=>row[0])).size,6);
  assert.equal(reads.length,6);
});
test('completion holds claims without saying an owned download is running',async()=>{
  for(const completed of [true,false]){
    const process=createAcquisitionRequestProcessor({readRequest:()=>request,loadDetail:async()=>detail,
      discoveryScope:()=>({owned:request.episodeIds,allCompleted:completed}),
      discoverCandidates:async()=>assert.fail(),previewCandidate:async()=>assert.fail(),submitCandidate:async()=>assert.fail()});
    assert.equal((await process({requestId:4})).reason,completed?'awaiting_availability_evidence':'transfer_in_progress');
  }
});

test('busy metadata during preview preserves the page and stops inspecting other descriptors',async()=>{
  const reads=[];
  let readerBusy=true;
  const process=createAcquisitionRequestProcessor({readRequest:()=>request,loadDetail:async()=>detail,
    adaptive:true,requireReleasePolicy:true,
    discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',
      items:[1,2,3].map(i=>({...candidate(i),title:'[Team'+i+'] Example Complete 01-02 [1080p]',seeders:10}))}),
    previewCandidate:async({candidate})=>{reads.push(candidate.guid);return {state:'held',reason:'metadata_reader_busy',readerBusy}},
    submitCandidate:async()=>assert.fail('busy')});
  const result=await process({requestId:4});
  assert.equal(result.reason,'metadata_reader_busy');
  assert.equal(result.nextCandidateOffset,undefined);
  assert.equal(reads.length,1);
  // A candidate-specific timeout must not rewind the same page indefinitely.
  readerBusy=false;
  assert.equal((await process({requestId:4})).reason,'release_preflight_unavailable');
  assert.ok(reads.length>2);
});

test('final title check defers a busy reader without submitting or widening the choice',async()=>{
  for(const [state,reason] of [['busy','metadata_reader_busy'],['unavailable','detail_unavailable']]){
    let reads=0;
    const process=createAcquisitionRequestProcessor({
      readRequest:()=>request,
      loadDetail:async()=>{reads++;return {state}},
      discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,items:[candidate(1)]}),
      previewCandidate:async()=>preflight,submitCandidate:async()=>assert.fail('unchecked title')});
    const result=await process({requestId:4});
    assert.equal(reads,1);
    assert.equal(result.reason,reason);
    assert.equal(result.nextCandidateOffset,undefined);
  }
});
test('metadata readiness resumes the exact late finalist through fresh checks across restart',async()=>{
  const rows=Array.from({length:6},(_,n)=>({...candidate(n+1),title:'[Team'+n+'] Example Complete 01-02 [1080p]',seeders:30-n}));
  const ids=request.episodeIds;
  const inspected=[], submitted=[], receipts=[];
  let ready=false;
  const build=()=>createAcquisitionRequestProcessor({
    adaptive:true,requireReleasePolicy:true,maxPreflights:3,recordDecision:d=>receipts.push(d),
    readRequest:()=>request,loadDetail:async()=>detail,
    discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',items:rows}),
    previewCandidate:async({candidate:c})=>{
      inspected.push(c.guid);
      return c===rows.at(-1)?{...preflight,completeSeason:true,episodeIds:ids,files:ids.map((id,i)=>({
        name:'Example - 0'+(i+1)+'.mkv',size:500,episodeIds:[id]}))}:{state:'held',reason:'release_title_mismatch'};
    },
    submitCandidate:async input=>{
      submitted.push(input.candidate.guid);
      return ready?{state:'stopped_observed',attemptId:15}:{state:'held',reason:'shoko_metadata_missing'};
    }});
  const call=(p,last,pass)=>p({requestId:4,pass,candidateOffset:last?.nextCandidateOffset,candidateFingerprint:last?.nextCandidateFingerprint});
  const cold=build(), first=await call(cold,null,1), held=await call(cold,first,2);
  assert.equal(held.reason,'shoko_metadata_missing',JSON.stringify(held));
  assert.equal(held.nextCandidateOffset,0);
  inspected.length=0;ready=true;
  rows[0].seeders++; // unrelated rejected candidate remains first in the same tier
  const done=await call(build(),held,3);
  assert.equal(done.state,'stopped_observed',JSON.stringify(done));
  assert.deepEqual(inspected,['candidate-6']);
  assert.deepEqual(submitted,['candidate-6','candidate-6']);
  for (const change of [{seeders:24},{title:'Changed label'},{size:2048},{guid:'new'}]) {
    const original=rows[0];rows[0]={...original,...change};inspected.length=0;
    await call(build(),held,3);
    assert.equal(submitted.length,2);
    assert.ok(!inspected.includes('candidate-6'));
    rows[0]=original;
  }
  assert.match(decodePackComparison(receipts.find(d=>d.outcome==='stopped_observed').details.slice(5)),/rechecked after metadata/);
  rows[5].seeders=2;inspected.length=0;
  await call(build(),held,3);
  assert.equal(submitted.length,2);
  assert.ok(!inspected.includes('candidate-6'));
});

test('an Auto single keeps its actual attempt and comparable inspected alternative only',async()=>{
 for(const same of ['different','same hash','other coverage','single','changed']){
   const receipts=[];
   const run=createAcquisitionRequestProcessor({readRequest:()=>request,preferShokoPreview:true,
     discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,
       items:(same==='single'?[2]:[1,2]).map(n=>({...candidate(n),title:'[Team'+n+'] Example - 01 [1080p]',seeders:13-n}))}),
     previewCandidate:async({candidate:c})=>({...preflight,episodeIds:[same==='other coverage'&&c.guid.endsWith('1')?1002:1001],
       torrentHash:(same==='same hash'?'a':c.guid.at(-1)).repeat(40),shokoPreview:c.guid.endsWith('1')?'uncertain':'exact'}),
     recordDecision:d=>receipts.push(d),loadDetail:async()=>detail,
     submitCandidate:async()=>(same==='changed'?{state:'held',reason:'candidate_changed'}:{state:'stopped_observed',attemptId:61})});
   const outcome=await run({requestId:4});
   if(same==='changed')assert.equal(outcome.state,'held');else assertAttempt(outcome,61);
   const fields=receipts.find(d=>d.stage==='submit').details;
   const root=await mkdtemp(join(tmpdir(),'negev-compare-')), file=join(root,'decisions.sqlite');
   try{
     const cache=openCandidateCheckCache(file);
     try{for(const d of receipts)cache.recordDecision(d)}finally{cache.close()}
     const db=new DatabaseSync(file,{readOnly:true});
     try{
       const row=db.prepare("SELECT details_json FROM acquisition_candidate_decisions WHERE request_id=4 AND stage='submit' AND outcome='stopped_observed'").get();
       if(same==='changed'){
         assert.equal(row,undefined);
         const changed=db.prepare("SELECT details_json FROM acquisition_candidate_decisions WHERE stage='submit' AND outcome='candidate_changed'").get();
         assert.equal(JSON.parse(changed.details_json)[1],null);
         continue;
       }
       const retained=JSON.parse(row.details_json);
       assert.equal(retained[1],61);
       const message=decodePackComparison(retained.slice(5));
       assert.match(message,/11 reported seeders/);
       assert.equal(message.includes('12 reported seeders'),same==='different');
       if(same==='same hash')assert.match(message,/same torrent/);
       if(same==='other coverage')assert.match(message,/different episodes/);
       if(same==='single')assert.match(message,/only option compared/);
       assert.doesNotMatch(message,/Team|candidate-/);
     }finally{db.close()}
   }finally{await rm(root,{recursive:true,force:true})}
   assert.equal(fields[1],61);
   assert.equal(fields[9],11);
   assert.equal(fields[15],same==='different'?12:undefined);
 }
});

for(const pack of [false,true])test('otherwise equal unknowns prefer exact basename context across chooser and worker, pack='+pack,async()=>{
 const {chooseReleaseProposal,packGrade}=await import('../src/acquisition/release-selection.mjs');
 for(const [name,prediction,seeds,expected] of [
   ['Example S01E01.mkv','uncertain',10,2],['S01E01.mkv','exact',10,2],
   ['[Example] S01E01.mkv','uncertain',10,1],['S01E01 Example.mkv','uncertain',10,1],
   ['Example Extra S01E01.mkv','uncertain',10,1],['Example S01E01.mkv','exact',9,1],
   ['Example S01E01.mkv','exact',2,1],
 ]){
   const options=[1,2].map(n=>({candidate:{...candidate(n),title:'[Team'+n+'] Example '+(pack?'Complete':'- 01')+' [1080p]',seeders:n===1?10:seeds},
     preview:{...preflight,completeSeason:pack,identityTitle:'Example',torrentHash:String(n).repeat(40),
       shokoPreview:n===1?'uncertain':prediction,files:[{...preflight.files[0],name:n===1?'S01E01.mkv':name}]}}));
   assert.equal(packGrade(options[1].preview),2);
   const chosen='candidate-'+expected;
   assert.equal(chooseReleaseProposal(options).selection.candidate.guid,chosen,name);
   let picked;
   const process=createAcquisitionRequestProcessor({
     readRequest:()=>({...request,episodeIds:[1001]}),requireReleasePolicy:true,preferRegisteredCorrespondence:true,preferShokoPreview:true,
     discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,items:options.map(x=>x.candidate)}),
     previewCandidate:async({candidate:c})=>options.find(x=>x.candidate.guid===c.guid).preview,loadDetail:async()=>detail,
     submitCandidate:async({candidate:c})=>{picked=c.guid;return {state:'stopped_observed',attemptId:11}}});
   const result=await process({requestId:4});
   assert.equal(picked,chosen,JSON.stringify({name,result}));
 }
});

test('a bare trailing number still permits checking a previously proven owned single',async()=>{
 const calls=[];
 const entry={...candidate(1),title:'[Team] Example 01',seeders:10};
 const process=createAcquisitionRequestProcessor({readRequest:()=>({...request,monitorFuture:false}),requireReleasePolicy:true,
   discoveryScope:(_,ids)=>({owned:ids.filter(id=>id===1001)}),
   discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',items:[entry]}),
   previewCandidate:async({isOwnedSingle})=>{
     calls.push([isOwnedSingle?.(1001),isOwnedSingle?.(1002)]);
     return {state:'held',reason:'ambiguous_or_unrequested_video'};
   },loadDetail:async()=>detail,submitCandidate:async()=>assert.fail()});
 await process({requestId:4});
 assert.deepEqual(calls,[[true,false]]);
});

for(const pack of [false,true])test('verified mirrors leave an equal distinct offer inside the Auto preview budget, pack='+pack,async()=>{
 const {chooseReleaseProposal}=await import('../src/acquisition/release-selection.mjs');
 for(const mode of ['distinct','absent','misleading','first failed','lower supply','same']){
   const a='a'.repeat(40), b='b'.repeat(40);
   const options=Array.from({length:9},(_,i)=>({
     candidate:{...candidate(i+1),title:'[Team'+i+'] Example '+(pack?'Complete':'- 01')+' [1080p]',
       seeders:i===8&&mode==='lower supply'?9:10,...(mode==='absent'?{}:{infoHash:i===8&&mode!=='same'?b:a})},
     preview:{...preflight,completeSeason:pack,identityTitle:'Example',torrentHash:i===8?b:mode==='misleading'?'c'.repeat(40):a,
       shokoPreview:i===8?'exact':'uncertain',files:[{...preflight.files[0],name:i===8?'Example S01E01.mkv':'S01E01.mkv'}]}}));
   const seen=[];let chosen;
   const process=createAcquisitionRequestProcessor({
     readRequest:()=>({...request,episodeIds:[1001]}),requireReleasePolicy:true,preferRegisteredCorrespondence:true,preferShokoPreview:true,
     discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,items:options.map(x=>x.candidate)}),
     previewCandidate:async({candidate:c})=>{
       seen.push(c.guid);
       if(mode==='first failed'&&seen.length===1)return {state:'held',reason:'release_title_mismatch'};
       return options.find(x=>x.candidate.guid===c.guid).preview;
     },loadDetail:async()=>detail,submitCandidate:async({candidate:c})=>{chosen=c.guid;return {state:'stopped_observed',attemptId:11}}});
   assertAttempt(await process({requestId:4}),11);
   assert.ok(seen.length<=3);
   if(['distinct','first failed'].includes(mode)){
      assert.equal(chosen,chooseReleaseProposal(options).selection.candidate.guid,mode);
      if(mode==='first failed')assert.equal(seen[1],'candidate-2');
   }else assert.deepEqual(seen,['candidate-1','candidate-2','candidate-3'],mode);
 }
});

for(const change of ['alias','reciprocal','canonical'])test('fresh '+change+' title evidence reaches inspection after reopen',async t=>{
  const {createAniDbTitleSource}=await import('../src/catalogue/anidb-title-source.mjs');
  const {createIndirectInstallmentReader}=await import('../src/acquisition/read-related-evidence.mjs');
  const {previewRequestCandidate}=await import('../src/acquisition/request-candidate-preflight.mjs');
  const {gzipSync}=await import('node:zlib');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'negev-titles-'));
  const path=join(dir,'state.sqlite');
  let now=1,changed=false,unrelated=false,checks=0,drift=true;
  let cache=openCandidateCheckCache(path,{now:()=>now});
  t.after(async()=>{cache.close();await rm(dir,{force:true,recursive:true})});
  const show={...request,title:'Example',monitorFuture:false};
  const title=change==='reciprocal'?'Example':'Northern Skies';
  const item={...candidate(1),title:title+' - 01',seeders:10};
  async function turn(){
    const source=createAniDbTitleSource({now:()=>now,fetchImpl:async()=>new Response(gzipSync(
      (change==='canonical'?'42|1|x-jat|Northern Skies (2026)\n42|4|en|Example (2026)\n':'42|1|x-jat|Example\n')+'41|1|x-jat|Different Work\n40|1|x-jat|Northern Skies\n'+
      (unrelated?'30|1|x-jat|Elsewhere\n':'')+(change==='alias'&&changed?'42|4|en|Northern Skies\n':'')))});
    const releaseQueries=Object.assign(async({anidbId})=>{await source.refresh();return source.releaseQueries(anidbId)},
      {aliases:id=>source.aliases(id)});
    const archive=createIndirectInstallmentReader({readArchive:async({anidbId})=>({state:'related_titles',anidbId,
      items:anidbId===41?[{relation:'Sequel',anidbId:42,title:'Example'},
        {relation:'Prequel',anidbId:40,title:'Northern Skies'}]:
        changed&&change==='reciprocal'?[{relation:'Sequel',anidbId:41,title:'Different Work'}]:[]})});
    const readRelatedTitles=()=>archive({state:'related_titles',anidbId:42,
      items:[{relation:'Prequel',anidbId:41,title:'Different Work'}]});
    const args={readRequest:()=>show,loadDetail:async()=>({...detail,page:1,nextPage:null,
      ...(change==='canonical'?{title:(changed?'Northern Skies':'Example')+' (2026)'}:{}),
      episodes:detail.episodes.map(e=>({...e,title:'Chapter '+e.number}))}),releaseQueries,readRelatedTitles};
    let seen;
    const {createRequestCandidateDiscovery}=await import('../src/acquisition/request-candidate-discovery.mjs');
    const process=createAcquisitionRequestProcessor({...args,
      readPublicCoverage:async()=>({targetCount:2,verifiedTargets:0,availableEpisodeIds:[]}),
      discoverCandidates:change==='canonical'?createRequestCandidateDiscovery({...args,pause:async()=>{},
        searchReleases:async({query})=>({state:'candidates',items:query==='Example (2026)'?[item]:[]})}):
        async()=>({state:'candidates',anidbId:42,requestId:4,items:[item]}),
      previewCandidate:async input=>{
        const row={request:show,candidate:input.candidate,titleContext:input.titleContext};
        seen=cache.get(row);
        if(!seen){
          checks++;
          let consistent=true;
          if(drift){
            await Promise.resolve();
            releaseQueries.aliases=()=>['different snapshot'];
            drift=false;
          }
          seen=await previewRequestCandidate({...args,...input,onTitleInputs:(names,links,canonical)=>{
            consistent &&=input.matchesTitleContext(names,links,canonical);
          },offlineLookup:async()=>({status:204}),
            prepare:async()=>({state:'prepared_stopped',expected:{hash:'a'.repeat(40)},version:'v1',totalBytes:1000,
              files:[{name:'Northern Skies - 01.mkv',size:1000}],form:new FormData()})});
          if(consistent && input.matchesTitleContext())cache.put({...row,result:seen});
        }
        return seen;
      },submitCandidate:async()=>({state:'stopped_observed',attemptId:1})});
    const result=await process({requestId:4});
    assert.ok(seen,JSON.stringify(result));
    cache.close();now+=1000;cache=openCandidateCheckCache(path,{now:()=>now});
    return seen.reason??seen.state;
  }
  const before=change!=='reciprocal'?'release_title_mismatch':'preflight';
  assert.equal(await turn(),before);
  assert.equal(await turn(),before);
  assert.equal(checks,2);
  unrelated=true;
  assert.equal(await turn(),before);
  assert.equal(checks,2);
  changed=true;
  const after=change!=='reciprocal'?'preflight':'related_installment_mismatch';
  assert.equal(await turn(),after);
  assert.equal(await turn(),after);
  assert.equal(checks,3);
  cache.invalidateTitle(42);
  assert.equal(await turn(),after);
  assert.equal(checks,4);
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const stored=db.prepare('SELECT result_json FROM acquisition_candidate_checks').all();
    assert.equal(stored.length,1);
    assert.doesNotMatch(stored[0].result_json,/Different Work|Elsewhere/);
  }finally{db.close()}
});

for(const closed of [false,true])test('a finished watch can skip a confirmed owned single only while its claim is current, closed='+closed,async()=>{
 let active=true;
 const reads=[];
 const entry={...candidate(1),title:'[Team] Example - 01 [1080p]',seeders:10};
 const process=createAcquisitionRequestProcessor({
   readRequest:()=>({...request,monitorFuture:true,watchClosed:closed}),
   requireReleasePolicy:true,adaptive:true,
   readPublicCoverage:async()=>({availableEpisodeIds:[1001],verifiedTargets:1,targetCount:2}),
   discoveryScope:(_,ids)=>({owned:ids.filter(id=>active&&id===1001)}),
   discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',items:[entry]}),
   previewCandidate:async({isOwnedSingle})=>{
     const owned=isOwnedSingle?.(1001);
     active=false;
     reads.push([owned,isOwnedSingle?.(1001),isOwnedSingle?.(1002)]);
     return {state:'held',reason:'ambiguous_or_unrequested_video'};
   },loadDetail:async()=>detail,submitCandidate:async()=>assert.fail()});
 await process({requestId:4});
 assert.deepEqual(reads,closed?[[true,false,false]]:[[undefined,undefined,undefined]]);
});

test('focused watch memo checks current owner only for an exact earlier target',async()=>{
  let owner=42,seen;
  const process=createAcquisitionRequestProcessor({
    readRequest:()=>({...request,title:'Example',monitorFuture:true,watchClosed:false}),
    requireReleasePolicy:true,adaptive:true,
    readPublicCoverage:async()=>({availableEpisodeIds:[1001],verifiedTargets:1,targetCount:2}),
    discoveryScope:(_,ids,ms,stamp)=>({owned:ids.filter(id=>id===1001),...(stamp?{completedOwner:owner}:{})}),
    discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'airing',
      focusedWatchTarget:1002,items:[{...candidate(1),title:'Example S01E01 [2026] 1080p',seeders:10}]}),
    releaseQueries:async()=>[],readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
    previewCandidate:async({watchSingle:w})=>{
      seen=[w?.round,w?.target,w?.owner(1001),w?.owner(1002)];
      owner=undefined;
      seen.push(w?.owner(1001));
      return {state:'held',reason:'ambiguous_or_unrequested_video'};
    },loadDetail:async()=>detail,submitCandidate:async()=>assert.fail()});
  await process({requestId:4,candidateRound:9});
  assert.deepEqual(seen,[9,1002,42,undefined,undefined]);
});
