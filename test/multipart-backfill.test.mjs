import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { openFileBackfillCursor } from '../src/availability/file-backfill-cursor.mjs';
import { createFileBackfillWorker } from '../src/availability/file-backfill-worker.mjs';
import { observeFileCandidateTarget } from '../src/availability/observe-file-candidate-target.mjs';

for (const scenario of ['complete', 'gap', 'overlap', 'missing_part', 'foreign_inode', 'source_changed', 'source_changed_first', 'stale_sibling', 'midread_sibling', 'same_timestamp_sibling', 'final_read_incoming', 'legacy_proof']) {
  test(`historical file backfill requires a complete exact multipart witness: ${scenario}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-multipart-backfill-'));
    const dbPath = path.join(root, 'state.sqlite');
    const index = openPlexCardIndex(dbPath), inventory = openShokoInventoryLedger(dbPath);
    let cursor = openFileBackfillCursor(dbPath), clock = 300;
    const proofs = openFileProofLedger(dbPath, { positiveLifetimeMs: 10000, now: () => clock });
    const sql = new DatabaseSync(dbPath);
    t.after(async () => { sql.close(); proofs.close(); cursor.close(); inventory.close(); index.close(); await rm(root, { recursive: true, force: true }); });
    const target = { anidbId: 42, episodeId: 1001, kind: 'series' }, updated = '2026-11-02T00:00:00Z';
    const candidates = [], parts = [], shokoFiles = [];
    for (let i = 0; i < 2; i++) {
      const name = `part${i + 1}.mkv`, fileId = 51 + i, size = 5 + i;
      await writeFile(path.join(root, name), Buffer.alloc(size, 97));
      const physical = await stat(path.join(root, name), { bigint: true });
      const storageKey = `${physical.dev}:${physical.ino}:${size}`;
      const coverage = [{ episodeId: 1001, start: i === 0 ? 0 : scenario === 'gap' ? 51 : scenario === 'overlap' ? 49 : 50,
        end: i === 0 ? 50 : 100 }];
      const candidate = { state: 'candidate', fileId, size, updated, anidbFileId: 800 + i, releaseEvidence: 'registered',
        pairs: [{ anidbId: 42, episodeId: 1001 }], coverage,
        identities: [{ anidbId: 42, episodeId: 1001, shokoEpisodeId: 555, shokoSeriesId: 99, tmdbMovieIds: [] }],
        sourcePaths: [`/pure/${name}`] };
      candidates.push(candidate);
      inventory.recordFileObservation({ item: { fileId, updated, state: 'linked', pairs: candidate.pairs,
        hint: { size, sourcePaths: candidate.sourcePaths } }, observedMs: 100 });
      parts.push({ libraryId: 102, partId: 600 + i, ratingKey: 500, mediaId: 700, partIndex: i, partCount: 2,
        size, plexPath: `/plex/${name}`, candidateKey: storageKey, cardType: 'episode',
        itemGuid: 'tv.plex.agents.custom.shoko://episode/e555', showGuid: 'tv.plex.agents.custom.shoko://show/99' });
      shokoFiles.push({ fileId, anidbFileId: 800 + i, releaseEvidence: 'registered', anidbId: 42,
        episodeIds: [1001], coverage:structuredClone(coverage), size, sourcePaths: candidate.sourcePaths });
    }
    if(['stale_sibling','same_timestamp_sibling'].includes(scenario)) {
      candidates[1].coverage[0].start=60;
      if(scenario==='stale_sibling') {
        candidates[1].updated='2026-11-23T00:00:00Z';
        inventory.recordFileObservation({item:{fileId:52,updated:candidates[1].updated,state:'linked',pairs:candidates[1].pairs,
          hint:{size:6,sourcePaths:candidates[1].sourcePaths}},observedMs:250});
      }
    }
    index.recordCard({ libraryId: 102, ratingKey: 500, kind: 'episode', parts, observedMs: 200 });
    if (scenario === 'foreign_inode') await writeFile(path.join(root, 'foreign.mkv'), Buffer.alloc(6, 97));
    let episodeReads = 0, changed = false;
    const readIds = [], observations = [];
    const make = () => createFileBackfillWorker({ cursor, inventory, proofs, now: () => clock,
      readCandidate: async ({ fileId }) => { readIds.push(fileId); return candidates.find(candidate => candidate.fileId === fileId); }, resolveKind: async () => 'series',
      observeCandidate: async input => { const result=await observeFileCandidateTarget({ ...input, publicLibraryIds: [102], cardIndex: index,
        shokoMount: { appRoot: '/pure', localRoot: root }, plexMount: { appRoot: '/plex', localRoot: root }, now: () => clock,
        readFileCandidate:async({fileId})=>{
          if(scenario==='final_read_incoming' && fileId===52 && !changed){
            changed=true;inventory.invalidateFileEvent({fileId:51,observedMs:350});
          }
          return candidates.find(item=>item.fileId===fileId);
        },
        readShoko: async () => { episodeReads++;
          if(scenario==='midread_sibling'&&!changed){changed=true;candidates[1].coverage[0].start=60;candidates[1].updated='2026-11-23T00:00:00Z';
            inventory.recordFileObservation({item:{fileId:52,updated:candidates[1].updated,state:'linked',pairs:candidates[1].pairs,
              hint:{size:6,sourcePaths:candidates[1].sourcePaths}},observedMs:300});}
          return { state: 'ok', complete: true,
          shokoEpisodeId: 555, shokoSeriesId: 99, files: shokoFiles }; },
        readPlex: async () => {
          if (scenario.startsWith('source_changed') && !changed) {
            changed = true;
            const stale = candidates[scenario === 'source_changed_first' ? 0 : 1];
            inventory.recordFileObservation({ item: { fileId: stale.fileId, updated: '2026-11-23T00:00:00Z', state: 'linked',
              pairs: stale.pairs, hint: { size: stale.size, sourcePaths: stale.sourcePaths } }, observedMs: 250 });
          }
          return { state: 'ok', complete: true, parts: scenario === 'missing_part' ? parts.slice(0, 1)
            : scenario === 'foreign_inode' ? [parts[0], { ...parts[1], plexPath: '/plex/foreign.mkv' }] : parts };
        } }); observations.push(result);return result;} });
    const arrivingId = scenario === 'source_changed_first' ? 52 : 51;
    cursor.prioritizeFile({ fileId: arrivingId, observedMs: 200 });
    const first = await make().runOnce();
    if(scenario==='final_read_incoming')assert.notEqual(observations[0]?.state,'available','the live file observer must fence the incoming member too');
    assert.equal(first.available ?? 0, ['complete','legacy_proof'].includes(scenario) ? 1 : 0, JSON.stringify(first));
    if(scenario==='legacy_proof') {
      assert.equal(proofs.getCurrent(target).state,'available');
      const rows=sql.prepare('SELECT rowid,components_json FROM file_availability_proofs WHERE components_json IS NOT NULL').all();
      for(const row of rows){const parts=JSON.parse(row.components_json);for(const part of parts)delete part.metadataVersion;
        sql.prepare('UPDATE file_availability_proofs SET components_json=? WHERE rowid=?').run(JSON.stringify(parts),row.rowid);}
      assert.equal(proofs.getCurrent(target).state,'unknown','old multipart components cannot prove the new provenance contract');
      assert.deepEqual(proofs.listCurrentTitles().items,[]);return;
    }
    if (scenario === 'complete') {
      assert.equal(episodeReads, 1);
      for (const fileId of [51, 52]) assert.equal(proofs.getCurrent({ ...target, fileId }).state, 'available');
      assert.equal(sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals').get().n, 0);
      cursor.close(); cursor = openFileBackfillCursor(dbPath);
      cursor.prioritizeFile({ fileId: 52, observedMs: 300 }); clock = 400;
      for (let turn = 0; turn < 3 && sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals').get().n; turn++) {
        assert.equal((await make().runOnce()).available, 1);
      }
      assert.ok(readIds.includes(52), 'a non-first member must also assemble and save the complete witness');
      assert.equal(sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals').get().n, 0);
    } else {
      if (scenario.startsWith('source_changed')) assert.equal(changed, true);
      assert.equal(proofs.getCurrent(target).state, 'unknown');
      assert.equal(sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals WHERE file_id=?').get(arrivingId).n, 1);
    }
  });
}
