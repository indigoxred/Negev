import zlib from 'node:zlib';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { buildUserApp } from '../src/web/user-app.mjs';

const origin = 'http://localhost:3000';
async function withApp(run) {
  const accounts = { authenticate: async () => null, getSessionUser: () => null,
    registerInvite: async () => null, createInvite: () => null, revokeSessions: () => false };
  const app = await buildUserApp({ accounts, sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false,
    submitRequest: async () => null, readRequest: () => null });
  try { await run(app); } finally { await app.close(); }
}
const source = (name) => readFile(new URL(`../src/web/public/${name}`, import.meta.url));

test('new pages bypass a proxy-forced four-hour stale stylesheet cache',()=>withApp(async app=>{
 const page=(await app.inject({url:'/'})).body;
 const revision=(await app.inject({url:'/api/client-revision'})).json().revision;
 const sheets=[...page.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(match=>match[1]);
 assert.equal(sheets.length,2);
 const stale=new Map([['/consumer.css',Buffer.from('.user-setting {display:flex;flex-wrap:nowrap}')],['/style.css',Buffer.from('/* cached old release */')]]);
 for(const url of sheets){
  assert.ok(url.startsWith('/assets/'+revision+'/'),url+' must change with the release');
  const bytes=stale.get(url)??(await app.inject({url})).rawPayload;
  assert.deepEqual(bytes,await source(url.split('/').at(-1)));
 }
}));

test('the entry and every transitive browser module resolve within one release',()=>withApp(async app=>{
 const page=(await app.inject({url:'/'})).body,revision=(await app.inject({url:'/api/client-revision'})).json().revision;
 const entry=/<script src="([^"]+)" type="module"><\/script>/.exec(page)?.[1];
 assert.equal(entry,'/assets/'+revision+'/app.js');
 const pending=[entry],seen=new Set();
 while(pending.length){
  const url=pending.pop();if(seen.has(url))continue;seen.add(url);
  assert.ok(url.startsWith('/assets/'+revision+'/'));
  const response=await app.inject({url});assert.equal(response.statusCode,200,url);
  assert.deepEqual(response.rawPayload,await source(url.split('/').at(-1)));
  for(const match of response.body.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"]+)['"]/g))pending.push(new URL(match[1],origin+url).pathname);
 }
 assert.ok(seen.size>=40,'actual complete browser module graph was checked');
}));

test('release asset routes reject unknown revisions and retain security and validation',()=>withApp(async app=>{
 const revision=(await app.inject({url:'/api/client-revision'})).json().revision;
 const url='/assets/'+revision+'/consumer.css',first=await app.inject({url});
 assert.equal(first.statusCode,200);assert.match(first.headers['content-security-policy'],/style-src 'self'/);
 assert.equal(first.headers['x-content-type-options'],'nosniff');
 assert.equal(first.headers['cache-control'],'public, max-age=31536000, immutable');
 assert.equal((await app.inject({url,headers:{'if-none-match':first.headers.etag}})).statusCode,304);
 assert.equal((await app.inject({url:'/assets/'+'0'.repeat(64)+'/consumer.css'})).statusCode,404);
 assert.equal((await app.inject({url:'/assets/'+revision+'/index.html'})).statusCode,404);
 assert.equal((await app.inject({url:'/consumer.css'})).headers['cache-control'],'no-cache');
}));

test('scripts are compressed with Brotli or gzip and decode to the original file', () =>
  withApp(async (app) => {
    const original = await source('app.js');
    const br = await app.inject({ method: 'GET', url: '/app.js',
      headers: { 'accept-encoding': 'gzip, deflate, br' } });
    assert.equal(br.statusCode, 200);
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(br.headers.vary, 'Accept-Encoding');
    assert.ok(br.rawPayload.length < original.length / 3, `${br.rawPayload.length} bytes`);
    assert.deepEqual(brotliDecompressSync(br.rawPayload), original);
    const gzip = await app.inject({ method: 'GET', url: '/app.js',
      headers: { 'accept-encoding': 'gzip' } });
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(gzip.rawPayload), original);
    const plain = await app.inject({ method: 'GET', url: '/app.js' });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(plain.rawPayload, original);
    const refused = await app.inject({ method: 'GET', url: '/app.js',
      headers: { 'accept-encoding': 'br;q=0, gzip' } });
    assert.equal(refused.headers['content-encoding'], 'gzip');
  }));

