import assert from 'node:assert/strict';
import { lstat, mkdtemp, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ed2kBuffer, ed2kFile } from '../src/identity/ed2k.mjs';
import { mutateWithDistinctCtime } from './helpers/ctime-fixture.mjs';

const CHUNK_SIZE = 9_728_000;

test('single-block ED2K matches the published MD4 abc vector', () => {
  assert.equal(ed2kBuffer(Buffer.from('abc')), 'A448017AAF21D8525FC10AE87AA6729D');
});

test('exactly one ED2K chunk uses its MD4 digest', () => {
  assert.equal(
    ed2kBuffer(Buffer.alloc(CHUNK_SIZE)),
    'D7DEF262A127CD79096A108E7A9FC138',
  );
});

test('native RHash eMule mode includes an empty final chunk at an exact boundary', () => {
  assert.equal(ed2kBuffer(Buffer.alloc(CHUNK_SIZE), { mode: 'emule' }),
    'FC21D9AF828F92A8DF64BEAC3357425D');
  assert.equal(ed2kBuffer(Buffer.alloc(CHUNK_SIZE * 2), { mode: 'emule' }),
    '114B21C63A74B6CA922291A11177DD5C');
  assert.equal(ed2kBuffer(Buffer.alloc(CHUNK_SIZE + 1), { mode: 'emule' }),
    '06329E9DBA1373512C06386FE29E3C65');
});

test('streamed eMule mode returns the native RHash boundary digest', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-emule-'));
  const file = path.join(dir, 'boundary.bin');
  try {
    await writeFile(file, Buffer.alloc(CHUNK_SIZE));
    assert.deepEqual(await ed2kFile(file, { mode: 'emule' }), {
      ed2k: 'FC21D9AF828F92A8DF64BEAC3357425D', size: CHUNK_SIZE,
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid hash mode is rejected before opening a file', async () => {
  assert.throws(() => ed2kBuffer(Buffer.from('abc'), { mode: 'unknown' }), TypeError);
  await assert.rejects(() => ed2kFile('missing-file', { mode: 'unknown' }), TypeError);
});

test('a partial second chunk hashes the concatenated chunk digests', () => {
  assert.equal(
    ed2kBuffer(Buffer.alloc(CHUNK_SIZE + 1)),
    '06329E9DBA1373512C06386FE29E3C65',
  );
});

test('two exact chunks use the modern ED2K boundary without an empty trailing chunk', () => {
  // Independently calculated with OpenSSL's MD4: MD4(MD4(chunk) || MD4(chunk)).
  // The historical eMule variant appends MD4(empty) and gives 114B21C6...
  assert.equal(
    ed2kBuffer(Buffer.alloc(CHUNK_SIZE * 2)),
    '194EE9E4FA79B2EE9F8829284C466051',
  );
});

test('file hashing streams the same bytes as buffer hashing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-'));
  const file = path.join(dir, 'vector.bin');
  try {
    const handle = await open(file, 'w');
    try {
      await handle.writeFile(Buffer.alloc(CHUNK_SIZE + 1));
    } finally {
      await handle.close();
    }
    assert.deepEqual(await ed2kFile(file), {
      ed2k: '06329E9DBA1373512C06386FE29E3C65',
      size: CHUNK_SIZE + 1,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file hashing reports bytes to the shared pacer', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-paced-'));
  const file = path.join(dir, 'tiny.bin');
  const counts = [];
  try {
    const handle = await open(file, 'w');
    try { await handle.writeFile(Buffer.from('abc')); }
    finally { await handle.close(); }
    assert.deepEqual(await ed2kFile(file, { pacer: { afterBytes: async (count) => counts.push(count) } }),
      { ed2k: 'A448017AAF21D8525FC10AE87AA6729D', size: 3 });
    assert.deepEqual(counts, [3]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('file hashing yields during a full AniDB chunk without changing the hash', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-yield-'));
  const file = path.join(dir, 'chunk.bin');
  let yields = 0;
  try {
    await writeFile(file, Buffer.alloc(CHUNK_SIZE));
    const result = await ed2kFile(file, { yieldCpu: async () => { yields++; } });
    assert.equal(result.ed2k, 'D7DEF262A127CD79096A108E7A9FC138');
    assert.ok(yields >= 8, `expected bounded CPU segments, saw ${yields}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('staged file hashing rejects a path replaced after validation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-swap-'));
  const file = path.join(dir, 'episode.mkv');
  try {
    await writeFile(file, 'abc');
    const expectedStat = await lstat(file, { bigint: true });
    try { await rename(file, path.join(dir, 'original.mkv')); }
    catch (error) {
      if (error.code === 'EPERM' && process.platform === 'win32') {
        t.skip('Windows sandbox denies local rename; Linux CI exercises the swap');
        return;
      }
      throw error;
    }
    await writeFile(file, 'xyz');
    await assert.rejects(() => ed2kFile(file, { expectedStat }), /File changed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('file hashing rejects an in-place edit even when mtime is restored', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-edit-'));
  const file = path.join(dir, 'episode.mkv');
  const fixed = new Date('2020-01-01T00:00:00.000Z');
  try {
    await writeFile(file, 'abc');
    await utimes(file, fixed, fixed);
    const before = await stat(file, { bigint: true });
    await assert.rejects(() => ed2kFile(file, {
      expectedStat: before,
      pacer: { afterBytes: async () => {
        const after = await mutateWithDistinctCtime({ before,
          mutate: async () => {
            await writeFile(file, 'xyz');
            await utimes(file, fixed, fixed);
          }, readStat: () => stat(file, { bigint: true }) });
        assert.equal(after.dev, before.dev);
        assert.equal(after.ino, before.ino);
        assert.equal(after.size, before.size);
        assert.equal(after.mtimeNs, before.mtimeNs);
        assert.notEqual(after.ctimeNs, before.ctimeNs);
        assert.equal(await readFile(file, 'utf8'), 'xyz');
      } },
    }), /File changed during hashing/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('ED2K resumption reuses chunks only for the same file revision', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-ed2k-resume-'));
  try {
    const file = path.join(dir, 'video.mkv');
    const bytes = Buffer.alloc(CHUNK_SIZE + 257, 1);
    await writeFile(file, bytes);
    const first = await ed2kFile(file, { maxChunks: 1 });
    assert.equal(first.checkpoint.digests.length, 1);
    const checkpoint = JSON.parse(JSON.stringify(first.checkpoint));
    const resumed = await ed2kFile(file, { checkpoint, maxChunks: 1 });
    assert.equal(resumed.ed2k, ed2kBuffer(bytes));
    const different = path.join(dir, 'different.mkv');
    await writeFile(different, Buffer.alloc(bytes.length, 2));
    const fresh = await ed2kFile(different, { checkpoint, maxChunks: 1 });
    assert.equal(fresh.checkpoint.digests.length, 1);
    assert.notEqual(fresh.checkpoint.revision, checkpoint.revision);
    assert.notEqual(fresh.checkpoint.digests[0], checkpoint.digests[0]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
