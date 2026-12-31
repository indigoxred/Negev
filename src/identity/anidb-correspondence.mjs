import { MAX_ACQUISITION_VIDEOS, MAX_ACQUISITION_TARGETS } from '../acquisition/torrent-file-limits.mjs';
import { basename } from 'node:path';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const hex = (value, length) => typeof value === 'string' &&
  new RegExp(`^[a-f0-9]{${length}}$`, 'i').test(value);
const unknown = (reason) => ({ state: 'unknown', reason });

function advertisedCrc(name) {
  // Only a complete checksum field in the actual filename, never a directory,
  // release-group name, title fragment, BitTorrent hash or episode number.
  const values = [...basename(name.replaceAll('\\', '/'))
    .matchAll(/(?:\[([a-f0-9]{8})\]|\(([a-f0-9]{8})\))/gi)]
    .map((match) => (match[1] ?? match[2]).toUpperCase());
  return new Set(values).size === 1 ? values[0] : null;
}

// An ID can cover multiple episodes within one descriptor member. It
// cannot independently corroborate two different members of a pack.
export function reusedRegistration(files) {
  if (!Array.isArray(files)) return false;
  const seen = new Set();
  for (const file of files) {
    if (!validId(file?.anidbFileId)) continue;
    if (seen.has(file.anidbFileId)) return true;
    seen.add(file.anidbFileId);
  }
  return false;
}

function correspondence(rows, { anidbId, file, kind, hash }) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200 ||
      rows.some((row) => !validId(row?.anidb_file_id) ||
        row.anidb_id !== anidbId || row.size !== file.size ||
        !validId(row.anidb_episode_id) ||
        !hex(row[kind], kind === 'crc32' ? 8 : 32) ||
        row[kind].toLowerCase() !== hash.toLowerCase()) ||
      new Set(rows.map((row) => row.anidb_file_id)).size !== 1) return null;
  const found = [...new Set(rows.map((row) => row.anidb_episode_id))].sort((a, b) => a - b);
  const wanted = [...file.episodeIds].sort((a, b) => a - b);
  if (JSON.stringify(found) !== JSON.stringify(wanted)) return null;
  return { anidbFileId: rows[0].anidb_file_id, episodeIds: found };
}

function contradictsFile(rows, anidbId, file, kind, hash) {
  return Array.isArray(rows) && rows.length === 1 && rows.some(row =>
    validId(row?.anidb_file_id) && validId(row.anidb_id) &&
    validId(row.anidb_episode_id) && row.size === file.size &&
    hex(row.ed2k, 32) && hex(row[kind], kind === 'crc32' ? 8 : 32) && row[kind].toUpperCase() === hash &&
    (row.anidb_id !== anidbId || !file.episodeIds.includes(row.anidb_episode_id)));
}

