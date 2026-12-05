import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';

const episodes = [1, 2];
const regular = ['Example S01E01.mkv', 'Example S01E02.mkv'];
const s21 = 'Example S00E21.mkv';
const s22 = 'Example S00E22.mkv';
const s23 = 'Example S00E23.mkv';
const film = { anidbId: 8090, episodeId: 3001, title: 'The Sacred Star of Milos', kind: 'movie' };
const ova = { anidbId: 8001, episodeId: 3002, title: 'Side Story OVA', kind: 'ova' };
const filmFile = film.title + '.mkv';
const ovaFile = ova.title + '.mkv';
const pack = (guid, names, seeders = 20) =>
  ({ ...release(guid, '[G] Example Complete Batch 1080p', episodes, seeders), names });
const airing = n => release('episode-' + n, '[G] Example - 0' + n + ' 1080p', [n]);
const list = count => Array.from({ length: count }, (_, i) => i + 1);

const scenarios = [
  { name: 'ordinary complete season', files: regular, keep: regular },
  { name: 'one previously available episode', files: regular, keep: regular.slice(1), owned: [1] },
  { name: 'large pack crosses metadata pages', large: 104 },
  { name: 'season pack carries matched subtitles', files: [...regular, 'Example S01E01.en.ass'],
    keep: regular },
  { name: 'regular-only scope excludes story specials and credits', files: [...regular, s21, 'Example - NCOP1.mkv'],
    specials: [21], keep: regular },
  { name: 'single exact S21 in a mixed season pack', files: [...regular, s21, s22], specials: [21, 22],
    requested: [], requestedSpecials: [21], keep: [s21] },
  { name: 'exact regular episode and S21 in a mixed pack', files: [...regular, s21, s22], specials: [21, 22],
    requested: [1], requestedSpecials: [21], keep: [regular[0], s21] },
  { name: 'comprehensive pack with two selected specials', files: [...regular, s21, s22],
    groupSpecials: [21, 22], keep: [...regular, s21, s22] },
  { name: 'comprehensive pack excludes safe surplus', files: [...regular, s21, s22, s23, 'Example - NCOP1.mkv'],
    groupSpecials: [21, 22], specials: [21, 22, 23], keep: [...regular, s21, s22] },
  { name: 'partial pack releases the uncovered extra to separate fallback', files: [...regular, s21],
    groupSpecials: [21, 22], keep: [...regular, s21], fallback: [2022] },
  { name: 'season-only pack releases both extras separately', files: regular,
    groupSpecials: [21, 22], keep: regular, fallback: [2021, 2022] },
  { name: 'separate Auto fallback handles S21 while the pack covers S22', files: [...regular, s22],
    groupSpecials: [21, 22], keep: [...regular, s22], fallback: [2021], extrasAuto: true },
  { name: 'linked film keeps its own identity within the pack', files: [...regular, filmFile],
    related: film, keep: [...regular, filmFile] },
  { name: 'linked OVA keeps its own identity within the pack', files: [...regular, ovaFile],
    related: ova, keep: [...regular, ovaFile] },
  { name: 'higher seeded season-only listing competes with comprehensive pack', files: [...regular, s21],
    groupSpecials: [21, 22], keep: [...regular, s21], fallback: [2022],
    alternative: pack('comprehensive', [...regular, s21, s22], 10),
    autoKeep: [...regular, s21, s22] },
  { name: 'pre-send downloader failure resumes after restart', files: [...regular, s21],
    groupSpecials: [21], keep: [...regular, s21], restartBeforeSend: true },
  { name: 'unsafe surplus blocks an otherwise comprehensive pack', files: [...regular, s21, 'setup.exe'],
    groupSpecials: [21], blocked: true },
  { name: 'downloader ignoring exclusions cannot start the pack', files: [...regular, s21, s22],
    groupSpecials: [21], specials: [21, 22], keep: [...regular, s21], ignorePriorities: true },
  { name: 'airing subset preserves selected file and requires continuation consent', airing: true },
  { name: 'airing subset waits for a late listing before authorized Auto continuation', airing: true, explicitAuto: true },
];

async function select(f, mode, chosen) {
  if (mode === 'auto') return;
  let current = f.selection.snapshot(f.requestId);
  if (current.phase !== 'selecting') {
    const begun = f.selection.begin(f.requestId, 'manual', current.revision);
    assert.equal(begun.state, 'updated');
    current = begun.control;
  }
  const results = await f.selection.search(f.requestId);
  const item = results.items.find(x => x.title === chosen.title);
  assert.ok(item, JSON.stringify(results.items));
  return f.selection.choose(f.requestId, item.token, current.revision);
}

async function runCandidate(f) {
  let result = await f.run();
  for (let pass = 2; pass <= 6 && ['season_pack_scan_complete', 'season_pack_search_pending',
    'season_pack_uncertain_complete'].includes(result.reason); pass++) {
    result = await f.run({ pass, candidateOffset: result.nextCandidateOffset,
      candidateFingerprint: result.nextCandidateFingerprint });
  }
  return result;
}

