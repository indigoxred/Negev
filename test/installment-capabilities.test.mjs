import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {element,descendants} from './helpers/controller-dom.mjs';
import {createInstallmentRequestControls} from '../src/web/public/detail-installment-request.mjs';
import {createRequestKeyStore} from '../src/web/public/request-key.mjs';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {createHeldRequestSubmitter} from '../src/requests/submit-held-request.mjs';
import {madokaFilms} from './fixtures/madoka-film-collection.mjs';

test('open film controls gain release search and keep a stale manual action recoverable',async()=>{
 const panel=element(),heading=element('h2'),state={user:{id:7},releaseSearch:false};panel.append(heading);
 let previews=0;const view={element,panel,relatedHeading:heading,state,data:{kind:'movie',title:'Film',anidbId:42},item:{anidbId:42,title:'Film'},pager:{episodes:[{id:88,type:'Episode',availability:'unknown'}],nextPage:null},
  related:{selectedInstallmentId:42,selectedAvailability:'unknown'},family:{items:()=>[]},detailActionRow:(...items)=>{const row=element();row.append(...items);return row},
  isCurrentDetail:()=>true,openPreviewReleaseRequests:async()=>previews++,requestKeys:{pending:()=> 'key'}};
 const controls=createInstallmentRequestControls(view);
 state.releaseSearch=true;controls.refreshCapabilities();
 const button=label=>descendants(panel).find(n=>n.tag==='button'&&n.textContent===label);
 await button('Request film').click();const dialog=panel.querySelector('dialog');assert.equal(dialog.open,true);
 state.releaseSearch=false;await button('Manual Pick').click();assert.equal(dialog.open,true);assert.equal(previews,0);
 assert.match(panel.textContent,/release search.*unavailable/i);
});

function filmFixture({releaseSearch=false,entries=[88],api,configure=()=>{}}={}){
 const panel=element(),heading=element('h2'),state={user:{id:7},releaseSearch};panel.append(heading);const opened=[];
 const view={element,panel,relatedHeading:heading,state,data:{kind:'movie',title:'Film',anidbId:42},item:{anidbId:42,title:'Film'},pager:{episodes:entries.map((id,i)=>({id,number:i+1,type:'Episode',availability:'unknown'})),nextPage:null},
  related:{selectedInstallmentId:42,selectedAvailability:'unknown'},family:{items:()=>[]},detailActionRow:(...items)=>{const row=element();row.append(...items);return row},
  isCurrentDetail:()=>true,openPreviewReleaseRequests:async()=>{},requestKeys:{pending:()=> 'key',saved(){}},api:api??(async()=>({state:'held',requestId:1,created:true})),message(){},currentAcquisitionNotice:()=>'',refreshTrackingAfterRequest(){},loadRequests(){},openSavedReleaseRequests:(jobs,mode)=>opened.push({jobs,mode})};
 configure(view);
 const controls=createInstallmentRequestControls(view),button=label=>descendants(panel).find(n=>n.tag==='button'&&n.textContent===label);
 return {panel,state,view,controls,button,opened};
}
const settled=()=>new Promise(resolve=>setImmediate(resolve));

test('a late film acknowledgement leaves the replacement retry key intact', async () => {
  const pending = Promise.withResolvers();
  const values = new Map();
  let sequence = 0;
  const keys = createRequestKeyStore({ createKey: () => 'film-'+ ++sequence,
    storage: { getItem: name => values.get(name), setItem: (name,value) => values.set(name,value),
      removeItem: name => values.delete(name) } });
  const scope = { userId: 7, anidbId: 42 };
  const x = filmFixture({ api: () => pending.promise,
    configure(view) { view.requestKeys = keys; } });
  await x.button('Request film').click();
  const acknowledgement = x.button('Confirm request').click();
  keys.rejected(scope, { reason: 'request_cancelled' }, 'film-1');
  assert.equal(keys.pending(scope), 'film-2');
  pending.resolve({ state: 'held', requestId: 1 });
  await acknowledgement;
  assert.equal(keys.pending(scope), 'film-2');
});