// Optional read-only enrichment, shared for the service lifetime. Neither an
// absent checksum nor an outage is a rejection or an acquisition prerequisite.
// CRC+size is publisher-advertised correspondence, not proof of future bytes.
export function createAniDbCorrespondence({ fetchImpl = fetch,
  readPreviouslyVerified = async () => null, verifyContradiction, now = Date.now,
  maxCacheEntries = 512, maxLookups = 8, maxElapsedMs = 3_000,
  timeoutMs = 1_000 } = {}) {
  if ([fetchImpl, readPreviouslyVerified, now].some((fn) => typeof fn !== 'function') ||
      verifyContradiction !== undefined && typeof verifyContradiction !== 'function' ||
      !Number.isInteger(maxCacheEntries) || maxCacheEntries < 1 || maxCacheEntries > 2048 ||
      !Number.isInteger(maxLookups) || maxLookups < 1 || maxLookups > 50 ||
      !Number.isInteger(maxElapsedMs) || maxElapsedMs < 1 || maxElapsedMs > 5_000 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_000) {
    throw new TypeError('Invalid AniDB correspondence bounds');
  }
  const cache = new Map();
  // A failed refresh must invalidate positive reuse without erasing a
  // witnessed conflict. Keep only exact registry coordinates for vetoes,
  // never proof of eligibility. Reads do not renew the observation.
  const witnesses = new Map();
  // A stopped pack pins one digest per selected video. A later CRC lookup
  // may replace a nomination while another member or access is checked.
  // Keep only unambiguous changes for that exact target, never a grant.
  const nominations = new Map();
  function rememberNomination(key, rows, hash, size, observed, until) {
    if (rows?.length !== 1) return;
    const [row] = rows;
    if (!validId(row?.anidb_file_id) || !validId(row.anidb_id) ||
        !validId(row.anidb_episode_id) || row.size !== size ||
        !hex(row.crc32, 8) || row.crc32.toUpperCase() !== hash || !hex(row.ed2k, 32)) return;
    const target = key + ':' + row.anidb_id + ':' + row.anidb_episode_id;
    nominations.delete(target);
    nominations.set(target, { digest: row.ed2k.toUpperCase(), observed, until });
    while (nominations.size > maxCacheEntries) nominations.delete(nominations.keys().next().value);
  }
  function rememberIdentity(key, rows, hash, size, observed, until) {
    const first = rows?.[0];
    if (!validId(first?.anidb_file_id) || !validId(first.anidb_id) ||
        !rows.every(r => r?.anidb_file_id === first.anidb_file_id &&
          r.anidb_id === first.anidb_id && validId(r.anidb_episode_id) &&
          r.size === size && hex(r.ed2k, 32) && r.ed2k.toUpperCase() === hash)) return;
    // Duplicate copies of one episode do not establish multi-episode coverage.
    if (new Set(rows.map(r => r.anidb_episode_id)).size !== rows.length) return;
    witnesses.delete(key);
    // Coherent multi-episode evidence supersedes an old singleton but
    // cannot itself establish a single-episode contradiction.
    if (rows.length !== 1) return;
    witnesses.set(key, { anime: first.anidb_id, episode: first.anidb_episode_id, observed, until });
    while (witnesses.size > maxCacheEntries) witnesses.delete(witnesses.keys().next().value);
  }
  function observedConflict(key, anidbId, file, at) {
    const prior = witnesses.get(key);
    return Boolean(prior && Number.isSafeInteger(at) && prior.observed <= at && at < prior.until &&
      (prior.anime !== anidbId || !file.episodeIds.includes(prior.episode)));
  }
  // Saved plans pin bytes and targets. The provider file ID is an
  // additional requirement for positive reuse, never supplied by a plan.
  function proofKey(anime, episodes, size, ed2k) {
    return JSON.stringify([anime, episodes, size, ed2k.toUpperCase()]);
  }
  function completeProof(proof, id) {
    return proof?.state === 'accepted' && proof.fileId === id && proof.isCorrupted === false &&
      proof.coverage?.length === 1 && proof.coverage[0].start === 0 && proof.coverage[0].end === 100;
  }
  const inFlight = new Map();
  const registeredProofs = new Map();
  function storeProof(key, entry) {
    registeredProofs.set(key, entry);
    while (registeredProofs.size > maxCacheEntries) registeredProofs.delete(registeredProofs.keys().next().value);
  }
  function revoke(key, prior, proof) {
    if (proof?.state !== 'accepted' && proof?.state !== 'rejected') return;
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) return;
    // A lost proof is not a proven wrong identity. Retain only a local
    // stop, without extending a warm proof's original lifetime.
    const until = prior && prior.until > at ? prior.until : at + 60_000;
    storeProof(key, {observed:at, until, revoked:true});
  }
  let minuteStart = now(), minuteCalls = 0;
  const bounded = async (operation, remaining) => {
    if (remaining <= 0) return null;
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => operation(controller.signal)).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => {
          controller.abort(); resolve(null);
        }, Math.min(timeoutMs, remaining)); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const lookup = async (kind, hash, size, budget, requireAvailable = false, fresh = false) => {
    const key = `${kind}:${hash.toUpperCase()}:${size}`;
    const started = now();
    if (!Number.isSafeInteger(started) || started < 0) return null;
    const cached = cache.get(key);
    if (!fresh && cached && started >= cached.observed && started < cached.until && (!requireAvailable || cached.rows !== null)) {
      cache.delete(key); cache.set(key, cached); return cached.rows;
    }
    cache.delete(key);
    if (inFlight.has(key)) {
      if (fresh) return null;
      const shared = await bounded(() => inFlight.get(key), budget.remaining());
      return shared && shared.observed >= started ? shared.rows : null;
    }
    if (started - minuteStart >= 60_000) { minuteStart = started; minuteCalls = 0; }
    if (budget.calls >= maxLookups || budget.remaining() <= 0 ||
        minuteCalls >= 60 || inFlight.size >= 2) {
      if (budget.calls < maxLookups || budget.remaining() <= 0 || minuteCalls >= 60 || inFlight.size >= 2)
        budget.interrupted=true;
      budget.exhausted = true;
      return null;
    }
    budget.calls++; minuteCalls++;
    const task = bounded(async (signal) => {
      const url = new URL('https://animap.id/api/anidb/file');
      url.searchParams.set(kind, hash); url.searchParams.set('size', String(size));
      const response = await fetchImpl(url, { method: 'GET', redirect: 'error',
        headers: { Accept: 'application/json' }, signal });
      if (response.status !== 200) await cancelResponseBody(response);
      if (response.status === 404) return [];
      if (response.status !== 200) return null;
      const rows = await readBoundedJson(response, 200_000);
      return Array.isArray(rows) && rows.length <= 200 ? rows : null;
    }, budget.remaining()).then(rows => {
      const observed = now();
      return Number.isSafeInteger(observed) && observed >= started ? {rows,observed} : null;
    });
    inFlight.set(key, task);
    try {
      const result = await task;
      if (!result) return null;
      const {rows,observed} = result;
      // Cache raw records; every caller revalidates its own title/episode/size.
      const until = observed + (rows?.length ? 6 * 60 * 60_000 : 5 * 60_000);
      if (kind === 'ed2k') rememberIdentity(key, rows, hash.toUpperCase(), size, observed, until);
      if (kind === 'crc32') rememberNomination(key, rows, hash.toUpperCase(), size, observed, until);
      cache.set(key, { rows, observed, until });
      while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
      return rows;
    } finally { inFlight.delete(key); }
  };
  const inspect = async ({ anidbId, torrentHash, files, filenamePrediction = false, freshPrior = false, checkRegistration = false,
    selectedBonuses = [], retainVeto, retainPin, retainRevocation } = {}) => {
    if (!validId(anidbId) || !hex(torrentHash, 40) && !hex(torrentHash, 64) ||
        !Array.isArray(files) || files.length < 1 || files.length > MAX_ACQUISITION_VIDEOS ||
        files.some((file) => typeof file?.name !== 'string' || file.name.length > 1000 ||
          !validId(file.size) || !Array.isArray(file.episodeIds) ||
          file.episodeIds.length < 1 || file.episodeIds.length > MAX_ACQUISITION_TARGETS ||
          file.episodeIds.some((id) => !validId(id)))) {
      return { state: 'unknown', files: [] };
    }
    const start = performance.now();
    const budget = { calls: 0, remaining: () => maxElapsedMs - (performance.now() - start) };
    const evidence = [];
    // Reuse the row already inspected. A CRC match for the same episode
    // can still identify different bytes from the saved registration.
    let registrationCheck;
    function comparePin(rows, file, kind, hash) {
      if (!checkRegistration || files.length !== 1 || file.episodeIds.length !== 1 ||
          !hex(file.registeredEd2k,32)) return;
      const different = rows.some(row => hex(row.ed2k,32) &&
        row.ed2k.toUpperCase() !== file.registeredEd2k.toUpperCase());
      if (different) registrationCheck = 'changed';
      else if (rows.length === 1 && hex(rows[0].ed2k,32)) {
        registrationCheck = 'same';
        // A later refresh can supersede the nomination during final access checks.
        const key = kind + ':' + hash.toUpperCase() + ':' + file.size;
        const id = rows[0].anidb_file_id;
        retainPin?.(() => {
          const current = cache.get(key);
          const at = now();
          if (!Number.isSafeInteger(at) || !current || current.observed > at || current.until <= at ||
              !correspondence(current.rows, {anidbId, file, kind, hash})) return 'unknown';
          const [lead] = current.rows;
          if (current.rows.some(row => hex(row.ed2k,32) &&
              row.ed2k.toUpperCase() !== file.registeredEd2k.toUpperCase())) return 'changed';
          return current.rows.length === 1 && lead.anidb_file_id === id && hex(lead.ed2k,32) ? 'same' : 'unknown';
        });
      }
    }
    // A saved registration identifies the bytes even if today's CRC lookup
    // is unavailable. Only a witnessed conflict can veto on this path.
    const checkedPriors = checkRegistration ? files.filter(file => hex(file.registeredEd2k, 32))
      .map(file => ({key:'ed2k:' + file.registeredEd2k.toUpperCase() + ':' + file.size, file})) : [];
    // The bonus journal has already excluded any unselected extras. Consult
    // local vetoes for the remaining pins without adding lookups or mixing
    // another title's evidence into the main files or their ranking.
    if (checkRegistration) {
      for (const file of selectedBonuses) {
        if (!hex(file.registeredEd2k, 32)) continue;
        checkedPriors.push({key:'ed2k:' + file.registeredEd2k.toUpperCase() + ':' + file.size,
          file, owner:file.anidbId});
      }
    }
    if (checkedPriors.length) {
      const pins = checkedPriors.map(({file, owner = anidbId}) =>
        proofKey(owner, file.episodeIds, file.size, file.registeredEd2k));
      retainRevocation?.(() => {
        const at = now();
        return pins.some(key => {
          const entry = registeredProofs.get(key);
          return entry?.revoked && at >= entry.observed && at < entry.until;
        });
      });
    }
    function conflicts({ key, file, owner = anidbId }) {
      const at = now();
      if (observedConflict(key, owner, file, at)) return true;
      if (!checkRegistration || !hex(file.registeredEd2k, 32) || file.episodeIds.length !== 1) return false;
      const crc = advertisedCrc(file.name);
      if (!crc) return false;
      const latest = nominations.get('crc32:' + crc + ':' + file.size + ':' + owner + ':' + file.episodeIds[0]);
      return Boolean(latest && Number.isSafeInteger(at) && latest.observed <= at && at < latest.until &&
        latest.digest !== file.registeredEd2k.toUpperCase());
    }
    if (!freshPrior && checkedPriors.some(conflicts)) return { state:'contradicted', files:[] };
    let checkedContradiction = false;
    for (const file of files) {
      const prior = await bounded((signal) => readPreviouslyVerified({ anidbId,
        torrentHash, file, signal }), budget.remaining());
      let result;
      if (prior?.size === file.size && hex(prior.ed2k, 32)) {
        const rows = await lookup('ed2k', prior.ed2k.toLowerCase(), file.size, budget, false, freshPrior);
        const checked = { key: 'ed2k:' + prior.ed2k.toUpperCase() + ':' + file.size, file };
        checkedPriors.push(checked);
        if (conflicts(checked) || contradictsFile(rows, anidbId, file, 'ed2k', prior.ed2k.toUpperCase())) {
          return { state: 'contradicted', files: [] };
        }
        const exact = correspondence(rows, { anidbId, file, kind: 'ed2k', hash: prior.ed2k });
        if (exact) comparePin(rows, file, 'ed2k', prior.ed2k);
        if (exact) result = { state: 'previously_verified',
          basis: 'previously_downloaded_ed2k_and_size', ...exact };
      }
      const crc32 = advertisedCrc(file.name);
      let reason = 'no_advertised_checksum';
      if (!result && crc32) {
        budget.exhausted = false;
        const rows = await lookup('crc32', crc32, file.size, budget);
        reason = rows === null ? (budget.exhausted ? 'lookup_budget_exhausted' : 'provider_unavailable') :
          rows.length ? 'correspondence_unconfirmed' : 'registry_no_row';
        if (!checkedContradiction && verifyContradiction && contradictsFile(rows, anidbId, file, 'crc32', crc32)) {
          checkedContradiction = true;
          const [other] = rows;
          const proof = await verifyContradiction({ animeId: other.anidb_id, episodeIds: [other.anidb_episode_id],
            ed2k: other.ed2k.toUpperCase(), size: file.size }).catch(() => null);
          const key = proofKey(other.anidb_id, [other.anidb_episode_id], file.size, other.ed2k);
          const priorProof = registeredProofs.get(key);
          if (completeProof(proof, other.anidb_file_id)) {
            if (priorProof?.revoked || priorProof?.fileId !== other.anidb_file_id) registeredProofs.delete(key);
            return { state: 'contradicted', files: [] };
          }
          if (!proof || proof.state === 'held') return { state: 'unavailable', files: [] };
          // This is the same Shoko check as registration, made while assessing
          // a conflicting listing. Withdraw stale proof, never infer a new one.
          revoke(key, priorProof, proof);
        }
        const likely = correspondence(rows, { anidbId, file, kind: 'crc32', hash: crc32 });
        if (likely) comparePin(rows, file, 'crc32', crc32);
        if (likely) result = { state: 'likely', basis: 'advertised_crc32_and_size',
          crc32, ...likely };
      }
      evidence.push({ name: file.name, size: file.size,
        ...(result ?? (filenamePrediction ? { state: 'filename_prediction',
          basis: 'shoko_filename_prediction', registration: 'unknown', reason } :
          unknown(reason))) });
    }
    // A sibling lookup can yield while a shared reader refreshes an earlier member.
    if (checkRegistration && checkedPriors.length) retainVeto?.(() => checkedPriors.some(conflicts));
    if (checkedPriors.some(conflicts)) return { state: 'contradicted', files: [] };
    if (reusedRegistration(evidence)) return {state:'unknown',files:[]};
    const all = (state) => evidence.every((file) => file.state === state);
    const known = (file) => ['previously_verified', 'likely'].includes(file.state);
    // Advisory ranking only. Distinguish a clean count-limited sample
    // from an absent checksum, provider outage or elapsed time limit.
    const hits=evidence.filter(f=>f.state==='likely');
    const incomplete = hits.length<files.length &&
      evidence.every(f=>f.state==='likely'||f.reason==='lookup_budget_exhausted') &&
      new Set(hits.map(f=>f.anidbFileId)).size===hits.length &&
      files.every(f=>f.episodeIds.length===1) && new Set(files.map(f=>f.episodeIds[0])).size===files.length &&
      new Set(files.map(f=>advertisedCrc(f.name))).size===files.length;
    const sampled = incomplete && !budget.interrupted && budget.calls===maxLookups && hits.length>=8;
    // A busy shared minute can admit fewer than eight reads, even zero.
    // Continue a clean pinned first Start on the next ordinary turn. A real
    // negative or outage retains its existing policy, separate from ranking.
    if (checkRegistration && incomplete && files.length <= Math.min(30, 4 * maxLookups, maxCacheEntries) &&
        files.every(f => hex(f.registeredEd2k,32) && advertisedCrc(f.name))) {
      return { state:'unavailable', files:evidence };
    }
    return { ...(registrationCheck ? {registrationCheck} : {}),
      ...(sampled?{sampledPackLength:files.length,examinedMatches:hits.length}:{}),state: all('previously_verified') ? 'previously_verified' :
      evidence.every(known) ? 'likely' : evidence.some(known) ? 'partial' :
        all('filename_prediction') ? 'filename_prediction' : 'unknown', files: evidence };
  };
  // The advertised CRC nominates a registry entry. Only the exact Shoko
  // release can establish complete, uncorrupted coverage for its ED2K digest.
  inspect.readRegisteredIdentity = async ({ anidbId, file, verify, report, checkingPack, retainCheck, fresh = false }) => {
    function decided(outcome, value = null) {
      try { report?.(outcome); } catch { /* Diagnostics are optional. */ }
      return value;
    }
    const crc32 = advertisedCrc(file.name);
    if (!crc32) return decided('registry_no_crc');
    const start = performance.now();
    const rows = await lookup('crc32', crc32, file.size, {
      calls: 0, remaining: () => maxElapsedMs - (performance.now() - start) }, true, fresh);
    if (rows === null) return decided('registry_provider_unavailable',
      { state: 'held', reason: 'provider_unavailable' });
    if (!rows.length) return decided('registry_no_row');
    if (rows.length !== 1) return decided('registry_multiple_rows');
    const match = correspondence(rows, { anidbId, file, kind: 'crc32', hash: crc32 });
    if (!match || !hex(rows[0].ed2k, 32)) return decided('registry_target_mismatch');
    const ed2k = rows[0].ed2k.toUpperCase();
    // A worker can check the same metainfo in preflight, selection and
    // submission. Reuse only positive complete evidence for the exact bytes
    // and target, briefly. Publication still hashes the downloaded file.
    const key = proofKey(anidbId, file.episodeIds, file.size, ed2k);
    const witnessKey = 'ed2k:' + ed2k + ':' + file.size;
    // Shoko verification yields. A concurrent fresh lookup may have
    // withdrawn the nomination even if its own Shoko read was busy.
    const rawKey = 'crc32:' + crc32 + ':' + file.size;
    function current(at) {
      if (observedConflict(witnessKey, anidbId, file, at)) return false;
      const raw = cache.get(rawKey);
      if (!raw || raw.observed > at || raw.until <= at || raw.rows?.length !== 1) return false;
      const [latest] = raw.rows;
      return correspondence(raw.rows, {anidbId, file, kind:'crc32', hash:crc32})?.anidbFileId === match.anidbFileId &&
        hex(latest.ed2k, 32) && latest.ed2k.toUpperCase() === ed2k;
    }
    function proven(outcome) {
      retainCheck?.(() => {
        const at = now();
        const active = registeredProofs.get(key);
        return Number.isSafeInteger(at) && active?.fileId === match.anidbFileId && at >= active.observed && at < active.until && current(at);
      });
      return decided(outcome, ed2k);
    }
    const proof = registeredProofs.get(key);
    const started = now();
    if (!Number.isSafeInteger(started) || started < 0 || !current(started)) return decided('registry_provider_unavailable', {state:'held',reason:'provider_unavailable'});
    if (!fresh && proof?.fileId === match.anidbFileId && started >= proof.observed && started < proof.until) return proven('registry_proven_cached');
    if (!proof?.revoked) registeredProofs.delete(key);
    const result = await verify({ animeId: anidbId, episodeIds: file.episodeIds, size: file.size, ed2k });
    if (result?.state === 'held') {
      return decided('registry_provider_unavailable', { state: 'held', reason: 'provider_unavailable' });
    }
    if (!completeProof(result, match.anidbFileId)) {
      revoke(key, proof, result);
      return decided('registry_shoko_rejected');
    }
    // A bounded pack may need several turns. Each cached observation remains
    // tied to the exact digest, and publication rechecks those actual bytes.
    const observed = now();
    if (!Number.isSafeInteger(observed) || observed < started || !current(observed))
      return decided('registry_provider_unavailable', {state:'held',reason:'provider_unavailable'});
    storeProof(key, {fileId:match.anidbFileId, observed,until:observed + (checkingPack ? 30 * 60_000 : 60_000)});
    return proven('registry_proven');
  };
  inspect.readActualIdentity = async ({ animeId, episodeIds, ed2k, size }) => {
    const started = performance.now();
    const rows = await lookup('ed2k', ed2k, size, {
      calls: 0, remaining: () => maxElapsedMs - (performance.now() - started),
    }, true);
    const file = { size, episodeIds };
    if (correspondence(rows, { anidbId: animeId, file, kind: 'ed2k', hash: ed2k })) {
      return { state: 'matching' };
    }
    if (contradictsFile(rows, animeId, file, 'ed2k', ed2k)) {
      return { state: 'rejected', reason: 'wrong_identity' };
    }
    return { state: rows === null ? 'unavailable' : rows.length ? 'ambiguous' : 'unknown' };
  };
  return inspect;
}