for (const mode of ['auto', 'manual']) for (const scenario of scenarios) {
  test(`${mode} matrix · ${scenario.name}`, async t => {
    const requested = scenario.large ? list(scenario.large) : scenario.requested ?? episodes;
    const names = scenario.large ? requested.map(n => 'Example - ' + String(n).padStart(2, '0') + '.mkv') : scenario.files;
    const primary = scenario.airing ? airing(1) : pack('primary', names);
    const alternative = scenario.airing ? airing(2) : scenario.alternative;
    const items = [primary, ...(alternative ? [alternative] : [])];
    let ready = !scenario.restartBeforeSend;
    let nextEpisodeVisible = !scenario.airing;
    const residualMode = scenario.extrasAuto ? 'auto' : mode;
    const f = await fixture(t, {
      completed: !scenario.airing, registered: true, episodes: scenario.large ?? 2, requested,
      pureMode: Boolean(scenario.large),
      owned: scenario.owned ?? [], specials: scenario.specials ?? scenario.groupSpecials ?? [],
      requestedSpecials: scenario.requestedSpecials ?? [], groupSpecials: scenario.groupSpecials,
      groupRelatedExtra: scenario.related, groupParentMode: mode, groupResidualMode: residualMode,
      ignorePriorities: scenario.ignorePriorities, items,
      readVersion: () => ready ? new Response('v5.3.0') : new Response(null, { status: 503 }),
      visibleCandidate: candidate => nextEpisodeVisible || candidate.guid === primary.guid,
    });

    const choice = await select(f, mode, primary);
    if (scenario.blocked) {
      if (mode === 'manual') assert.equal(choice.state, 'held', JSON.stringify(choice));
      assert.equal((await runCandidate(f)).state, 'held');
      assert.deepEqual(f.added, []);
      assert.deepEqual(f.started, []);
      return;
    }
    if (mode === 'manual') assert.equal(choice.state, 'updated', JSON.stringify(choice));
    if (scenario.restartBeforeSend) {
      assert.equal((await runCandidate(f)).reason, 'provider_unavailable');
      assert.deepEqual(f.added, []);
      f.reopen();
      ready = true;
    }
    const observed = await runCandidate(f);
    assert.equal(observed.state, scenario.ignorePriorities ? 'held' : 'stopped_observed',
      JSON.stringify({ observed, previews: f.previews }));
    if (scenario.ignorePriorities) {
      assert.deepEqual(f.started, []);
      return;
    }
    const winner = mode === 'auto' && scenario.autoKeep ? alternative : primary;
    const keep = mode === 'auto' && scenario.autoKeep ? scenario.autoKeep :
      scenario.airing ? primary.names : scenario.keep ?? names;
    assert.deepEqual(f.added, [winner.guid]);
    const selected = f.acquisitions.getFilePlan(observed.attemptId);
    const bonus = f.acquisitions.getBonusPlan(observed.attemptId);
    assert.deepEqual([...selected, ...bonus].map(file => file.name).sort(), [...keep].sort());
    f.reopen();
    assert.equal((await f.runStart(observed.attemptId)).state, 'start_unknown');
    await f.runStart(observed.attemptId);
    assert.deepEqual(f.started, [winner.guid]);
    assert.deepEqual(f.startPriorities[0].filter(file => file.priority > 0 && file.name.endsWith('.mkv'))
      .map(file => file.name).sort(), [...keep].sort());

    if (f.group) {
      const expectedFallback = mode === 'auto' && scenario.autoKeep ? [] : scenario.fallback ?? [];
      const receipt = f.requests.getRequestGroup(1, f.group.id);
      for (const extra of receipt.extras) {
        const retry = f.acquisitions.reserve({ requestId: extra.requestId, episodeIds: [extra.episodeId],
          candidate: { indexerId: 3, guid: 'separate-' + extra.episodeId }, nowMs: NOW });
        if (expectedFallback.includes(extra.episodeId)) {
          const control = f.requests.getReleaseControl(extra.requestId, NOW);
          assert.equal(control.mode, residualMode);
          assert.equal(retry.reason ?? retry.state, residualMode === 'manual' ? 'selected_extra_waiting' : 'reserved');
        } else assert.equal(retry.reason, 'selected_extra_waiting');
      }
    }
    if (scenario.airing) {
      f.available.add(1001);
      if (scenario.explicitAuto) {
        const notListed = await f.run({ pass: 2 });
        assert.equal(notListed.reason, mode === 'manual' ? 'release_selection_pending' : 'no_safe_release');
        assert.deepEqual(f.added, [primary.guid]);
        f.reopen();
      }
      nextEpisodeVisible = true;
      f.setClock(NOW + 60_000);
      if (mode === 'manual' && scenario.explicitAuto) {
        const current = f.selection.snapshot(f.requestId);
        const optedIn = f.selection.begin(f.requestId, 'auto', current.revision);
        assert.equal(optedIn.state, 'updated');
        assert.equal((await f.selection.auto(f.requestId, optedIn.control.revision)).state, 'updated');
      }
      const next = await f.run({ pass: 2 });
      if (mode === 'manual' && !scenario.explicitAuto) {
        assert.equal(next.reason, 'release_selection_pending');
        assert.equal(f.acquisitions.reserve({ requestId: f.requestId, candidate: alternative,
          episodeIds: [1002], nowMs: NOW + 60_000 }).reason, 'release_selection_pending');
        assert.deepEqual(f.added, [primary.guid]);
      } else {
        assert.equal(next.state, 'stopped_observed', JSON.stringify(next));
        assert.deepEqual(f.acquisitions.getAttempt(next.attemptId).episodeIds, [1002]);
        assert.deepEqual(f.added, [primary.guid, alternative.guid]);
      }
    }
  });
}
