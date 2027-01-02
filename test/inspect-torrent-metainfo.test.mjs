import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectTorrentMetainfo } from '../src/acquisition/inspect-torrent-metainfo.mjs';
import { prepareStoppedCandidate } from '../src/acquisition/prepare-stopped-candidate.mjs';

function encode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (typeof value === 'string') return encode(Buffer.from(value));
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(encode), Buffer.from('e')]);
  const entries = Object.entries(value).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([Buffer.from('d'), ...entries.flatMap(([key, item]) => [encode(key), encode(item)]), Buffer.from('e')]);
}

const v1Info = { length: 1000, name: 'Example.mkv', 'piece length': 16384, pieces: Buffer.alloc(20, 7) };
const torrent = (info, extras = {}) => encode({ announce: 'https://tracker.invalid/announce', ...extras, info });
const inspect = (bytes) => inspectTorrentMetainfo({ bytes: new Uint8Array(bytes) });

test('extracts a canonical v1 info hash and one safe file', () => {
  const result = inspect(torrent(v1Info));
  assert.deepEqual(result, {
    state: 'metainfo_checked', version: 'v1',
    hash: createHash('sha1').update(encode(v1Info)).digest('hex'),
    totalBytes: 1000, files: [{ name: 'Example.mkv', size: 1000 }],
  });
  assert.equal(inspect(torrent(v1Info, { comment: 'changed tracker metadata' })).hash, result.hash);
});

test('omits genuine pad entries from the qBittorrent-visible file list', () => {
  const info = { name: 'Show', 'piece length': 16384, pieces: Buffer.alloc(20, 7),
    files: [{ length: 1000, path: ['01.mkv'] },
      { attr: 'p', length: 100, path: ['.pad', '100'] }] };
  assert.deepEqual(inspect(torrent(info)).files, [{ name: '01.mkv', size: 1000 }]);
  assert.equal(inspect(torrent({ ...info, files: [
    info.files[0], { attr: 'p', length: 100, path: ['.pad', 'not-a-pad'] },
  ] })).state, 'held');
  assert.deepEqual(inspect(torrent({ ...info, files: [
    info.files[0], { attr: Buffer.from([0xf0]), length: 100,
      path: ['.pad', '100'] },
  ] })), { state: 'held', reason: 'invalid_metainfo' });
});

test('holds torrents that mark a selected media path with file attributes', () => {
  const single = { ...v1Info, attr: 'x' };
  const multi = { name: 'Show', 'piece length': 16384,
    pieces: Buffer.alloc(20, 7), files: [{ attr: 'x', length: 1000,
      path: ['01.mkv'] }] };
  const v2 = { 'file tree': { '01.mkv': { '': { attr: 'x',
    length: 1000, 'pieces root': Buffer.alloc(32, 2) } } },
    'meta version': 2, name: 'Show', 'piece length': 16384 };
  const topLevelV2Attribute = { ...v2, attr: 'x',
    'file tree': { '01.mkv': { '': { length: 1000,
      'pieces root': Buffer.alloc(32, 2) } } } };
  for (const bytes of [torrent(single), torrent(multi),
    torrent(v2, { 'piece layers': {} }),
    torrent(topLevelV2Attribute, { 'piece layers': {} })]) {
    assert.deepEqual(inspect(bytes), { state: 'held', reason: 'invalid_metainfo' });
  }
});

test('recognizes zero-byte documentation, hidden documentation, BitComet padding, and legacy paths with UTF-8 names', () => {
  const info = { name: 'Show', 'piece length': 16384, pieces: Buffer.alloc(40), files: [
    { length: 16384, path: ['Episode 1.mkv'] },
    { length: 0, path: ['empty.txt'] },
    { attr: 'h', length: 10, path: ['.hidden.txt'] },
    { attr: 'p', length: 7, path: ['_____padding_file_0_'] },
    { length: 7, path: [Buffer.from([0x82, 0xa0])], 'path.utf-8': ['release notes.txt'] },
  ] };
  assert.deepEqual(inspect(torrent(info)), {
    state: 'metainfo_checked', version: 'v1',
    hash: createHash('sha1').update(encode(info)).digest('hex'),
    totalBytes: 16401, files: [
      { name: 'Episode 1.mkv', size: 16384 }, { name: 'empty.txt', size: 0 },
      { name: '.hidden.txt', size: 10 }, { name: 'release notes.txt', size: 7 },
    ],
  });
});

