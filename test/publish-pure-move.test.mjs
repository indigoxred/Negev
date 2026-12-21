import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preparePureMove } from '../src/acquisition/pure-move-handoff.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { processPurePublish } from '../src/acquisition/process-pure-publish.mjs';
import { ED2K_CHUNK_SIZE, ed2kBuffer } from '../src/identity/ed2k.mjs';
import {evaluatePreview} from '../src/identity/evaluate-preview.mjs';

test('advisory registration allows checked private files without inventing registration',async()=>{
  for (const reason of ['lookup_inconclusive','registry_no_matching_digest','provider_unavailable',
    'registry_provider_unavailable','registry_match_ambiguous','invalid_response','audio_conflict']) {
    await withPrepared(async ({ledger,holdingRoot,importRoot,row})=>{
      const begin=ledger.beginPublish;
      ledger.beginPublish=input=>{assert.deepEqual(input.registrations,[]);return begin();};
      const result=await publishPureMove({attemptId:7,ledger,holdingRoot,importRoot,nowMs:100,
        checkMedia:async()=>reason==='audio_conflict'?reason:null,verifyMainIdentity:true,
        readExtraIdentity:async()=>({state:'held',reason})});
      const blocked=['registry_match_ambiguous','invalid_response','audio_conflict'].includes(reason);
      assert.equal(result.state,blocked?'held':'published_observed',reason);
      assert.equal(row.status,blocked?'prepared':'published_observed');
      assert.equal(row.manifest.files[0].registeredEd2k,undefined);
    });
  }
});

test('Strike Witches historical mappings all veto a plausible filename at publication',async()=>{
  const season=[91762,91915,91950,92049,92185,92241,92394,92524,92653,92727,92876,92988];
  const wrong=[232645,232646,232647,232648,233789,233790,233791,233792,234634,234635,234636,234637];
  for (const [animeId,episodeId,actual,id] of [[4530,66774,10198,160765],
      ...season.map((ep,i)=>[5970,ep,14203,wrong[i]])]) {
    await withPrepared(async ({ledger,holdingRoot,importRoot,row})=>{
      row.manifest.files[0].episodeIds=[episodeId];
      const result=await publishPureMove({attemptId:7,ledger,holdingRoot,importRoot,nowMs:100,
        checkMedia:async()=>null,verifyMainIdentity:true,
        readExtraIdentity:async({file,ed2k})=>evaluatePreview({status:200,release:{
          id:'anidb://'+ed2k+'+3',providerName:'AniDB',fileSize:3,releaseURI:'https://anidb.net/file/1',
          hashes:[{type:'ED2K',value:ed2k}],crossReferences:[{anidbAnimeID:actual,anidbEpisodeID:id,
            percentageStart:0,percentageEnd:100}]}},{animeId,episodeIds:file.episodeIds,ed2k,size:3})});
      assert.equal(result.reason,'file_wrong_identity');
      assert.equal(row.status,'prepared');
    });
  }
});

