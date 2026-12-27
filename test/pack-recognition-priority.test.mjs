import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { chooseReleaseProposal, correspondenceLevel } from '../src/acquisition/release-selection.mjs';

const episodeIds = Array.from({ length: 74 }, (_, i) => 1001 + i);
const request = { id: 4, anidbId: 42, kind: 'series', status: 'held', episodeIds };
const detail = {
  state: 'details', complete: true, total: 74, anidbId: 42, title: 'Example',
  kind: 'series', format: 'TV Series', episodeCount: 74, restricted: false,
  airDate: '2004-01-01', endDate: '2005-01-01',
  episodes: episodeIds.map((id, i) => ({ id, number: i + 1, type: 'Episode' })),
};

function pack(group, matches, seeders, quality = 'BD 1080p') {
  const files = episodeIds.map((id, i) => ({
    name: 'Example - ' + String(i + 1).padStart(2, '0') + '.mkv', size: 1000, episodeIds: [id],
  }));
  const evidence = files.map((file, i) => ({
    ...file, state: i < matches ? 'likely' : 'filename_prediction',
  }));
  return {
    candidate: { guid: group, indexerId: 1, title: '[' + group + '] Example Complete 01-74 [' + quality + ']',
      seeders, evidence: 'unverified', size: 74000 },
    preview: { state: 'preflight', requestId: 4, anidbId: 42, completeSeason: true,
      torrentHash: group.repeat(40), episodeIds, files, shokoPreview: 'exact', correspondence: { files: evidence } },
  };
}

async function automaticChoice(packs) {
  let chosen;
  const run = createAcquisitionRequestProcessor({
    readRequest: () => request, loadDetail: async () => detail,
    requireReleasePolicy: true, preferShokoPreview: true, preferRegisteredCorrespondence: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4, anidbId: 42,
      releaseState: 'completed', seasonPolicy: { older: true }, items: packs.map(p => p.candidate) }),
    previewCandidate: async ({ candidate }) => packs.find(p => p.candidate === candidate).preview,
    submitCandidate: async ({ candidate }) => {
      chosen = candidate;
      return { state: 'stopped_observed', attemptId: 1 };
    },
  });
  const first = await run({ requestId: 4 });
  if (!chosen) {
    assert.equal(first.reason, 'season_pack_scan_complete');
    await run({ requestId: 4, pass: 2, candidateOffset: first.nextCandidateOffset,
      candidateFingerprint: first.nextCandidateFingerprint });
  }
  return chosen;
}

test('Auto favours broader existing episode evidence between comparable full packs', async () => {
  const a = pack('a', 1, 55), b = pack('b', 8, 12);
  assert.equal((await automaticChoice([a, b])).guid, 'b');
  assert.equal(correspondenceLevel(b.preview), 'unknown');
});

test('the interactive selection uses the same evidence without counting duplicate or mismatched rows', () => {
  const a = pack('a', 1, 55), b = pack('b', 8, 12);
  const evidence = a.preview.correspondence.files;
  evidence.push(...Array(10).fill(evidence[0]));
  for (const item of evidence.slice(1, 20)) { item.size++; item.state = 'likely'; }
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'b');
  assert.equal(correspondenceLevel(b.preview), 'unknown');
});

test('multiple pieces of one episode cannot outvote distinct matches', () => {
  const a = pack('a', 2, 55), b = pack('b', 2, 12);
  for (let i = 0; i < 3; i++) {
    const part = { name: 'part-' + i + '.mkv', size: 100, episodeIds: [1001] };
    a.preview.files.push(part);
    a.preview.correspondence.files.push({ ...part, state: 'likely' });
  }
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'a');
  a.preview.files.push({ name: 'unmatched.mkv', size: 100, episodeIds: [1001] });
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'b');
});

test('partial evidence cannot override quality, viable supply or break a tie by order of discovery', async () => {
  const a = pack('a', 1, 55);
  for (const b of [pack('b', 8, 12, 'BD 720p'), pack('b', 8, 12, 'WEB 1080p'),
    pack('b', 8, 4), pack('b', 8, 2), pack('b', 1, 12)]) {
    assert.equal((await automaticChoice([b, a])).guid, 'a');
    assert.equal(chooseReleaseProposal([b, a]).selection.candidate.guid, 'a');
  }
});