test('an unchanged file is revalidated with a 304 and no body', () =>
  withApp(async (app) => {
    const first = await app.inject({ method: 'GET', url: '/style.css',
      headers: { 'accept-encoding': 'br' } });
    assert.equal(first.headers['cache-control'], 'no-cache');
    assert.match(first.headers.etag, /^"[A-Za-z0-9_-]{32}-br"$/);
    const again = await app.inject({ method: 'GET', url: '/style.css',
      headers: { 'accept-encoding': 'br', 'if-none-match': first.headers.etag } });
    assert.equal(again.statusCode, 304);
    assert.equal(again.rawPayload.length, 0);
    const stale = await app.inject({ method: 'GET', url: '/style.css',
      headers: { 'accept-encoding': 'br', 'if-none-match': '"something-else"' } });
    assert.equal(stale.statusCode, 200);
  }));

test('the page keeps its security headers and fonts are cached for a week', () =>
  withApp(async (app) => {
    const page = await app.inject({ method: 'GET', url: '/', headers: { 'accept-encoding': 'br' } });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['cache-control'], 'no-cache');
    assert.match(brotliDecompressSync(page.rawPayload).toString('utf8'),
      /<meta name="negev-client-revision" content="[0-9a-f]{64}">/);
    const font = await app.inject({ method: 'GET', url: '/fonts/wix-madefor-text-400.ttf',
      headers: { 'accept-encoding': 'br' } });
    assert.equal(font.headers['cache-control'], 'public, max-age=604800');
    assert.equal(font.headers['content-encoding'], 'br');
    const original = await source('fonts/wix-madefor-text-400.ttf');
    assert.deepEqual(brotliDecompressSync(font.rawPayload), original);
    assert.ok(font.rawPayload.length < original.length * 0.7, `${font.rawPayload.length} of ${original.length}`);
  }));

// Exercise the real routes, including PNG dimensions and cache revalidation.
test('browser and deployment icons use small square renditions of the original art',()=>withApp(async app=>{
 for (const [name,size] of [['favicon-32.png',32],['apple-touch-icon.png',180],['icon-192.png',192],['icon-512.png',512]]) {
   const response=await app.inject({method:'GET',url:'/'+name,headers:{'accept-encoding':'br,gzip'}});
   assert.equal(response.statusCode,200);assert.equal(response.headers['content-type'],'image/png');
   assert.equal(response.headers['content-encoding'],undefined);
   assert.equal(response.rawPayload.readUInt32BE(16),size);assert.equal(response.rawPayload.readUInt32BE(20),size);
   assert.deepEqual(response.rawPayload,await source(name));
   const cached=await app.inject({method:'GET',url:'/'+name,headers:{'if-none-match':response.headers.etag}});
   assert.equal(cached.statusCode,304);assert.equal(cached.rawPayload.length,0);
 }
 const page=(await app.inject({method:'GET',url:'/'})).body;
 assert.match(page,/rel="icon"[^>]*href="\/favicon-32.png"/);
 assert.match(page,/rel="apple-touch-icon"[^>]*href="\/apple-touch-icon.png"/);
 assert.match(page,/class="brand-mark" src="\/favicon-32.png"/);
}));

test('legacy and release aliases share one compressed representation per encoding',()=>withApp(async app=>{
 const revision=(await app.inject({url:'/api/client-revision'})).json().revision;
 const original=zlib.brotliCompressSync;let calls=0;zlib.brotliCompressSync=(...args)=>{calls++;return original(...args)};syncBuiltinESMExports();
 try{const plain=await app.inject({url:'/app.js',headers:{'accept-encoding':'br'}}),hashed=await app.inject({url:'/assets/'+revision+'/app.js',headers:{'accept-encoding':'br'}});
 assert.equal(calls,1);assert.deepEqual(plain.rawPayload,hashed.rawPayload);assert.equal(plain.headers.etag,hashed.headers.etag);assert.equal(plain.headers['cache-control'],'no-cache');assert.equal(hashed.headers['cache-control'],'public, max-age=31536000, immutable');
 }finally{zlib.brotliCompressSync=original;syncBuiltinESMExports();}
}));
test('original README artwork loads once on demand rather than during service startup',async()=>{
 const original=fsPromises.readFile;let reads=0;fsPromises.readFile=(...args)=>{if(String(args[0]).endsWith('/negev.png'))reads++;return original(...args)};syncBuiltinESMExports();
 try{await withApp(async app=>{assert.equal(reads,0);const responses=await Promise.all([app.inject({url:'/negev.png'}),app.inject({url:'/negev.png'})]);assert.equal(reads,1);assert.equal(responses[0].statusCode,200);assert.deepEqual(responses[0].rawPayload,responses[1].rawPayload);assert.deepEqual(responses[0].rawPayload,await original(new URL('../src/web/public/negev.png',import.meta.url)));});}
 finally{fsPromises.readFile=original;syncBuiltinESMExports();}
});