async function withPrepared(run, extraFiles = [], registeredEd2k) {
  // Match the canonical roots journalled by preparePureMove, including Windows
  // temporary-directory aliases whose spelling differs from realpath.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'negev-pure-publish-')));
  const hash = 'a'.repeat(40);
  const stagingRoot = path.join(root, '.negev-staging', hash);
  const holdingRoot = path.join(root, '.negev-handoff', 'holding');
  const importRoot = path.join(root, 'Import');
  await Promise.all([stagingRoot, holdingRoot, importRoot].map((dir) =>
    mkdir(dir, { recursive: true })));
  await mkdir(path.join(stagingRoot, 'Show'));
  await writeFile(path.join(stagingRoot, 'Show/01.mkv'), 'abc');
  for (const file of extraFiles) await writeFile(path.join(stagingRoot, file.name),
    file.size === ED2K_CHUNK_SIZE ? Buffer.alloc(file.size) : 'def');
  const prepared = await preparePureMove({ attemptId: 7, torrentHash: hash,
    stagingRoot, holdingRoot, importRoot,
    files: [{ name: 'Show/01.mkv', size: 3, episodeIds: [1001],
      ...(registeredEd2k ? { registeredEd2k } : {}) }, ...extraFiles],
    recordIntent: async () => ({ state: 'recorded' }) });
  assert.equal(prepared.state, 'prepared');
  const row = { status: 'prepared', manifest: { attemptId: 7, torrentHash: hash,
    stagingRoot, holdingPath: prepared.holdingPath, files: prepared.files } };
  const ledger = {
    getIntent() { return row; },
    beginPublish() {
      if (row.status !== 'prepared') return { state: 'publish_unknown', sendNow: false };
      row.status = 'publish_unknown';
      return { state: 'publish_unknown', sendNow: true };
    },
    markPublished() { row.status = 'published_observed';
      return { state: 'published_observed' }; },
  };
  try { await run({ prepared, ledger, holdingRoot, importRoot, row }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('registered one-file publication requires its pinned bytes after prepare and reload', async () => {
  for (const correctBytes of [false, true]) {
    const digest = ed2kBuffer(Buffer.from(correctBytes ? 'abc' : 'xyz'));
    await withPrepared(async ({ prepared, ledger, holdingRoot, importRoot, row }) => {
      assert.equal(prepared.files[0].registeredEd2k, digest);
      row.manifest = JSON.parse(JSON.stringify(row.manifest));
      const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100 });
      if (correctBytes) {
        assert.equal(result.state, 'published_observed');
      } else {
        assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity', detailReason: 'registered_digest_mismatch' });
        assert.equal(row.status, 'prepared');
        await assert.rejects(stat(path.join(importRoot, path.basename(prepared.holdingPath))), { code: 'ENOENT' });
      }
    }, [], digest);
  }
});

for (const scope of [undefined, 'bonus']) test(`a registered pack requires every digest (${scope ?? 'main'})`, async () => {
  for (const correctSecond of [false, true]) {
    await withPrepared(async ({ prepared, ledger, holdingRoot, importRoot, row }) => {
      row.manifest = JSON.parse(JSON.stringify(row.manifest));
      const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100 });
      const destination = path.join(importRoot, path.basename(prepared.holdingPath));
      if (!correctSecond) {
        assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity', fileIndex:1, detailReason: 'registered_digest_mismatch' });
        assert.equal(row.status, 'prepared');
        await assert.rejects(stat(destination), { code: 'ENOENT' });
        return;
      }
      assert.equal(result.state, 'published_observed');
      assert.equal(await readFile(path.join(destination, 'Show/01.mkv'), 'utf8'), 'abc');
      assert.equal(await readFile(path.join(destination, 'Show/02.mkv'), 'utf8'), 'def');
    }, [{ name: 'Show/02.mkv', size: 3, episodeIds: [1002],
      ...(scope ? { scope, anidbId: 42, kind: 'special' } : {}),
      registeredEd2k: ed2kBuffer(Buffer.from(correctSecond ? 'def' : 'xyz')) }], ed2kBuffer(Buffer.from('abc')));
  }
});

test('a mixed pack postpones the pinned video read while another registration is missing', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    let bytesRead = 0;
    let registered = false;
    const run = () => publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100,
      verifyMainIdentity: true, readPacer: { afterBytes: bytes => { bytesRead += bytes; } },
      readExtraIdentity: async () => registered ? { state: 'accepted', isCorrupted: false,
        coverage: [{ episodeId: 1002, start: 0, end: 100 }] } :
        { state: 'held', reason: 'registry_no_matching_digest' },
    });
    assert.equal((await run()).detailReason, 'registry_no_matching_digest');
    assert.equal(bytesRead, 3);
    registered = true;
    assert.equal((await run()).detailReason, 'registered_digest_mismatch');
    assert.equal(row.status, 'prepared');
    assert.equal(bytesRead, 9);
  }, [{ name: 'Show/02.mkv', size: 3, episodeIds: [1002] }], ed2kBuffer(Buffer.from('xyz'))));

test('an unavailable digest cache leaves the prepared import retryable', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    ledger.savePendingDigest = () => { throw new Error('cache unavailable'); };
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot,
      nowMs: 100, verifyMainIdentity: true, readExtraIdentity: async () =>
        assert.fail('registration must wait until the cache can record the digest'),
    });
    assert.deepEqual(result, { state: 'held', reason: 'attempt_unavailable' });
    assert.equal(row.status, 'prepared');
  }));

test('shutdown leaves verified-path media in private holding for the next turn', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    const controller = new AbortController();
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot,
      nowMs: 100, signal: controller.signal,
      readPacer: { afterBytes: async () => controller.abort() } });
    assert.deepEqual(result, { state: 'held', reason: 'service_stopping' });
    assert.equal(row.status, 'prepared');
  }, [], ed2kBuffer(Buffer.from('abc'))));

