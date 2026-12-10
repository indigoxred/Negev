import assert from 'node:assert/strict';

// Stateful downloader boundary: actual forms/selection writes are exercised,
// but no download or HTTP request leaves the test process.
export function multiTorrentQbit({ saveRoot = '/Downloads/negev', allowRestartAfterRemoval = false } = {}) {
  const known = new Map(), observed = new Map(), adds = [], starts = [];
  return { adds, starts, observed,
    register({ hash, bytes, files }) { known.set(hash, { bytes, files }); },
    async fetch(url, init = {}) {
      const u = new URL(url), endpoint = u.pathname.split('/').at(-1);
      if (endpoint === 'version') return new Response('v5.3.0');
      if (endpoint === 'add') {
        const form = init.body;
        assert.equal(form.get('stopped'), 'true');
        const bytes = Buffer.from(await form.get('torrents').arrayBuffer());
        const entry = [...known].find(([, value]) => value.bytes.equals(bytes));
        assert.ok(entry, 'only registered exact metainfo may be added');
        const [hash, value] = entry;
        assert.equal(form.get('savepath'), `${saveRoot}/${hash}`);
        assert.equal(observed.has(hash), false, 'a hash must never be added twice');
        adds.push(hash);
        observed.set(hash, { torrent: { hash, category: 'negev', save_path: `${saveRoot}/${hash}`,
          state: 'stoppedDL', progress: 0, downloaded: 0, amount_left: value.files.reduce((n, f) => n + f.size, 0),
          auto_tmm: false, force_start: false },
        files: value.files.map((f, index) => ({ ...f, index, priority: 1, progress: 0 })) });
        return new Response('Ok.');
      }
      const body = init.body ? new URLSearchParams(init.body) : null;
      const hash = u.searchParams.get('hash') ?? u.searchParams.get('hashes') ?? body?.get('hash') ?? body?.get('hashes');
      if (endpoint === 'info') return Response.json([...observed.values()]
        .map(v => v.torrent).filter(v => !hash || hash.split('|').includes(v.hash)));
      if (endpoint === 'export') return known.has(hash)
        ? new Response(known.get(hash).bytes) : new Response(null, { status: 404 });
      const current = observed.get(hash);
      assert.ok(current, `unknown torrent ${endpoint}`);
      if (endpoint === 'properties') return Response.json({ save_path: current.torrent.save_path, download_path: '' });
      if (endpoint === 'files') return Response.json(current.files);
      if (endpoint === 'filePrio') {
        for (const id of body.get('id').split('|').map(Number)) current.files[id].priority = Number(body.get('priority'));
        return new Response('');
      }
      if (endpoint === 'start') {
        assert.equal(allowRestartAfterRemoval ? current.torrent.state !== 'stoppedDL' : starts.includes(hash), false, 'a transfer must never be started twice');
        starts.push(hash); current.torrent.state = 'downloading'; return new Response('');
      }
      if (endpoint === 'stop') {
        assert.equal(current.torrent.state, 'uploading');
        current.torrent.state = 'stoppedUP';
        return new Response('');
      }
      throw Error(`Unexpected downloader endpoint ${endpoint}`);
    },
  };
}