for (const scenario of [
  { name: 'replayed live review', created: false, pending: true, open: true },
  { name: 'replayed finished review', created: false, pending: false, open: false },
  { name: 'explicit finished flag', created: true, pending: false, open: false },
  { name: 'empty target replay', created: false, pending: true, targets: [], open: false },
  { name: 'legacy fresh response', created: true, open: true },
  { name: 'legacy existing response', created: false, open: false },
]) test(`film Auto review follows the server recovery flag: ${scenario.name}`, async () => {
  const x = filmFixture({ releaseSearch: true, api: async () => ({ state: 'held', requestId: 42, created: scenario.created,
    ...(scenario.pending === undefined ? {} : { autoReviewPending: scenario.pending }),
    ...(scenario.targets ? { targetIds: scenario.targets } : {}) }) });
  await x.button('Request film').click(); await x.button('Auto-Pick').click(); await settled();
  assert.equal(x.opened.length, scenario.open ? 1 : 0);
  if (scenario.open) assert.equal(x.opened[0].jobs[0].requestId, 42);
});
test('film entry selection stays reachable without release search and saves the chosen episode',async()=>{
 let sent;const x=filmFixture({entries:[88,99],api:async(url,options)=>{sent=JSON.parse(options.body);return{state:'held',requestId:1,created:true}}});
 await x.button('Request film').click();assert.equal(x.panel.querySelector('dialog').open,true);
 x.view.filmChoiceSelect.value='99';await x.view.filmChoiceSelect.emit('change');await x.button('Save automatic request').click();await settled();
 assert.deepEqual(sent.episodeIds,[99]);assert.equal(sent.scope,'episodes');
});