test('publishes a complete checked tree by one directory rename', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot }) => {
    const before = await stat(path.join(holdingRoot, 'negev-7-aaaaaaaaaaaaaaaa', 'Show/01.mkv'));
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot,
      importRoot, nowMs: 100 });
    assert.equal(result.state, 'published_observed');
    const dest = path.join(importRoot, 'negev-7-aaaaaaaaaaaaaaaa', 'Show/01.mkv');
    assert.equal((await readFile(dest)).toString(), 'abc');
    assert.equal((await stat(dest)).ino, before.ino);
    if (process.platform !== 'win32') {
      assert.equal((await stat(path.dirname(dest))).mode & 0o111, 0o111);
    }
  }));

test('crash after rename reconciles the exact destination without a second rename', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    let renamed = false;
    const first = await publishPureMove({ attemptId: 7, ledger, holdingRoot,
      importRoot, nowMs: 100,
      renamePrepared: async (source, destination) => {
        await rename(source, destination);
        renamed = true;
        throw Error('interrupted after rename');
      } });
    assert.equal(renamed, true);
    assert.deepEqual(first, { state: 'held', reason: 'publish_outcome_unknown' });
    assert.equal(row.status, 'publish_unknown');
    const second = await publishPureMove({ attemptId: 7, ledger, holdingRoot,
      importRoot, nowMs: 101 });
    assert.equal(second.state, 'published_observed');
    assert.equal(row.status, 'published_observed');
  }));

test('changed private bytes stop before watched import', async () =>
  withPrepared(async ({ ledger, holdingRoot, importRoot }) => {
    await writeFile(path.join(holdingRoot, 'negev-7-aaaaaaaaaaaaaaaa', 'Show/01.mkv'), 'xyz');
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot,
      importRoot, nowMs: 100 });
    assert.deepEqual(result, { state: 'held', reason: 'manifest_changed' });
  }));

test('a Shoko-consumed destination after a failed journal write is uncertain, not changed',
  async () => withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    ledger.markPublished = () => { throw Error('journal unavailable'); };
    assert.deepEqual(await publishPureMove({ attemptId: 7, ledger,
      holdingRoot, importRoot, nowMs: 100 }),
    { state: 'held', reason: 'publish_outcome_unknown' });
    await rename(path.join(importRoot, 'negev-7-aaaaaaaaaaaaaaaa'),
      path.join(importRoot, 'Shoko-consumed'));
    assert.deepEqual(await publishPureMove({ attemptId: 7, ledger,
      holdingRoot, importRoot, nowMs: 101 }),
    { state: 'held', reason: 'published_tree_absent' });
    assert.equal(row.status, 'publish_unknown');
  }));

test('consumed unknown move records the exact Shoko file without rereading video',
  async () => withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    ledger.markPublished = () => { throw Error('journal unavailable'); };
    const first = await publishPureMove({ attemptId: 7, ledger,
      holdingRoot, importRoot, nowMs: 100 });
    assert.deepEqual(first, { state: 'held', reason: 'publish_outcome_unknown' });
    const shokoRoot = path.join(path.dirname(importRoot), 'Shoko');
    await mkdir(shokoRoot);
    await rename(path.join(importRoot, 'negev-7-aaaaaaaaaaaaaaaa'),
      path.join(shokoRoot, 'Consumed'));
    let recorded;
    ledger.recordContentPresent = (input) => { recorded = input;
      return { state: 'content_present', publicationProven: false }; };
    const result = await processPurePublish({ attemptId: 7, pureMoves: ledger,
      nowMs: 101, stagingHostPath: path.dirname(row.manifest.stagingRoot),
      holdingRoot, importRoot, target: { anidbId: 42, episodeIds: [1001] },
      shokoMount: { appRoot: '/pure', localRoot: shokoRoot },
      readEpisode: async () => ({ state: 'ok', complete: true, files: [{
        fileId: 77, anidbId: 42, episodeIds: [1001], size: 3,
        coverage: [{ episodeId: 1001, start: 0, end: 100 }],
        releaseEvidence: 'registered',
        sourcePaths: ['/pure/Consumed/Show/01.mkv'],
      }] }) });
    assert.deepEqual(result, { state: 'held', reason: 'content_present_unattributed' });
    assert.deepEqual(recorded.files, [{ name: 'Show/01.mkv', fileId: 77,
      releaseEvidence: 'registered' }]);
    assert.equal(row.status, 'publish_unknown');
    assert.equal((await readFile(path.join(shokoRoot, 'Consumed/Show/01.mkv'))).toString(),
      'abc');
  }));

