import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('the real browser module graph initializes once and handles the signed-out startup', () => {
  const result = JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL('./helpers/client-entry-probe.mjs', import.meta.url))], { encoding: 'utf8' }));
  assert.equal(result.signedOut, true);
  assert.equal(new Set(result.listeners.filter(x => x.includes('form:submit'))).size,
    result.listeners.filter(x => x.includes('form:submit')).length, 'no duplicate form wiring');
  const index = target => result.listeners.indexOf(target);
  assert.ok(index('login-form:submit') >= 0);
  assert.ok(index('login-form:submit') < index('register-form:submit'));
  assert.ok(index('register-form:submit') < index('signout:click'));
  assert.ok(index('invite:click') < index('reset-form:submit'));
  assert.ok(index('reset-form:submit') < index('refresh-invites:click'));
  assert.ok(index('refresh-invites:click') < index('refresh-users:click'));
});

for (const role of ['member', 'admin']) test(`the real module graph starts a signed-in ${role} session`, () => {
  const result = JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL('./helpers/client-entry-probe.mjs', import.meta.url)), role], { encoding: 'utf8' }));
  assert.equal(result.signedOut, false);
  assert.equal(result.adminHidden, role !== 'admin');
  assert.ok(result.requests.includes('/api/session'));
  assert.equal(result.requests.some(url => url.startsWith('/api/requests')||url.startsWith('/api/request-preparations')||url.startsWith('/api/admin/review')),false,'Discover startup avoids unrelated page APIs');
  for (const id of ['login-form', 'register-form', 'reset-form', 'search-form'])
    assert.equal(result.listeners.filter(value => value === `${id}:submit`).length, 1);
});

for(const kind of ['invite','reset'])for(const revision of ['changed','stable'])test('signed-out '+kind+' form survives a '+revision+' client revision',()=>{
 const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('./helpers/client-entry-probe.mjs',import.meta.url)),'update-'+kind,revision],{encoding:'utf8'}));
 assert.equal(result.reloads,0);assert.equal(result.bannerHidden,revision==='stable');assert.equal(result.hash,'');
 assert.equal(kind==='invite'?result.registerCode:result.resetCode,'a'.repeat(64));assert.equal(result.username,'In progress');
});

for(const page of ['requests','admin'])test('initial '+page+' route owns its required page reads',()=>{
 const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('./helpers/client-entry-probe.mjs',import.meta.url)),'admin','#/'+page],{encoding:'utf8'}));
 if(page==='requests')assert.ok(result.requests.some(url=>url.startsWith('/api/requests')));
 else assert.equal(result.requests.filter(url=>url==='/api/admin/review').length,1);
});

for (const mode of ['fresh', 'history', 'title-link']) {
  test('real Discover route lifecycle preserves the right position on '+mode+' navigation', () => {
    const result = JSON.parse(execFileSync(process.execPath, [
      fileURLToPath(new URL('./helpers/client-entry-probe.mjs', import.meta.url)),
      'member', '#/discover', mode,
    ], { encoding: 'utf8' }));
    assert.deepEqual(result.discoverPosition, mode === 'fresh'
      ? { firstReturn: 0, nextBack: 0 } : { firstReturn: 2600 });
  });
}

test('the tracked menu remains open when its Show more target was removed during the click', () => {
  const result = JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('./helpers/client-entry-probe.mjs', import.meta.url)),
    'member', '#/airing', 'tracked-menu',
  ], { encoding: 'utf8' }));
  assert.deepEqual(result.trackedMenu, { inside: true, outside: false });
});
