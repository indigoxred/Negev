// Sweep progress is not availability evidence. Its lifetime is independent of
// the short provider-uncertainty cache and is discarded with that cache.
const sweepsByCache = new WeakMap();
const SWEEP_LIMIT_MS = 15 * 60_000;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const targetKey = ({ anidbId, kind, episodeId }) => `${anidbId}:${kind}:${episodeId}`;

// Match the durable proof window, including after a backward clock adjustment.
const currentAt = (saved, nowMs) => saved?.checkedMs <= nowMs && nowMs < saved.until;

export function readAcquisitionAvailability({ target, cache, nowMs, readRevision, isWitnessCurrent }) {
  const saved = cache.get(targetKey(target));
  if (saved?.state !== 'available' || !saved.proof || !currentAt(saved, nowMs)) return null;
  try {
    if (saved.revision !== readRevision(target) ||
        !isWitnessCurrent({ target, proof: saved.proof, version: saved.witnessVersion })) return null;
  } catch { return null; }
  return { state: 'available',
    ...(saved.proof.presentation === 'alternate_card' ? { presentation: 'alternate_card' } : {}) };
}

// Cached positives select which exact targets to inspect; they are not proof
// that a previously imported file still exists after a stopped-service reset.
export async function verifyCachedPositiveCoverage({ request, cached,
  readShoko, readPublic, cache = new Map(), now = Date.now,
  readRevision = () => '', readWitnessVersion, isWitnessCurrent,
  ownedEpisodeIds = [], maxChecks = 16, timeoutMs = 5_000 } = {}) {
  if (!validId(request?.anidbId) ||
      !['series', 'movie'].includes(request.kind) ||
      !Array.isArray(request.episodeIds) ||
      request.episodeIds.length < 1 || request.episodeIds.length > 2_000 ||
      request.episodeIds.some((id) => !validId(id)) ||
      new Set(request.episodeIds).size !== request.episodeIds.length ||
      cached?.targetCount !== request.episodeIds.length ||
      !Array.isArray(cached.availableEpisodeIds) ||
      cached.availableEpisodeIds.length !== cached.verifiedTargets ||
      new Set(cached.availableEpisodeIds).size !==
        cached.availableEpisodeIds.length ||
      cached.availableEpisodeIds.some((id) =>
        !request.episodeIds.includes(id)) ||
      typeof readShoko !== 'function' || typeof readPublic !== 'function' ||
      !(cache instanceof Map) || typeof now !== 'function' ||
      typeof readRevision !== 'function' || !Number.isInteger(maxChecks) ||
      ((readWitnessVersion !== undefined || isWitnessCurrent !== undefined) &&
        (typeof readWitnessVersion !== 'function' || typeof isWitnessCurrent !== 'function')) ||
      !Array.isArray(ownedEpisodeIds) || ownedEpisodeIds.some(id => !request.episodeIds.includes(id)) ||
      maxChecks < 1 || maxChecks > 64 || !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 || timeoutMs > 10_000) {
    throw new TypeError('Invalid cached positive coverage check');
  }
  const protectedIds=[...new Set([...cached.availableEpisodeIds,...ownedEpisodeIds])].sort((a,b)=>a-b);
  const scope=JSON.stringify([request.id??null,request.anidbId,request.kind,request.episodeIds,protectedIds]);
  let sweeps=sweepsByCache.get(cache);
  if(!sweeps){sweeps=new Map();sweepsByCache.set(cache,sweeps);}
  let sweep=sweeps.get(scope);
  for(const [key,value] of sweeps)if(key!==scope&&value.until<=now())sweeps.delete(key);
  if(!sweep){
    // Capacity cannot evict an unfinished sweep and make it spin from zero.
    // Protect overflow scopes as uncertain until their normal later retry.
    sweep={until:sweeps.size<64?now()+SWEEP_LIMIT_MS:0,visited:new Map()};
    if(sweep.until)sweeps.set(scope,sweep);
  }
  const expired=now()>=sweep.until;
  const confirmed = new Set(), uncertain = new Set();
  const pending = [];
  const targetFor = (id) => ({ anidbId: request.anidbId, kind: request.kind, episodeId: id });
  const keyFor = (id) => targetKey(targetFor(id));
  for (const id of protectedIds) {
    const target = targetFor(id), saved = cache.get(keyFor(id));
    let revision;
    try { revision = readRevision(target); } catch { uncertain.add(id); continue; }
    let witnessStale = false;
    if (saved?.state === 'available' && isWitnessCurrent) {
      try { witnessStale = !isWitnessCurrent({target,proof:saved.proof,version:saved.witnessVersion}); }
      catch { witnessStale = true; }
    }
    if (currentAt(saved, now()) && saved.revision === revision && !witnessStale) {
      sweep.visited.set(id,revision);
      if (saved.state === 'available') confirmed.add(id);
      else if (saved.state !== 'absent') uncertain.add(id);
    } else if(!witnessStale && (expired||sweep.visited.has(id)&&sweep.visited.get(id)===revision)){
      // An expired result cannot prove availability or absence. It has still
      // been observed this pass, so protect it without restarting the sweep.
      uncertain.add(id);
    } else pending.push({ id, target, revision });
  }
  pending.sort((left, right) => (cache.get(keyFor(left.id))?.checkedMs ?? -1) -
    (cache.get(keyFor(right.id))?.checkedMs ?? -1));
  // Old cached positives beyond this pass's budget stay protected, never missing.
  const deferred = new Set(pending.slice(maxChecks).map(item => item.id));
  for (const id of deferred) uncertain.add(id);
  const selected = pending.slice(0, maxChecks);
  let next = 0;
  const worker = async () => {
    while (next < selected.length) {
      let { id, target, revision } = selected[next++];
      const startedMs = now();
      const controller = new AbortController();
      let proof, witnessVersion;
      let timer;
      const observe = async (mayRefresh = true) => {
        if (readWitnessVersion) witnessVersion = readWitnessVersion();
        const shoko = await readShoko({ ...target, signal: controller.signal });
        if (controller.signal.aborted) return 'uncertain';
        // A historical gap only admits discovery. The service re-reads it
        // through the strict replacement collector before any reservation.
        if (shoko?.state === 'historical_gap' && shoko.anidbId === target.anidbId &&
            shoko.episodeId === target.episodeId && ownedEpisodeIds.includes(id)) return 'absent';
        if (shoko?.state === 'not_imported' || shoko?.state === 'ok' &&
            shoko.complete === true && Array.isArray(shoko.files) && !shoko.files.length) return 'absent';
        if (shoko?.state !== 'ok' || typeof shoko.complete !== 'boolean' ||
            !Array.isArray(shoko.files) || !shoko.files.length) return 'uncertain';
        const result = await readPublic(target, shoko);
        // A cold exact read may index its card and invalidate the older
        // witness. Re-observe once from a new fence; never re-stamp that receipt.
        const changed = result?.reason === 'card_changed_during_observation' ||
          result?.state === 'available' && isWitnessCurrent &&
          !isWitnessCurrent({target,proof:result.proof,version:witnessVersion});
        if (changed && mayRefresh && !controller.signal.aborted) {
          revision=readRevision(target);
          return observe(false);
        }
        if (result?.state === 'available' && isWitnessCurrent) {
          proof = result.proof;
          if (!isWitnessCurrent({target,proof,version:witnessVersion})) return 'uncertain';
        }
        return result?.state === 'available' ? 'available' : 'uncertain';
      };
      let state;
      try {
        state = await Promise.race([observe().catch(() => 'uncertain'),
          new Promise(resolve => { timer = setTimeout(() => {
            controller.abort(); resolve('uncertain');
          }, timeoutMs); })]);
        if (readRevision(target) !== revision) state = 'uncertain';
        if (state === 'available' && isWitnessCurrent &&
            !isWitnessCurrent({target,proof,version:witnessVersion})) state = 'uncertain';
      } catch { state = 'uncertain'; }
      finally { clearTimeout(timer); }
      sweep.visited.set(id,revision);
      const checkedMs = now();
      if (checkedMs < startedMs) state = 'uncertain';
      cache.delete(keyFor(id));
      cache.set(keyFor(id), { state, revision, checkedMs, until: checkedMs +
        (state === 'available' ? 300_000 : state === 'absent' ? 10_000 : 5_000),
        ...(state==='available' && isWitnessCurrent ? {proof,witnessVersion} : {}) });
      while (cache.size > 2_048) cache.delete(cache.keys().next().value);
      if (state === 'available') confirmed.add(id);
      else if (state !== 'absent') uncertain.add(id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, selected.length) }, () => worker()));
  // A later concurrent read can withdraw an earlier worker's witness (or an
  // initial cache hit). Fence the complete result synchronously before it can
  // become durable request-completion evidence.
  // Absence can admit discovery, so it needs the same final time and revision
  // checks as availability. Never turn a stale sibling into pending work.
  for (const id of protectedIds) {
    if (uncertain.has(id)) continue;
    const positive = confirmed.has(id);
    const target = targetFor(id);
    const saved = cache.get(keyFor(id));
    let current = false;
    try {
      current = saved?.state === (positive ? 'available' : 'absent') &&
        saved.revision === sweep.visited.get(id) && saved.revision === readRevision(target) &&
        (!positive || !isWitnessCurrent || isWitnessCurrent({target,proof:saved.proof,version:saved.witnessVersion})) &&
        currentAt(saved, now());
    } catch { /* Source changes remain uncertainty, never absence. */ }
    if (!current) { confirmed.delete(id); uncertain.add(id); }
  }
  if(!deferred.size)sweeps.delete(scope);
  const availableEpisodeIds = request.episodeIds.filter(id => confirmed.has(id));
  return { verifiedTargets: availableEpisodeIds.length,
    targetCount: request.episodeIds.length, availableEpisodeIds,
    ...(deferred.size ? { pendingEpisodeIds: request.episodeIds.filter(id => deferred.has(id)) } : {}),
    ...(uncertain.size ? { uncertainEpisodeIds: request.episodeIds.filter(id => uncertain.has(id)) } : {}) };
}