for (const withdrawn of madokaFilms) {
  test(`the film selector saves only the withdrawn ${withdrawn.title}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-numbered-films-'));
    const ledger = openRequestLedger(path.join(root, 'requests.sqlite'));
    t.after(async () => { ledger.close(); await rm(root, { recursive: true, force: true }); });
    const episodes = madokaFilms.map(film => ({ ...film,
      availability: film === withdrawn ? 'unknown' : 'available' }));
    const detail = { state: 'details', page: 1, nextPage: null, complete: true, total: episodes.length,
      kind: 'movie', anidbId: 8778, restricted: false, title: 'Puella Magi Madoka Magica the Movie',
      airDate: madokaFilms[0].airDate, endDate: madokaFilms.at(-1).airDate, episodes };
    const submit = createHeldRequestSubmitter({ ledger,
      confirmKnownTitle: () => true, loadDetail: async () => detail,
      now: () => Date.parse('2026-12-11'), today: () => '2026-12-11',
      authorizeRequester: () => ({ active: true, adultAllowed: false }),
      recentlyAvailable: ({ episodeId }) => episodeId !== withdrawn.id,
    });
    const sent = [];
    const x = filmFixture({
      async api(url, options) {
        assert.equal(url, '/api/requests');
        const body = JSON.parse(options.body);
        const saved = await submit({ ...body, requesterId: 7 });
        sent.push({ body, saved });
        return saved;
      },
      configure(view) {
        view.data = detail;
        view.item = { anidbId: detail.anidbId, title: detail.title };
        view.pager.episodes = episodes;
      },
    });
    await x.button('Request film').click();
    assert.equal(x.panel.querySelector('dialog').open, true);
    assert.match(x.panel.textContent, /Choose a film/);
    for (const film of episodes.filter(film => film.id !== withdrawn.id)) {
      x.view.filmChoiceSelect.value = String(film.id);
      await x.view.filmChoiceSelect.emit('change');
      assert.equal(x.button('Save automatic request').disabled, true);
    }
    x.view.filmChoiceSelect.value = String(withdrawn.id);
    await x.view.filmChoiceSelect.emit('change');
    assert.equal(x.view.filmChoiceSelect.children.find(option => option.value === String(withdrawn.id)).textContent,
      withdrawn.title);
    await x.button('Save automatic request').click();
    await settled();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.scope, 'episodes');
    assert.equal(sent[0].saved.state, 'held', JSON.stringify(sent[0].saved));
    assert.deepEqual(ledger.getRequest(sent[0].saved.requestId).episodeIds, [withdrawn.id]);
  });
}

test('film chooser keeps warnings visible and does not submit a playable part',async()=>{
 let saves=0;
 const x=filmFixture({entries:[88,99],api:async()=>{saves++;},configure(view){
   Object.assign(view.pager.episodes[0],{ title:'Original cut',availability:'available' });
   view.pager.episodes[1].title='Director’s cut';
 }});
 await x.button('Other versions and parts').click();
 const popup=x.panel.querySelector('dialog');
 await x.button('Save automatic request').click();
 assert.match(popup.textContent,/Choose one main film entry/);
 x.view.filmChoiceSelect.value='88';
 await x.view.filmChoiceSelect.emit('change');
 await x.button('Save automatic request').click();
 assert.match(popup.textContent,/already playable in Plex/);
 assert.equal(saves,0);
});

test('a whole split film keeps its whole-installment request after the first part plays', async () => {
  let sent;
  const x = filmFixture({
    entries: [88, 99],
    api: async (url, options) => {
      sent = JSON.parse(options.body);
      return { state: 'held', requestId: 1, created: true };
    },
    configure(view) {
      Object.assign(view.pager.episodes[0], { title: 'Part 1 of 2', availability: 'available' });
      view.pager.episodes[1].title = 'Part 2 of 2';
    },
  });
  await x.button('Request film').click();
  await x.button('Confirm request').click();
  assert.deepEqual(sent, { anidbId: 42, scope: 'installment', requestKey: 'key' });
});

test('a closed or trailer-only film never opens an unusable request dialog',async()=>{
 const closed=filmFixture({configure(view){ view.data.requestsOpen=false; }});
 assert.equal(closed.button('Requests not open').disabled,true);
 const trailer=filmFixture({configure(view){ view.pager.episodes[0].type='Trailer'; }});
 assert.equal(trailer.button('Film entry unavailable').disabled,true);
});
test('film explicit automatic confirmation can follow a previous Manual choice',async()=>{
 let saves=0;const x=filmFixture({releaseSearch:true,api:async()=>{saves++;return{state:'held',requestId:1,created:true}}});
 await x.button('Request film').click();await x.button('Manual Pick').click();await settled();
 x.state.releaseSearch=false;x.controls.refreshCapabilities();const button=x.button('Request film');await button.click();await button.click();await settled();assert.equal(saves,1);
});
for(const review of [false,true])test('film review intent survives capability changes (review='+review+')',async()=>{
 const gate=Promise.withResolvers();let sent;const x=filmFixture({releaseSearch:review,api:async(url,options)=>{sent=JSON.parse(options.body);return gate.promise}});
 await x.button('Request film').click();if(review)await x.button('Auto-Pick').click();else void x.button('Confirm request').click();await settled();
 x.state.releaseSearch=!review;x.controls.refreshCapabilities();gate.resolve({state:'held',requestId:1,created:true});await settled();
 assert.equal(sent.releaseMode,review?'auto_review':undefined);assert.equal(x.opened.length,0);
 if(review){x.state.releaseSearch=true;x.controls.refreshCapabilities();const button=x.button('Review saved request');assert.ok(button&&!button.hidden);await button.click();assert.equal(x.opened.length,1);}
});

test('a playable whole film points to alternate versions without prompting a duplicate request', () => {
  const x = filmFixture({entries:[10,11,12],configure(view) {
    const [a,b,c] = view.pager.episodes;
    Object.assign(a,{title:'Complete Movie',availability:'available',directLink:true});
    b.title='Part 1 of 2';
    c.title='Part 2 of 2';
  }});
  assert.ok(x.button('Other versions and parts'));
  assert.equal(x.button('Request film'),undefined);
});

test('promoted playback requires all parts, complete catalogue and a single film', async () => {
  const { playableFilmEdition } = await import('../src/web/public/film-editions.mjs');
  const part = (id,title) => ({id,number:id,type:'Episode',title,availability:'available'});
  const a = part(1,'Part 1 of 2'), b = part(2,'Part 2 of 2');
  assert.deepEqual(playableFilmEdition([b,a],null),[a,b]);
  assert.deepEqual(playableFilmEdition([a,b],2),[]);
  assert.deepEqual(playableFilmEdition([a],null),[]);
  b.availability='unknown';
  assert.deepEqual(playableFilmEdition([a,b],null),[]);
  assert.deepEqual(playableFilmEdition([part(1,'Beginnings'),part(2,'Eternal')],null),[]);
  const whole = part(3,'Complete Movie');
  assert.deepEqual(playableFilmEdition([a,b,whole],null),[whole]);
});