test('safe metainfo variants still reject media with no bytes, links, unsafe aliases and path collisions', () => {
  const normal = { length: 16384, path: ['Episode 1.mkv'] };
  const legacy = Buffer.from([0x82, 0xa0]);
  const alternatives = [
    { length: 0, path: ['empty.mkv'] },
    { length: 0, path: ['empty.ass'] },
    { attr: 'h', length: 10, path: ['hidden.mkv'] },
    { attr: 'hl', length: 10, path: ['hidden.txt'], 'symlink path': ['Episode 1.mkv'] },
    { length: 10, path: ['hidden.txt'], 'symlink path': ['Episode 1.mkv'] },
    { attr: 'p', length: 10, path: ['_____padding_file_0_.mkv'] },
    { length: 10, path: [legacy], 'path.utf-8': ['..', 'escape.txt'] },
    { length: 10, path: [Buffer.from([0x82, 0x5c])], 'path.utf-8': ['notes.txt'] },
    { length: 10, path: ['../escape.txt'], 'path.utf-8': ['notes.txt'] },
    { length: 10, path: ['one.txt'], 'path.utf-8': ['another.txt'] },
    { length: 10, path: [legacy], 'path.utf-8': ['episode 1.mkv'] },
    { length: 10, path: ['Episode 1.mkv', 'notes.txt'] },
  ];
  for (const entry of alternatives) {
    const info = { name: 'Show', 'piece length': 16384,
      pieces: Buffer.alloc(entry.length ? 40 : 20), files: [normal, entry] };
    assert.equal(inspect(torrent(info)).state, 'held', JSON.stringify(entry));
  }
});

test('derives qBittorrent truncated SHA-256 ID for a v2 torrent', () => {
  const info = { 'file tree': { 'Example.mkv': { '': { length: 1000, 'pieces root': Buffer.alloc(32, 2) } } },
    'meta version': 2, name: 'Example', 'piece length': 16384 };
  const result = inspect(torrent(info, { 'piece layers': {} }));
  assert.deepEqual(result, {
    state: 'metainfo_checked', version: 'v2',
    hash: createHash('sha256').update(encode(info)).digest('hex').slice(0, 40),
    totalBytes: 1000, files: [{ name: 'Example.mkv', size: 1000 }],
  });
});

test('hybrid v1 and v2 descriptions must name the same files and sizes', () => {
  const info = { ...v1Info, name: 'Show', files: [{ length: 1000, path: ['01.mkv'] }],
    'file tree': { '01.mkv': { '': { length: 1000, 'pieces root': Buffer.alloc(32, 2) } } },
    'meta version': 2 };
  delete info.length;
  assert.equal(inspect(torrent(info, { 'piece layers': {} })).version, 'hybrid');
  assert.deepEqual(inspect(torrent({ ...info, 'file tree': { '02.mkv': info['file tree']['01.mkv'] } },
    { 'piece layers': {} })), { state: 'held', reason: 'conflicting_file_views' });
  const disguised = { ...info, files: [
    { attr: 'p', length: 100, path: ['01.mkv'] },
    { length: 1000, path: ['02.mkv'] },
  ], 'file tree': { '02.mkv': info['file tree']['01.mkv'] } };
  assert.equal(inspect(torrent(disguised, { 'piece layers': {} })).state, 'held');
});

test('rejects noncanonical encodings and malformed structure before hashing', () => {
  const highBitInteger = torrent(v1Info);
  highBitInteger[highBitInteger.indexOf(Buffer.from('i1000e')) + 1] = 0xb1;
  for (const bytes of [
    highBitInteger,
    Buffer.from('d4:infod4:name1:x4:name1:yee'),
    Buffer.from('d4:infod4:name1:xe4:infoi1ee'),
    Buffer.from('d4:infod6:lengthi01eee'),
    Buffer.from('d4:infod6:lengthi-0eee'),
    Buffer.from('d4:infod6:length999999999999999999999999:xee'),
    Buffer.from('d4:infoleejunk'),
  ]) assert.equal(inspect(bytes).state, 'held');
});

test('rejects traversal, unsafe names, mismatched pieces and excessive metainfo', () => {
  const badFiles = { ...v1Info, name: 'Show', files: [{ length: 1000, path: ['..', 'escape.mkv'] }] };
  delete badFiles.length;
  assert.deepEqual(inspect(torrent(badFiles)), { state: 'held', reason: 'unsafe_file_path' });
  assert.equal(inspect(torrent({ ...v1Info, pieces: Buffer.alloc(40) })).state, 'held');
  assert.equal(inspect(torrent({ ...v1Info, name: 'setup\\evil.mkv' })).state, 'held');
  assert.equal(inspect(new Uint8Array(2_000_001)).state, 'held');
});