for (const variant of ['empty leaf', 'split pack', 'watched sidecar', 'changed remaining member']) {
  test(`lost publish receipt reconciles a ${variant} without republishing`, async () => {
    const extra = variant === 'empty leaf' ? [] : variant === 'watched sidecar'
      ? [{ name: 'Show/01.srt', size: 3 }]
      : [{ name: 'Show/02.mkv', size: 3, episodeIds: [1002] }];
    await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
      const markPublished = ledger.markPublished;
      ledger.markPublished = () => { throw Error('journal unavailable'); };
      assert.deepEqual(await publishPureMove({ attemptId: 7, ledger,
        holdingRoot, importRoot, nowMs: 100 }),
      { state: 'held', reason: 'publish_outcome_unknown' });
      const leaf = path.join(importRoot, 'negev-7-aaaaaaaaaaaaaaaa', 'Show');
      const library = path.join(path.dirname(importRoot), 'Library');
      await mkdir(library);
      await rename(path.join(leaf, '01.mkv'), path.join(library, '01.mkv'));
      if (variant === 'changed remaining member') {
        await writeFile(path.join(leaf, '02.mkv'), 'wrong bytes');
      }
      let content;
      let reads = 0;
      let receiptMs;
      ledger.markPublished = input => { receiptMs = input.nowMs; return markPublished(input); };
      ledger.recordContentPresent = (input) => {
        content = input.files;
        return { state: 'content_present', publicationProven: false };
      };
      const result = await processPurePublish({ attemptId: 7, pureMoves: ledger,
        nowMs: 101, now: () => 101 + reads * 300000, stagingHostPath: path.dirname(row.manifest.stagingRoot),
        holdingRoot, importRoot, target: { anidbId: 42,
          episodeIds: [1001, ...extra.flatMap(file => file.episodeIds ?? [])] },
        shokoMount: { appRoot: '/pure', localRoot: library },
        readEpisode: async ({ episodeId }) => {
          assert.equal(episodeId, 1001, 'only the consumed member needs provider evidence');
          reads++;
          return { state: 'ok', complete: true, files: [{
            fileId: 77, anidbId: 42, episodeIds: [1001], size: 3,
            coverage: [{ episodeId: 1001, start: 0, end: 100 }],
            releaseEvidence: 'registered', sourcePaths: ['/pure/01.mkv'],
          }] };
        },
        publish: input => publishPureMove({ ...input,
          renamePrepared: async () => { assert.fail('never republish a consumed handoff'); } }),
      });
      if (variant === 'empty leaf') {
        assert.deepEqual(result, { state: 'held', reason: 'content_present_unattributed' });
        assert.deepEqual(content, [{ name: 'Show/01.mkv', fileId: 77, releaseEvidence: 'registered' }]);
        assert.equal(row.status, 'publish_unknown');
      } else if (variant === 'split pack' || variant === 'watched sidecar') {
        assert.equal(receiptMs, 300101);
        assert.deepEqual(result, { state: 'published_observed' });
        assert.equal(row.status, 'published_observed');
      } else {
        assert.deepEqual(result, { state: 'held', reason: 'publish_outcome_unknown' });
        assert.equal(row.status, 'publish_unknown');
      }
      assert.equal(reads, variant === 'changed remaining member' ? 0 : 1);
    }, extra);
  });
}

test('a contradicting byte identity holds an unregistered extra before publication', async () => {
  await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100,
      readExtraIdentity: async ({ file, ed2k }) => {
        assert.deepEqual(file.episodeIds, [1001]);
        assert.equal(ed2k, ed2kBuffer(Buffer.from('abc')));
        return { state: 'rejected', reason: 'wrong_identity' };
      },
      verifyMainIdentity: true,
    });
    assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity', detailReason: 'wrong_identity' });
    assert.equal(row.status, 'prepared');
    await assert.rejects(stat(path.join(importRoot, path.basename(row.manifest.holdingPath))), { code: 'ENOENT' });
  });
});

