import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteStalledTorrent } from '../src/acquisition/delete-stalled-torrent.mjs';

test('retired deleteStalledTorrent never opens a provider or ledger, even for legacy intents', async () => {
  for (const progress of [0,0.36,0.91,0.9557,0.99,0.995,1]) {
    let calls = 0;
    const trap = () => { calls++; throw Error('unexpected access'); };
    assert.deepEqual(await deleteStalledTorrent({progress,ledger:new Proxy({},{get:trap}),fetchImpl:trap}),
      {state:'held',reason:'destructive_retirement_disabled'});
    assert.equal(calls,0);
  }
});