test('accepts BEP47 padding indexed by ordinal without changing the raw info hash', () => {
  const info = { name: 'Pack', 'piece length': 16384,
    pieces: Buffer.alloc(40, 7), files: [
      { length: 1000, path: ['Show - 01.mkv'] },
      { attr: 'p', length: 15384, path: ['.pad', '0'] },
      { length: 1200, path: ['Show - 02.mkv'] },
      { attr: 'p', length: 15184, path: ['.pad', '1'] },
    ] };
  const result = inspect(torrent(info));
  assert.equal(result.state, 'metainfo_checked');
  assert.equal(result.hash, createHash('sha1').update(encode(info)).digest('hex'));
  assert.deepEqual(result.files, [{name:'Show - 01.mkv',size:1000},{name:'Show - 02.mkv',size:1200}]);
  assert.equal(result.totalBytes, 2200);
});

test('valid season torrents over two MB traverse retrieval, structural parsing and stopped form with a shared hard bound',async()=>{
 const {fetchProwlarrTorrentBytes}=await import('../src/acquisition/prowlarr-torrent-bytes.mjs');
 const {buildStoppedTorrentAddForm}=await import('../src/acquisition/qbittorrent-add-form.mjs');
 const count=106500,length=count*262144;
 const bytes=torrent({length,name:'Example.mkv','piece length':262144,pieces:Buffer.alloc(count*20,7)});
 assert.ok(bytes.length>2_000_000);
 const proxy='http://prowlarr.internal:9696/3/download?apikey=syntheticKey&link=abc123&file=Example';
 const retrieved=await fetchProwlarrTorrentBytes({baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',query:'Example',indexerIds:[3],candidate:{indexerId:3,guid:'one',title:'Example',size:length,proxyUrl:proxy},fetchImpl:async()=>new Response(bytes,{headers:{'content-type':'application/x-bittorrent','content-length':String(bytes.length)}})});
 assert.equal(retrieved.state,'torrent_bytes');const result=inspect(retrieved.bytes);assert.equal(result.state,'metainfo_checked');
 const form=buildStoppedTorrentAddForm({torrentBytes:retrieved.bytes,savePath:`/Downloads/negev/${result.hash}`,category:'negev'});
 assert.equal(form.get('torrents').size,bytes.length);
 const over=await fetchProwlarrTorrentBytes({baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',query:'Example',indexerIds:[3],candidate:{indexerId:3,guid:'one',title:'Example',size:length,proxyUrl:proxy},fetchImpl:async()=>new Response('de',{headers:{'content-type':'application/x-bittorrent','content-length':String(8*1024*1024+1)}})});
 assert.equal(over.reason,'torrent_too_large');assert.equal(inspect(new Uint8Array(8*1024*1024+1)).state,'held');
});

test('retain an explicit descriptor root for preflight without changing mapped paths',()=>{
 const info={name:'Example (Season 01)','piece length':16384,pieces:Buffer.alloc(20),files:[{length:12,path:['episode.mkv']}]};
 const checked=inspectTorrentMetainfo({bytes:torrent(info),includeRootName:true});
 assert.equal(checked.rootName,info.name);
 assert.deepEqual(checked.files,[{name:'episode.mkv',size:12}]);
});

for (const hybrid of [false, true])
test('an advertised v1-style hash is not compared to a truncated v2 key, hybrid=' + hybrid, async () => {
  const info = { name: 'Example', 'piece length': 16384, 'meta version': 2,
    'file tree': { '01.mkv': { '': { length: 1000, 'pieces root': Buffer.alloc(32, 2) } } },
    ...(hybrid ? { files: [{ length: 1000, path: ['01.mkv'] }], pieces: Buffer.alloc(20, 7) } : {}) };
  const infoHash = createHash('sha1').update(encode(info)).digest('hex');
  const result = await prepareStoppedCandidate({ baseUrl: 'http://prowlarr:9696/', apiKey: 'synthetic',
    query: 'Example', indexerIds: [3], candidate: { indexerId: 3, guid: 'example-1', title: 'Example 01',
      size: 1000, infoHash, proxyUrl: 'http://prowlarr:9696/3/download?apikey=synthetic&link=abc&file=Example' },
    fetchImpl: async () => new Response(torrent(info, { 'piece layers': {} }),
      { headers: { 'content-type': 'application/x-bittorrent' } }) });
  assert.equal(result.version, hybrid ? 'hybrid' : 'v2');
  assert.equal(result.expected.hash, createHash('sha256').update(encode(info)).digest('hex').slice(0, 40));
});