test('missing byte verification and an inconclusive provider both keep an extra in holding', async () => {
  for (const readExtraIdentity of [undefined, async () => ({ state: 'held', reason: 'lookup_inconclusive' })]) {
    await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
      const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100,
        verifyMainIdentity: true, readExtraIdentity });
      assert.deepEqual(result, { state: 'held', reason: 'extra_identity_unavailable',
        detailReason: readExtraIdentity ? 'lookup_inconclusive' : 'identity_reader_unavailable' });
      assert.equal(row.status, 'prepared');
    });
  }
});

test('a regular episode stays private until delayed exact identity arrives, then publishes on retry', async () => {
  await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    let registered = false;
    const input = { attemptId: 7, ledger, holdingRoot, importRoot, verifyMainIdentity: true,
      readExtraIdentity: async ({ ed2k }) => {
        assert.equal(ed2k, ed2kBuffer(Buffer.from('abc')));
        return registered ? { state: 'accepted', isCorrupted: false,
          coverage: [{ episodeId: 1001, start: 0, end: 100 }] }
          : { state: 'held', reason: 'lookup_inconclusive' };
      } };
    const publishedPath = path.join(importRoot, path.basename(row.manifest.holdingPath));
    assert.deepEqual(await publishPureMove({ ...input, nowMs: 100 }),
      { state: 'held', reason: 'extra_identity_unavailable', detailReason: 'lookup_inconclusive' });
    await assert.rejects(stat(publishedPath), { code: 'ENOENT' });
    registered = true;
    assert.equal((await publishPureMove({ ...input, nowMs: 30 * 60_000 + 100 })).state,
      'published_observed');
    assert.equal((await stat(publishedPath)).isDirectory(), true);
  });
});

test('a regular two-file pack is held atomically when the second inspected digest belongs elsewhere', async () => {
  for (const correct of [false, true]) {
    await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
      const seen = [];
      const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100,
        verifyMainIdentity: true, readExtraIdentity: async ({ file, ed2k }) => {
          const [episodeId] = file.episodeIds;
          seen.push(ed2k);
          return episodeId === 1002 && !correct ? { state: 'rejected', reason: 'wrong_identity' } :
            { state: 'accepted', isCorrupted: false, coverage: [{ episodeId, start: 0, end: 100 }] };
        },
      });
      assert.deepEqual(new Set(seen), new Set(['abc', 'def'].map(value => ed2kBuffer(Buffer.from(value)))));
      if (correct) assert.equal(result.state, 'published_observed');
      else {
        assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity', detailReason: 'wrong_identity', fileIndex:1 });
        assert.equal(row.status, 'prepared');
        await assert.rejects(stat(path.join(importRoot, path.basename(row.manifest.holdingPath))), { code: 'ENOENT' });
      }
    }, [{ name: 'Show/02.mkv', size: 3, episodeIds: [1002] }]);
  }
});

test('a publish intent with a private tree must repeat byte verification before it can rename', async () => {
  await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    row.status = 'publish_unknown';
    const base = { attemptId: 7, nowMs: 150, pureMoves: ledger, holdingRoot, importRoot,
      stagingHostPath: path.dirname(row.manifest.stagingRoot), verifyMainIdentity: true };
    const unconfigured = await processPurePublish(base);
    assert.deepEqual(unconfigured, { state: 'held', reason: 'extra_identity_unavailable', detailReason: 'identity_reader_unavailable' });
    const wrong = await processPurePublish({ ...base,
      readExtraIdentity: async () => ({ state: 'rejected', reason: 'wrong_identity' }) });
    assert.deepEqual(wrong, { state: 'held', reason: 'file_wrong_identity', detailReason: 'wrong_identity' });
    await assert.rejects(stat(path.join(importRoot, path.basename(row.manifest.holdingPath))), { code: 'ENOENT' });
  });
});

test('a replay waits for boundary mode before touching any file in a mixed-size batch', async () => {
  await withPrepared(async ({ ledger, holdingRoot, importRoot, row }) => {
    row.status = 'publish_unknown';
    const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 150,
      verifyMainIdentity: true, getEd2kMode: async () => null,
      readExtraIdentity: () => assert.fail('Cannot verify a file before the boundary check'),
      readPacer: { afterBytes: () => assert.fail('Cannot hash a file before the boundary check') },
    });
    assert.deepEqual(result, { state: 'held', reason: 'ed2k_boundary_mode_unverified' });
  }, [{ name: 'Show/02.mkv', size: ED2K_CHUNK_SIZE, episodeIds: [1002] }]);
});

