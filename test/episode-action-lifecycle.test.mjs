import assert from 'node:assert/strict';
import test from 'node:test';
import { createDetailEpisodeControls } from '../src/web/public/detail-episodes.mjs';
import { element } from './helpers/controller-dom.mjs';

function fixture(overrides) {
  const panel = element('section');
  const episodes = [1, 2].map(id => ({ id, number: id, type: 'Episode', availability: 'missing' }));
  createDetailEpisodeControls({ panel, element, data: { kind: 'series', restricted: false },
    item: { anidbId: 42 }, pager: { episodes, nextPage: null }, state: { user: { id: 7, role: 'admin' } },
    isCurrentDetail: () => true, refreshAvailabilitySummary() {}, refreshRequestAction() {},
    refreshSelectedRequestAction() {}, requestKeys: { pending: () => 'key', saved() {} },
    currentAcquisitionNotice: () => '', message() {}, loadRequests() {}, ...overrides });
  return { panel, episodes };
}

for (const action of ['check', 'request']) test(`episode ${action} controls show that another row is busy`, async () => {
  const reply = Promise.withResolvers();
  const { panel } = fixture({ api: () => reply.promise });
  const buttons = panel.querySelectorAll('button').filter(node =>
    node.textContent === (action === 'check' ? 'Check in Plex' : 'Request episode'));
  const waiting = buttons[0].click();
  assert.equal(buttons[1].disabled, true);
  assert.equal(buttons[1].hidden, false);
  reply.resolve(action === 'check' ? { state: 'missing' } : { requestId: 11 });
  await waiting;
  assert.equal(buttons[1].disabled, false);
});

test('a refreshed withdrawal supersedes the earlier playable result for an episode', async () => {
  const { panel } = fixture({ api: async () => ({ state: 'available' }),
    refreshEpisodeEvidence: async episode => { episode.availability = 'previously_available'; return true; } });
  const verify = panel.querySelectorAll('button').find(node => node.textContent === 'Check in Plex');
  await verify.click();
  assert.match(panel.querySelector('.episode-check-result').textContent, /No current Plex match/);
  assert.match(panel.querySelector('.episode-entry-description').textContent, /Previously playable/);
  assert.equal(panel.querySelectorAll('button').find(node => node.textContent === 'Request episode').hidden, false);
});

test('a direct positive without a matching catalogue read leaves the aggregate and row uncertain', async () => {
  const { panel } = fixture({ api: async () => ({ state: 'available' }),
    refreshEpisodeEvidence: async () => false });
  const verify = panel.querySelectorAll('button').find(node => node.textContent === 'Check in Plex');
  await verify.click();
  assert.match(panel.querySelector('.episode-check-result').textContent, /Could not refresh/);
  assert.match(panel.querySelector('.episode-entry-description').textContent, /Current Plex result unavailable/);
  assert.doesNotMatch(panel.querySelector('.episode-entry-description').textContent, /Playable in Plex/);
});

test('single-row Auto-Pick discloses its scope before saving and cancel never posts', async () => {
  const calls=[], prompts=[];
  const {panel}=fixture({confirmRequest:prompt=>{prompts.push(prompt);return prompts.length>1;},
    api:async(path,options)=>{calls.push([path,JSON.parse(options.body)]);return {requestId:12};}});
  const button=panel.querySelectorAll('button').filter(b=>b.textContent==='Request episode')[1];
  await button.click();
  assert.match(prompts[0],/episode 2.*Auto-Pick/s);
  assert.equal(button.disabled,false);
  assert.deepEqual(calls,[]);
  await button.click();
  assert.deepEqual(calls,[['/api/requests',{anidbId:42,scope:'episodes',episodeIds:[2],requestKey:'key'}]]);
});