test('the registered byte check still guards a shortened physical file', async () => {
  const name = 'Show/' + 'The Long English Title '.repeat(10) + ' - 02 [ABCD1234].mkv';
  for (const correctBytes of [false, true]) {
    const digest = ed2kBuffer(Buffer.from(correctBytes ? 'def' : 'wrong'));
    await withPrepared(async ({ prepared, ledger, holdingRoot, importRoot, row }) => {
      const mapped = prepared.files.find(file => file.name === name);
      assert.match(mapped.publishedName, / - 02 \[ABCD1234\]/u);
      assert.ok(Buffer.byteLength(path.posix.basename(mapped.publishedName), 'utf8') <= 230);
      assert.equal(mapped.registeredEd2k, digest);
      row.manifest = JSON.parse(JSON.stringify(row.manifest));
      const result = await publishPureMove({ attemptId: 7, ledger, holdingRoot, importRoot, nowMs: 100 });
      if (correctBytes) {
        assert.equal(result.state, 'published_observed');
        assert.equal(await readFile(path.join(importRoot, path.basename(prepared.holdingPath), mapped.publishedName), 'utf8'), 'def');
      } else {
        assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity', fileIndex:1, detailReason: 'registered_digest_mismatch' });
        assert.equal(row.status, 'prepared');
        assert.equal(await readFile(path.join(prepared.holdingPath, mapped.publishedName), 'utf8'), 'def');
      }
    }, [{ name, size: 3, episodeIds: [1002], registeredEd2k: digest }]);
  }
});

test('authoritative full coverage supplies the recovery digest to publication',async()=>
  withPrepared(async ({ledger,holdingRoot,importRoot})=>{
    const begin=ledger.beginPublish;
    let captured;
    ledger.beginPublish=input=>{captured=input.registrations;return begin(input)};
    const result=await publishPureMove({attemptId:7,ledger,holdingRoot,importRoot,nowMs:100,
      verifyMainIdentity:true,readExtraIdentity:async()=>({state:'accepted',isCorrupted:false,
        coverage:[{episodeId:1001,start:0,end:100}]})});
    assert.equal(result.state,'published_observed');
    assert.deepEqual(captured,[{name:'Show/01.mkv',ed2k:ed2kBuffer(Buffer.from('abc'))}]);
  }));

test('a private season yields between files without publishing a partial tree',async()=>{
 await withPrepared(async({ledger,holdingRoot,importRoot,row})=>{
   const order=[];
   const result=await publishPureMove({attemptId:7,ledger,holdingRoot,importRoot,nowMs:100,
     verifyMainIdentity:true,checkMedia:async({file})=>{order.push(file.name);return null;},
     readExtraIdentity:async()=>({state:'held',reason:'registry_no_matching_digest'}),
     betweenFiles:async()=>{assert.equal(row.status,'prepared');order.push('single');}});
   assert.equal(result.state,'published_observed');
   assert.deepEqual(order,['Show/01.mkv','single','Show/02.mkv']);
 },[{name:'Show/02.mkv',size:3,episodeIds:[1002]}]);
});

test('a paced multi-file publication samples completion after the watched rename, also on lost receipt', async () => {
  for (const interrupted of [false, true]) {
    await withPrepared(async ({ledger, holdingRoot, importRoot}) => {
      let clock = 100;
      const receipts = [];
      const mark = ledger.markPublished;
      ledger.markPublished = input => { receipts.push(input.nowMs); return mark(input); };
      const input = {attemptId: 7, ledger, holdingRoot, importRoot, nowMs: clock, now: () => clock,
        verifyMainIdentity: true, checkMedia: async () => { clock += 450000; return null; },
        readExtraIdentity: async () => ({state: 'held', reason: 'registry_no_matching_digest'}),
        renamePrepared: async (from, to) => {
          await rename(from, to);
          clock += 800;
          if (interrupted) throw Error('Simulated receipt loss');
        }};
      if (interrupted) {
        assert.equal((await publishPureMove(input)).reason, 'publish_outcome_unknown');
        assert.deepEqual(receipts, []);
        clock += 60000;
      }
      assert.equal((await publishPureMove(input)).state, 'published_observed');
      assert.deepEqual(receipts, [interrupted ? 960900 : 900900]);
    }, [{name: 'Show/02.mkv', size: 3, episodeIds: [1002]}]);
  }
});
