import { readShokoEpisodeFiles } from './shoko-episode-files.mjs';
import { readPlexSectionKeys } from './plex-section-keys.mjs';
import { readPlexItemParts } from './plex-item-parts.mjs';
import { openPlexCardIndex, onlyStorageKeyChanged } from './plex-card-index.mjs';
import { createPlexCardPageWorker, indexPlexCardPage,
  retryOnePlexCard } from './plex-card-page-worker.mjs';
import { observeIndexedTarget } from './observe-indexed-target.mjs';
import { observeFileCandidateTarget, sourceGenerationChanged, verifiedMultipartProof,
  verifyMultipartMetadata, verifyGapBeforeWithdrawal,
  providerEvidenceSuperseded } from './observe-file-candidate-target.mjs';
import { providerRevisionOlder } from './shoko-provider-revision.mjs';
import { readShokoFileCandidate } from './shoko-file-candidate.mjs';
import { readShokoOneFile } from './shoko-one-file.mjs';
import { observePublicTarget } from './observe-public-target.mjs';
import { readPlexGuidCards } from './plex-guid-cards.mjs';
import { openPlexReplacementChecks } from './plex-replacement-checks.mjs';
import { createPlexReplacementObserver } from './plex-replacement-observer.mjs';
import { probeFirstTimePublicSections } from
  './probe-first-time-public-sections.mjs';
import { readPlexLibrarySources } from './plex-library-sources.mjs';
import { localPath, validMount } from './known-card-availability.mjs';
import { probePhysicalCandidate, provePhysicalPlexPart } from './physical-plex-part.mjs';
import { openAvailabilityScope } from './availability-scope.mjs';
import { readBoundedJson, cancelResponseBody } from '../http/bounded-response.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const keyedParts = revision => {
  try {
    return new Set(JSON.parse(revision.identitySignature)[1]
      .filter(part => part[6]).map(part => part[0]));
  } catch { return new Set(); }
};
const changedCard = () => ({ state: 'unknown',
  reason: 'card_changed_during_observation' });
const publicResult = (result, includeProof) => includeProof ||
  result?.state !== 'available' ? result :
  { state: 'available', fileId: result.fileId,
    ...(result.multipart === true ? { multipart: true } : {}) };
const validSections = (sections) => sections &&
  ['episode', 'movie'].every((kind) => Array.isArray(sections[kind]) &&
    sections[kind].length <= 20 && sections[kind].every((id) => validId(id)) &&
    new Set(sections[kind]).size === sections[kind].length) &&
  sections.episode.length + sections.movie.length > 0 &&
  sections.episode.length + sections.movie.length <= 20 &&
  new Set([...sections.episode, ...sections.movie]).size ===
    sections.episode.length + sections.movie.length;

async function withdrawDisprovedMultipart({ target, episode, publicLibraryIds,
  readSavedMultipart, readExactFile, readExactCandidate, readProviderRevision, onMetadataContradiction }) {
  const localEpisode = episode?.state === 'ok' && episode.complete === true &&
    validId(episode.shokoEpisodeId) && validId(episode.shokoSeriesId);
  // The reader confirms the AniDB pair independently before classifying a
  // missing local episode. Only a fresh exact-file contradiction retracts proof.
  const notImported = episode?.state === 'not_imported' && episode.anidbId === target.anidbId &&
    episode.episodeId === target.episodeId;
  if (!localEpisode && !notImported) return;
  const linked = new Map(localEpisode ? episode.files.map(file => [file.fileId,file]) : []);
  const readRange = source => {
    const ranges=source?.coverage?.filter(range=>range.episodeId===target.episodeId);
    return ranges?.length===1 ? ranges[0] : null;
  };
  const exactReads = new Map();
  const omissions = [];
  for (const witness of readSavedMultipart(target)) {
    const { parts } = witness;
    if (!publicLibraryIds.includes(parts[0].libraryId) ||
        (target.fileId !== undefined && !parts.some(part => part.fileId === target.fileId &&
          (target.storageKey === undefined || part.storageKey === target.storageKey)))) continue;
    for (const part of parts) {
      const listed=linked.get(part.fileId);
      const range=readRange(listed);
      const changed=part.splitEpisode && range &&
        (range.start!==part.coverageStart || range.end!==part.coverageEnd);
      if (!changed && (listed || !readExactFile)) continue;
      if (!exactReads.has(part.fileId)) {
        if (exactReads.size >= 8) continue;
        exactReads.set(part.fileId, changed
          ? await readExactCandidate({fileId:part.fileId}) : await readExactFile(part.fileId));
      }
      const exact = exactReads.get(part.fileId);
      let updated;
      if (changed) {
        const confirmed=readRange(exact);
        if (exact?.state!=='candidate' || exact.anidbFileId!==part.anidbFileId ||
            !exact.identities?.some(item=>item.anidbId===target.anidbId && item.episodeId===target.episodeId &&
              item.shokoEpisodeId===episode.shokoEpisodeId && item.shokoSeriesId===episode.shokoSeriesId) ||
            confirmed?.start!==range.start || confirmed?.end!==range.end ||
            providerRevisionOlder(exact.updated,listed.updated)) continue;
        updated=exact.updated;
      } else {
        if (exact?.state !== 'file' || exact.explicitLinks !== true ||
            exact.item.pairs.some(pair => pair.anidbId === target.anidbId && pair.episodeId === target.episodeId)) continue;
        updated=exact.item.updated;
      }
      if (providerRevisionOlder(updated, readProviderRevision?.(part.fileId)) ||
          providerRevisionOlder(updated, part.sourceUpdated)) continue;
      omissions.push({ ...witness, contradicted: [part],
        providerRevisions: [{ fileId: part.fileId, updated }] });
      break;
    }
  }
  // Check all saved Media against one fence before advancing the provider
  // revision for an omitted file that may belong to several Media.
  if (omissions.length) onMetadataContradiction({ omissions });
}

// Isolated read-only composition. It needs explicit public sections and private
// service credentials. Nothing schedules its ticks or exposes it to users yet.
export function createPlexAvailabilityService({ dbPath, shokoBaseUrl,
  shokoApiKey, plexBaseUrl, plexToken, publicSections, shokoMount,
  plexMount, plexMounts, guidProbe = false, sourcePolicy = null,
  fetchImpl = fetch, now = Date.now, enforceScope = false, readSourceRevision, readProviderRevision,
  readFileMutationRevision, readWitnessVersion, hasWitnessMutation, readSavedMultipart,
  hasMultipartWithdrawal, onMetadataContradiction, runReplacementShoko } = {}) {
  if (!validSections(publicSections) ||
      typeof shokoBaseUrl !== 'string' || !shokoBaseUrl ||
      typeof shokoApiKey !== 'string' || !shokoApiKey ||
      typeof plexBaseUrl !== 'string' || !plexBaseUrl ||
      typeof plexToken !== 'string' || !plexToken ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      typeof guidProbe !== 'boolean' || typeof enforceScope !== 'boolean' ||
      (sourcePolicy !== null && (!Array.isArray(sourcePolicy) ||
        sourcePolicy.length < 1 || sourcePolicy.length > 4)) ||
      (guidProbe && publicSections.episode.length + publicSections.movie.length > 4)) {
    throw new TypeError('Invalid Plex availability service');
  }
  const index = openPlexCardIndex(dbPath);
  const scope = enforceScope ? openAvailabilityScope(dbPath) : null;
  const replacementChecks = openPlexReplacementChecks(dbPath);
  let machineId=null;
  let trustedUntil = -1, retryAfter = 0, scopeRead, closed = false, scopeGeneration = null;
  const scopeAbort = new AbortController();
  const isScopeCurrent = () => !closed && (!enforceScope || (now() >= 0 && now() < trustedUntil));
  const readScopeIdentity = async () => {
    const url = new URL('/identity', plexBaseUrl);
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { 'X-Plex-Token': plexToken, Accept: 'application/json' },
      signal: AbortSignal.any([scopeAbort.signal, AbortSignal.timeout(10_000)]) });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      throw new Error('Public identity unavailable');
    }
    const body = await readBoundedJson(response, 100_000);
    const machine = body?.MediaContainer?.machineIdentifier;
    if (typeof machine !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(machine)) {
      throw new Error('Missing Plex server identity');
    }
    return machine;
  };
  const ensureScope = async (authorizeCommit) => {
    let denied = authorizeCommit?.();
    if (denied) return denied;
    if (closed) return { state: 'held', reason: 'public_scope_unverified' };
    if (isScopeCurrent()) return { state: 'ready' };
    if (!scopeRead && now() < retryAfter) {
      return { state: 'held', reason: 'public_scope_unverified' };
    }
    // Share the identity read. Each waiter authorizes its own reconciliation.
    const read = scopeRead ??= { identity: readScopeIdentity(), waiters: 0 };
    read.waiters++;
    try {
      const machine = await read.identity;
      denied = authorizeCommit?.();
      if (denied) return denied;
      if (closed) return { state: 'held', reason: 'public_scope_unverified' };
      if (isScopeCurrent()) return { state: 'ready' };
      const endpoint = (value) => {
        const url = new URL(value);
        return url.origin + url.pathname;
      };
      const reconciled = scope.reconcile({
        serverIdentity: JSON.stringify([machine, endpoint(plexBaseUrl), endpoint(shokoBaseUrl)]),
        episodeLibraryIds: publicSections.episode, movieLibraryIds: publicSections.movie,
        shokoMount, plexMounts: plexMounts ?? (plexMount ? [plexMount] : []), observedMs: now(),
      });
      scopeGeneration = reconciled.generation;
      machineId=machine;
      trustedUntil = now() + 5 * 60_000;
      retryAfter = 0;
      return { state: 'ready' };
    } catch {
      denied = authorizeCommit?.();
      if (denied) return denied;
      trustedUntil = -1;
      retryAfter = now() + 30_000;
      return { state: 'held', reason: 'public_scope_unverified' };
    } finally {
      if (--read.waiters === 0) scopeRead = undefined;
    }
  };
  const sameScope = generation => isScopeCurrent() && generation === scopeGeneration;
  // Each operation receives its own captured generation. Every synchronous
  // index access is fenced, including commits after asynchronous page/card or
  // physical reads; an old server response cannot repopulate the new index.
  const scopedIndex = (generation, authorizeCommit) => Object.fromEntries([
    'getCursor','advanceCursor','recordCard','forgetCard','deferCard','nextRetry',
    'clearRetry','scheduleOldestCardRecheck','lookupCards','lookupCardsByCandidateKey',
    'getCardRevision','getWitnessVersion','splitCandidatesChanged',
  ].filter(name=>typeof index[name]==='function').map(name=>[name,(...args)=>{
    if (authorizeCommit?.()) throw new Error('Account access changed');
    if(!sameScope(generation)) throw new Error('Public scope generation changed');
    return index[name](...args);
  }]));
  const allowed = ({ libraryId, kind }) =>
    ['episode', 'movie'].includes(kind) && publicSections[kind].includes(libraryId);
  const readCard = (input, fetchForOperation = fetchImpl) => readPlexItemParts({
    baseUrl: plexBaseUrl, token: plexToken, ...input, checkFiles: true, fetchImpl: fetchForOperation });
  const observePlexReplacement = createPlexReplacementObserver({ plexBaseUrl, plexToken, shokoBaseUrl,
    shokoApiKey, shokoMount, plexMounts: plexMounts ?? (plexMount ? [plexMount] : []),
    readFileMutationRevision, readCard, fetchImpl, checks: replacementChecks, now, runShoko: runReplacementShoko });
  const addCandidateKeys = async (card, load, { shouldProbe = () => true,
    detectSizeMismatch = false } = {}) => {
    if (card?.state !== 'ok' || !Array.isArray(card.parts) ||
        card.parts.length > 40) return card;
    const mounts = (plexMounts ?? (plexMount ? [plexMount] : []))
      .filter(validMount);
    const backingRoots = validMount(shokoMount)
      ? [shokoMount.localRoot] : [];
    const parts = [];
    for (const part of card.parts) {
      if (!validId(part.size) || !shouldProbe(part)) { parts.push(part); continue; }
      const mapping = mounts.find((mount) => localPath(part.plexPath, mount));
      if (!mapping) { parts.push(part); continue; }
      const filePath = localPath(part.plexPath, mapping);
      let candidate;
      try {
        if (load) load.candidateProbes++;
        candidate = await probePhysicalCandidate({ filePath,
        allowedRoot: mapping.localRoot, backingRoots,
        expectedSize: part.size }); }
      catch { parts.push(part); continue; }
      if (candidate.state === 'candidate') {
        parts.push({ ...part, candidateKey: candidate.candidateKey });
      } else if (detectSizeMismatch && candidate.reason === 'size_mismatch') {
        parts.push({ ...part, physicalSizeMismatch: true });
      } else parts.push(part);
    }
    return { ...card, parts };
  };
  const readCardForIndex = async (input, load, fetchForOperation, options) => {
    if (load) load.exactCardReads++;
    return addCandidateKeys(await readCard(input, fetchForOperation), load, options);
  };
  const beginExactCardRead = (bound, input, exactVersion) => ({
    libraryId: input.libraryId, ratingKey: input.ratingKey, kind: input.expectedType,
    observedMs: now(), expectedRevision: bound.getCardRevision({ ...input, includeLegacy: true }), exactVersion,
  });
  const admitCardChanges = (bound, read, card) => {
    if (read.expectedRevision && card?.state === 'ok' && card.complete === true &&
        card.parts?.length) {
      return bound.recordCard({ ...read, parts: card.parts, changesOnly: true });
    }
    return { state: 'unchanged_card' };
  };
  const readPage = async (input, load) => {
    if (load) load.sectionPages++;
    const page = await readPlexSectionKeys({ baseUrl: plexBaseUrl,
      token: plexToken, ...input, includeCards: true, fetchImpl });
    if (page.state !== 'page') return page;
    const cards = [];
    for (const card of page.cards) {
      cards.push(card === null ? null : await addCandidateKeys(card, load));
    }
    return { ...page, cards };
  };
  const indexReaders = (load) => ({
    readPage: (input) => readPage(input, load),
    readCard: (input) => readCardForIndex(input, load),
  });
  const loadSnapshot = (load, started) => ({ ...load,
    elapsedMs: Math.max(0, Math.ceil(performance.now() - started)) });
  const readShoko = (input, fetchForOperation = fetchImpl) => readShokoEpisodeFiles({
    baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, purpose: 'availability',
    fetchImpl: fetchForOperation });
  const checkSavedMultipart = ({target,episode,publicLibraryIds,sourceFence,fetchForOperation=fetchImpl,
    readExactCandidate,checkOmissions=true}) =>
    sourceFence.onMetadataContradiction && readSavedMultipart
      ? withdrawDisprovedMultipart({target,episode,publicLibraryIds,readSavedMultipart,readExactCandidate,
        onMetadataContradiction:sourceFence.onMetadataContradiction,
        readProviderRevision:fileId=>readProviderRevision?.(fileId)??readSourceRevision?.(fileId)?.updated,
        readExactFile:checkOmissions ? fileId=>readShokoOneFile({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,fileId,
          includeLinkEvidence:true,fetchImpl:fetchForOperation}) : undefined})
      : undefined;
  const startSourceFence = (target, generation, canWithdraw = true, authorizeCommit) => {
    // The episode read can name members that aren't in the local inventory.
    // Capture the watermark before awaiting it, then compare only its witnesses.
    const expectedVersion = readWitnessVersion?.();
    return {
      observationVersion: expectedVersion,
      hasSourceChanged: part => hasWitnessMutation?.(part, expectedVersion, target),
      hasWithdrawalChanged: part => hasMultipartWithdrawal?.(target, part, expectedVersion),
      onMetadataContradiction: canWithdraw && onMetadataContradiction ? contradiction =>
        authorizeCommit?.() ?? (sameScope(generation)
          ? onMetadataContradiction({ target, ...contradiction, expectedVersion })
          : { state: 'held', reason: 'public_scope_unverified' }) : undefined,
    };
  };
  const rereadSplitCards = async ({ result, target, shoko, bound, exactVersion, readExact }) => {
    const expected = result.proof.parts;
    const cards = new Map();
    const reads = expected.map(part => beginExactCardRead(bound, {
      libraryId:part.libraryId, ratingKey:part.ratingKey, expectedType:'episode',
    }, exactVersion));
    for (const [i, read] of reads.entries()) {
      const part = expected[i];
      const card = await readExact({ libraryId:part.libraryId, ratingKey:part.ratingKey,
        expectedType:'episode', checkFiles:true }, part.partId);
      if (['not_found','no_parts'].includes(card?.state)) {
        bound.forgetCard(read);
        return sourceGenerationChanged();
      }
      const changes = admitCardChanges(bound,read,card);
      if (changes.state === 'stale_card') return sourceGenerationChanged();
      if (changes.state === 'recorded_card') read.expectedRevision = bound.getCardRevision(part);
      if (card?.state !== 'ok' || card.complete !== true || !card.parts.some(candidate =>
        candidate.partId === part.partId && candidate.singleMediaId === part.mediaId &&
        candidate.confirmedAccessible === true && candidate.candidateKey === part.storageKey)) return sourceGenerationChanged();
      cards.set(part.ratingKey,card);
    }
    const rechecked = await observePublicTarget({ target, publicLibraryIds:[result.proof.libraryId],
      knownCards:reads, shokoMount, plexMount, plexMounts,
      readShoko:async () => shoko, readPlex:async ({ratingKey}) => cards.get(ratingKey) });
    if (!rechecked.proof?.splitEpisode || JSON.stringify(rechecked.proof.parts) !== JSON.stringify(expected)) {
      return sourceGenerationChanged();
    }
    if (bound.splitCandidatesChanged(expected,exactVersion)) return sourceGenerationChanged();
    const receipts = [];
    for (const read of reads) {
      const saved = bound.recordCard({...read,parts:cards.get(read.ratingKey).parts});
      if (!['recorded_card','unchanged_card'].includes(saved.state)) return sourceGenerationChanged();
      const revision = bound.getCardRevision(read);
      if (!revision) return sourceGenerationChanged();
      receipts.push(revision);
    }
    return {...rechecked,cardRevision:receipts[0],proof:{...rechecked.proof,
      parts:expected.map((part,i)=>({...part,cardObservedMs:receipts[i].observedMs,
        cardSignature:receipts[i].identitySignature}))}};
  };
  const indexProvenGuidCard = async (result, target, shoko, generation, sourceSnapshots,
    mutationSnapshots, { sourceFence, authorizeCommit, fetchForOperation, verifyGap, scalarSourceChanged,
      exactVersion, pendingMove }) => {
    const proof = result?.proof;
    if (result?.state !== 'available' || !validId(proof?.libraryId) ||
        !validId(proof.ratingKey) || !validId(proof.partId) ||
        typeof proof.storageKey !== 'string') return changedCard();
    const kind = publicSections.movie.includes(proof.libraryId)
      ? 'movie' : 'episode';
    let deferredChange;
    try {
      const bound = scopedIndex(generation, authorizeCommit);
      if (proof.splitEpisode) {
        const rechecked = await rereadSplitCards({result,target,shoko,bound,exactVersion,
          readExact:(input,partId) => readCardForIndex(input,undefined,fetchForOperation,{
            detectSizeMismatch:true,shouldProbe:part=>part.partId===partId,
          })});
        if (rechecked.state !== 'available') return rechecked;
        const metadata = await verifyMultipartMetadata({proof:rechecked.proof,episode:shoko,target,
          readSourceRevision,readProviderRevision,sourceSnapshots,readFileMutationRevision,mutationSnapshots,...sourceFence,
          readFileCandidate:input=>readShokoFileCandidate({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,...input,fetchImpl:fetchForOperation})});
        if (metadata.state !== 'verified') return metadata;
        const denied = authorizeCommit?.();
        if (denied) return denied;
        if (!sameScope(generation) || bound.splitCandidatesChanged(rechecked.proof.parts,exactVersion) ||
            providerEvidenceSuperseded(metadata.providerRevisions,readProviderRevision) ||
            rechecked.proof.parts.some(part=>sourceFence.hasSourceChanged(part)||sourceFence.hasWithdrawalChanged(part))) {
          return sourceGenerationChanged();
        }
        return {...rechecked,proof:verifiedMultipartProof(rechecked.proof,sourceFence.observationVersion,metadata.providerRevisions),
          sourceRevisions:metadata.sourceRevisions};
      }
      const input = { libraryId: proof.libraryId, ratingKey: proof.ratingKey, expectedType: kind };
      const read = beginExactCardRead(bound, input, exactVersion);
      const card = await readCardForIndex(input, undefined, fetchForOperation, { detectSizeMismatch: true });
      // A storage relocation changes the physical key. The first observation
      // has already bound this exact Shoko file and Plex part to the new key.
      // Finish the normal independent reread before committing a key change.
      // A movie can be published as a single Shoko episode. Only that
      // exact episode card can retain a witness, never a TMDB movie card.
      const scalar = kind==='episode' && (target.kind==='series' || Boolean(pendingMove)) && !result.multipart &&
        !proof.presentation && card?.complete && card.parts?.length===1 &&
        card.parts[0].partId===proof.partId && card.parts[0].candidateKey===proof.storageKey &&
        card.parts[0].itemGuid==='tv.plex.agents.custom.shoko://episode/e'+shoko?.shokoEpisodeId &&
        card.parts[0].showGuid==='tv.plex.agents.custom.shoko://show/'+shoko?.shokoSeriesId;
      const matchingMove=!pendingMove?.key || (read.expectedRevision?.identitySignature===pendingMove.signature &&
        card?.parts?.length===1 && onlyStorageKeyChanged(pendingMove.signature,card.parts[0]));
      if (scalar) deferredChange=()=>admitCardChanges(bound,read,card);
      else {
        const changes = admitCardChanges(bound, read, card);
        if (changes.state === 'stale_card') return changedCard();
        if (changes.state === 'recorded_card') read.expectedRevision = bound.getCardRevision(proof);
      }
      if (!matchingMove) return changedCard();
      if (card?.state !== 'ok' || card.complete !== true ||
          !card.parts.some((part) => part.partId === proof.partId &&
            part.candidateKey === proof.storageKey)) return changedCard();
      const rechecked = await observePublicTarget({ target,
        publicLibraryIds: [proof.libraryId],
        knownCards: [{ libraryId: proof.libraryId,
          ratingKey: proof.ratingKey, kind }],
        shokoMount, plexMount, plexMounts,
        readShoko: shoko ? async () => shoko : input => readShoko(input, fetchForOperation),
        readPlex: async () => card,
        onMetadataContradiction: verifyGap });
      if (rechecked.reason === 'source_generation_changed') return sourceGenerationChanged();
      if (rechecked.state !== 'available' ||
          rechecked.proof?.presentation !== proof.presentation ||
          rechecked.proof?.fileId !== proof.fileId ||
          rechecked.proof?.partId !== proof.partId ||
          rechecked.proof?.storageKey !== proof.storageKey ||
          (result.multipart && JSON.stringify(rechecked.proof?.parts) !== JSON.stringify(proof.parts))) return changedCard();
      let metadata;
      if(result.multipart){
        const episode = shoko ?? await readShoko(target, fetchForOperation);
        metadata=await verifyMultipartMetadata({proof:rechecked.proof,episode,target,
          readSourceRevision, readProviderRevision, sourceSnapshots, readFileMutationRevision, mutationSnapshots, ...sourceFence,
          readFileCandidate: input => readShokoFileCandidate({ baseUrl: shokoBaseUrl,
            apiKey: shokoApiKey, ...input, fetchImpl: fetchForOperation }) });
        if(metadata.state!=='verified')return metadata;
        if (providerEvidenceSuperseded(metadata.providerRevisions, readProviderRevision) ||
            sourceFence.hasWithdrawalChanged(rechecked.proof.parts[0]) ||
            rechecked.proof.parts.some(sourceFence.hasSourceChanged)) return sourceGenerationChanged();
      }
      const denied = authorizeCommit?.();
      if (denied) return denied;
      if(!sameScope(generation)) return changedCard();
      if (!result.multipart && scalarSourceChanged(rechecked.proof)) return sourceGenerationChanged();
      const saved=bound.recordCard({ ...read, parts: card.parts,
        ...(scalar && !rechecked.proof.presentation ? {revalidated:{
          ...rechecked.proof,anidbId:target.anidbId,episodeId:target.episodeId}} : {}) });
      deferredChange=null;
      if(!['recorded_card','unchanged_card'].includes(saved.state))return changedCard();
      const cardRevision = bound.getCardRevision({ libraryId: proof.libraryId,
        ratingKey: proof.ratingKey });
      return cardRevision ? { ...result, cardRevision,
        ...(result.multipart ? { proof: verifiedMultipartProof(result.proof,
          sourceFence.observationVersion, metadata.providerRevisions) } : {}),
        ...(metadata?.sourceRevisions?{sourceRevisions:metadata.sourceRevisions}:{}) } : changedCard();
    } catch { return changedCard(); }
    finally {
      // A failed or superseded reread cannot vouch for a replacement.
      if(deferredChange)try{deferredChange()}catch{/* Scope and generation fences still apply. */}
    }
  };
  return {
    playbackServer:()=>isScopeCurrent()?machineId:null,
    ensureScope,
    isScopeCurrent,
    getScopeGeneration:()=>isScopeCurrent() ? scopeGeneration : null,
    // Internal file-centric path: the caller must obtain this candidate from
    // a fresh Shoko file read. The exact Plex card and physical part are still
    // rechecked before returning proof.
    async observeFileCandidate({ candidate, target, budget, guidFirst = false, readSourceRevision: readCandidateSource } = {}) {
      if ((await ensureScope()).state !== 'ready') return {state:'busy',reason:'public_scope_unverified'};
      const generation=scopeGeneration;
      if (validId(candidate?.fileId) &&
          (providerRevisionOlder(candidate.updated, readProviderRevision?.(candidate.fileId) ??
              readSourceRevision?.(candidate.fileId)?.updated) ||
            (readCandidateSource && !readCandidateSource(candidate.fileId)))) return sourceGenerationChanged();
      const shared = budget ?? { cardReads: 0, physicalProbes: 0 };
      if (!Number.isSafeInteger(shared.cardReads) || shared.cardReads < 0 ||
          shared.cardReads > 10 ||
          !Number.isSafeInteger(shared.physicalProbes) ||
          shared.physicalProbes < 0 || shared.physicalProbes > 64 ||
          (shared.episodeReads !== undefined && (!Number.isSafeInteger(shared.episodeReads) ||
            shared.episodeReads < 0 || shared.episodeReads > 2)) ||
          (shared.splitCardReads !== undefined && (!Number.isSafeInteger(shared.splitCardReads) ||
            shared.splitCardReads < 0 || shared.splitCardReads > 8)) ||
          (shared.sourceReads !== undefined && (!Number.isSafeInteger(shared.sourceReads) ||
            shared.sourceReads < 0 || shared.sourceReads > 8)) ||
          (shared.gapSourceReads !== undefined && (!Number.isSafeInteger(shared.gapSourceReads) ||
            shared.gapSourceReads < 0 || shared.gapSourceReads > 8))) {
        throw new TypeError('Invalid file availability read budget');
      }
      if (shared.cardReads === 10 || shared.physicalProbes === 64) {
        return { state: 'unknown', reason: 'read_budget_exhausted' };
      }
      const probeBudgeted = (input) => {
        if (shared.physicalProbes >= 64) {
          throw new Error('Physical probe budget exhausted');
        }
        shared.physicalProbes++;
        return probePhysicalCandidate(input);
      };
      const publicLibraryIds = target?.kind === 'movie'
        ? [...publicSections.episode, ...publicSections.movie]
        : publicSections.episode;
      const readBudgetedFile = counter => input => {
        if ((shared[counter] ?? 0) >= 8) return { state: 'unknown', reason: 'read_budget_exhausted' };
        shared[counter] = (shared[counter] ?? 0) + 1;
        return readShokoFileCandidate({ baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, fetchImpl });
      };
      try {
        const bound = scopedIndex(generation);
        const exactVersion = bound.getWitnessVersion();
        const sourceFence=startSourceFence(target,generation);
        const readBudgetedCard=async input=>{
          if (shared.cardReads>=10) throw new Error('Card read budget exhausted');
          shared.cardReads++;
          const read=beginExactCardRead(bound,input,exactVersion);
          const card=await readCard(input);
          const saved=admitCardChanges(bound,read,card);
          if (saved.state==='stale_card') throw new Error('Card revision changed while reading');
          return card;
        };
        const observe = () => observeFileCandidateTarget({ candidate, target,
          rereadSplit:({result,episode,splitTarget}) => {
            // Discovery retains its ten-card limit. Allow up to eight separate
            // exact confirmations across this worker turn for split proofs.
            if ((shared.splitCardReads ?? 0) + result.proof.parts.length > 8) {
              return {state:'unknown',reason:'read_budget_exhausted'};
            }
            return rereadSplitCards({result,target:splitTarget,shoko:episode,bound,exactVersion,
              readExact:async(input,partId)=>{
                shared.splitCardReads=(shared.splitCardReads ?? 0)+1;
                return addCandidateKeys(await readCard(input),undefined,{
                  detectSizeMismatch:true,shouldProbe:part=>part.partId===partId,
                });
              }});
          },
          publicLibraryIds, cardIndex: bound, readPlex: readBudgetedCard,
          probeImpl: probeBudgeted, shokoMount, plexMount, plexMounts, now,
          readSourceRevision: readCandidateSource ?? readSourceRevision, readProviderRevision, readFileMutationRevision,
          ...sourceFence,
          readFileCandidate: readBudgetedFile('sourceReads'),
          // A competing gap must not spend the selected proof's read budget.
          readGapCandidate: readBudgetedFile('gapSourceReads'),
          readShoko: async input => {
            if ((shared.episodeReads ?? 0) >= 2) return { state: 'unknown', reason: 'read_budget_exhausted' };
            shared.episodeReads = (shared.episodeReads ?? 0) + 1;
            const episode=await readShoko(input);
            await checkSavedMultipart({target,episode,publicLibraryIds,sourceFence,
              readExactCandidate:readBudgetedFile('gapSourceReads'),checkOmissions:false});
            return episode;
          } });
        const targeted = guidProbe && budget && target?.kind === 'series' &&
          candidate?.state === 'candidate' && publicSections.episode.length;
        const identity = targeted && candidate.identities?.find(pair => pair.anidbId === target.anidbId &&
          pair.episodeId === target.episodeId);
        const first = guidFirst && validId(identity?.shokoEpisodeId);
        let result = first ? {state:'unknown'} : await observe();
        // Reassociated media often keeps its original addedAt. Use one exact
        // GUID per background turn, never a negative library inference.
        if (validId(identity?.shokoEpisodeId) && result.state === 'unknown' &&
            !['source_generation_changed','read_budget_exhausted'].includes(result.reason)) {
          if (shared.guidLookups || shared.cardReads >= 7 || shared.physicalProbes >= 63) {
            return {state:'unknown',reason:'guid_deferred'};
          }
          shared.guidLookups = 1;
          const guid = 'tv.plex.agents.custom.shoko://episode/e' + identity.shokoEpisodeId;
          let indexed = false, incomplete = false;
          for (const libraryId of publicSections.episode) {
            if (shared.cardReads >= 8) { incomplete = true; break; }
            shared.cardReads++;
            const found = await readPlexGuidCards({baseUrl:plexBaseUrl,token:plexToken,
              libraryId,kind:'episode',guid,fetchImpl});
            if (found.state !== 'cards' || !found.complete) { incomplete = true; break; }
            for (const {ratingKey} of found.cards) {
              if (shared.cardReads >= 8 || shared.physicalProbes >= 63) { incomplete = true; break; }
              const input = {libraryId,ratingKey,expectedType:'episode'};
              const read = beginExactCardRead(bound,input,exactVersion);
              // The same rating key may now point at a different size.
              // recordCard compares this captured revision and witness fence.
              shared.cardReads++;
              const card = await readCardForIndex(input,undefined,fetchImpl,{
                shouldProbe: part => {
                  if (part.size !== candidate.size || shared.physicalProbes >= 63) return false;
                  shared.physicalProbes++;
                  return true;
                }});
              if (card.state !== 'ok' || !card.complete) { incomplete = true; continue; }
              if (!card.parts.some(part =>
                  part.itemGuid === guid && part.candidateKey && part.size === candidate.size)) continue;
              if (!sameScope(generation)) return changedCard();
              const saved = bound.recordCard({...read,parts:card.parts});
              if (saved.state === 'stale_card') return changedCard();
              if (saved.state === 'recorded_card') indexed = true;
            }
          }
          // Only the normal verifier can grant a proof. It rereads the card.
          if (indexed || first) result = await observe();
          if (incomplete && result.state !== 'available') return {state:'unknown',reason:'observer_incomplete'};
        }
        if (result.proof?.splitEpisode && bound.splitCandidatesChanged(result.proof.parts,exactVersion)) {
          return sourceGenerationChanged();
        }
        return sameScope(generation)?result:changedCard();
      }catch {return changedCard();}
    },
    async probeFirstTimeSections({ kind } = {}) {
      if ((await ensureScope()).state !== 'ready') return {state:'busy',reason:'public_scope_unverified'};
      const generation=scopeGeneration;
      const result=await probeFirstTimePublicSections({ kind, publicSections,
        readPage: (input) => readPlexSectionKeys({
          baseUrl: plexBaseUrl, token: plexToken, ...input, fetchImpl }),
        ...(sourcePolicy === null ? {} : {
          expectedSources: sourcePolicy,
          readSources: ({ libraryIds }) => readPlexLibrarySources({
            baseUrl: plexBaseUrl, token: plexToken, libraryIds, fetchImpl }),
        }),
      });
      return sameScope(generation)?result:changedCard();
    },
    async readReplacementRoster(identity, nominateFiles, { sweep = 1, importFingerprint, expectedCohort } = {}) {
      const sections = publicSections.episode;
      if (!sections.length || publicSections.movie.length || !sections.every(libraryId => sourcePolicy?.some(policy =>
        policy.libraryId === libraryId && policy.type === 'show' &&
        policy.agent === 'tv.plex.agents.custom.shoko'))) return { state: 'unavailable' };
      const scopeResult = await this.probeFirstTimeSections({ kind: 'series' });
      if (scopeResult.state !== 'healthy_unconfirmed' || !scopeResult.sourceVerified) {
        return { state: 'unavailable' };
      }
      const generation = scopeGeneration;
      return observePlexReplacement({ identity, sections, generation,
        isCurrent: () => sameScope(generation), nominateFiles, sweep, importFingerprint, expectedCohort });
    },
    async tick({ libraryId, kind, includeLoad = false }) {
      const verified=await ensureScope();
      if (verified.state !== 'ready') return verified;
      const generation=scopeGeneration,bound=scopedIndex(generation);
      if (!allowed({ libraryId, kind })) {
        return { state: 'held', reason: 'library_not_allowed' };
      }
      const started = performance.now();
      const load = { sectionPages: 0, exactCardReads: 0,
        candidateProbes: 0 };
      const readers = indexReaders(load);
      const worker = createPlexCardPageWorker({ libraryId, kind, index:bound, now,
        ...readers });
      let page;
      try {page=await worker.tick();}catch {return changedCard();}
      if(!sameScope(generation))return changedCard();
      // A changing addedAt page can invalidate every full sweep. Recheck one
      // older indexed card directly instead of treating a page omission as
      // proof of removal; the existing retry worker enforces the read cap.
      bound.scheduleOldestCardRecheck({ libraryId, kind, nowMs: now() });
      let retry;
      try {retry = await retryOnePlexCard({ libraryId, kind, index:bound, now,
        readCard: readers.readCard });}catch{return changedCard();}
      if(!sameScope(generation))return changedCard();
      const result = retry.state === 'no_due_retry' ? page :
        { ...page, retry: retry.state };
      return includeLoad ? { ...result, load: loadSnapshot(load, started) } :
        result;
    },
    async scanRecent({ libraryId, kind, offset = 0, updated = false, includeLoad = false }) {
      const verified=await ensureScope();
      if (verified.state !== 'ready') return verified;
      const generation=scopeGeneration;
      if (!allowed({ libraryId, kind }) || ![0, 5, 10].includes(offset)) {
        return { state: 'held', reason: 'library_not_allowed' };
      }
      const started = performance.now();
      const load = { sectionPages: 0, exactCardReads: 0,
        candidateProbes: 0 };
      let result;
      try {result=await indexPlexCardPage({ libraryId, kind, offset,
        index:scopedIndex(generation), now, ...indexReaders(load),
        readPage: input => readPage({ ...input, updated }, load) });}
      catch{return changedCard();}
      if(!sameScope(generation))return changedCard();
      return includeLoad ? { ...result, load: loadSnapshot(load, started) } :
        result;
    },
    // observedShoko is supplied only by the internal presence probe, after its
    // own Shoko read. Never accept this value from a client request body.
    async observeTarget(target, observedShoko, { includeProof = false, authorizeCommit } = {}) {
      const scopeResult = await ensureScope(authorizeCommit);
      let denied = authorizeCommit?.();
      if (denied) return denied;
      if (scopeResult.state !== 'ready') return {state:'busy',reason:'public_scope_unverified'};
      const generation=scopeGeneration;
      if (!validId(target?.anidbId) || !validId(target.episodeId) ||
          !['series', 'movie'].includes(target.kind)) {
        throw new TypeError('Invalid availability target');
      }
      const publicLibraryIds = target.kind === 'movie'
        ? [...publicSections.episode, ...publicSections.movie]
        : publicSections.episode;
      if (publicLibraryIds.length === 0) {
        return { state: 'unknown', reason: 'public_library_unconfigured' };
      }
      // A supplied episode snapshot was read by another operation, so it
      // cannot authorize a withdrawal under this operation's later fence.
      const sourceFence = startSourceFence(target, generation, !observedShoko, authorizeCommit);
      const fetchForOperation = authorizeCommit ? (url, options) => {
        if (authorizeCommit()) throw new Error('Account access changed');
        return fetchImpl(url, options);
      } : fetchImpl;
      const bound = scopedIndex(generation, authorizeCommit);
      // All exact reads in this observation share the same fence. A second
      // read must not undo a Part change accepted while the first was pending.
      const exactVersion = bound.getWitnessVersion();
      let partRecheckBudget = 64;
      const keylessCards = new Map();
      const cardKey = ({ libraryId, ratingKey }) => `${libraryId}:${ratingKey}`;
      const readTargetCard = async (input, pending) => {
        if (observedShoko) return readCard(input, fetchForOperation);
        const read = beginExactCardRead(bound, input, exactVersion);
        const card = await readCard(input, fetchForOperation);
        if (read.expectedRevision && card?.state === 'ok' && card.complete === true &&
            sameScope(generation) && !authorizeCommit?.()) {
          const keyed = keyedParts(read.expectedRevision);
          const checked = await addCandidateKeys(card, undefined, {
            detectSizeMismatch: true,
            shouldProbe: part => {
              if (!keyed.has(part.partId) || partRecheckBudget < 1) return false;
              partRecheckBudget--;
              return true;
            },
          });
          // For a single exact GUID, let the independent reread below
          // adjudicate a storage-only change. Flush on every failed exit.
          if (pending && checked.parts.length===1 && !checked.parts[0].inaccessible &&
              !checked.parts[0].physicalSizeMismatch && checked.parts[0].partCount==null &&
              onlyStorageKeyChanged(read.expectedRevision.identitySignature,checked.parts[0])) {
            pending.flush=()=>admitCardChanges(bound,read,checked);
            pending.key=checked.parts[0].candidateKey;
            pending.signature=read.expectedRevision.identitySignature;
            return card;
          }
          const saved = admitCardChanges(bound, read, checked);
          if (saved.state === 'recorded_card') read.expectedRevision = bound.getCardRevision(input);
          if (saved.state !== 'stale_card' && checked.parts.some(part => !keyed.has(part.partId))) {
            keylessCards.set(cardKey(input), { read, parts: checked.parts, keyed });
          }
        }
        return card;
      };
      const anchorScalarPart = result => {
        const proof = result.proof;
        const card = proof && keylessCards.get(cardKey(proof));
        if (!card || card.keyed.has(proof.partId)) return result;
        // The exact observer already confirmed this Part's physical key.
        // Persist that key under the same receipt before its proof can be
        // cached, without probing other keyless Parts.
        const parts = card.parts.map(part => part.partId === proof.partId
          ? { ...part, candidateKey: proof.storageKey } : part);
        try {
          const saved = bound.recordCard({ ...card.read, parts });
          return ['recorded_card', 'unchanged_card'].includes(saved.state)
            ? { ...result, cardRevision: bound.getCardRevision(proof) } : result;
        } catch { return changedCard(); }
      };
      let shoko = observedShoko, sourceSnapshots, mutationSnapshots;
      const gapReads = new Map();
      const verifyGap = sourceFence.onMetadataContradiction && (gap =>
        verifyGapBeforeWithdrawal({ ...sourceFence, target, readSourceRevision, readProviderRevision,
          sourceSnapshots, readFileMutationRevision, mutationSnapshots,
          readFileCandidate: ({ fileId }) => {
            if (!gapReads.has(fileId)) {
              if (gapReads.size >= 8) return { state: 'unknown', reason: 'read_budget_exhausted' };
              gapReads.set(fileId, readShokoFileCandidate({ baseUrl: shokoBaseUrl,
                apiKey: shokoApiKey, fileId, fetchImpl: fetchForOperation }));
            }
            return gapReads.get(fileId);
          } })(gap));
      const scalarSourceChanged = proof => proof && (sourceFence.hasSourceChanged(proof) ||
        providerRevisionOlder(shoko?.files?.find(file => file.fileId === proof.fileId)?.updated,
          readProviderRevision?.(proof.fileId) ?? readSourceRevision?.(proof.fileId)?.updated));
      const observation = { sourceFence, authorizeCommit, fetchForOperation, verifyGap, scalarSourceChanged,
        exactVersion };
      const snapshotShoko = episode => {
        if(!sourceSnapshots && episode?.state==='ok' && Array.isArray(episode.files)) {
          if(readFileMutationRevision)mutationSnapshots=new Map(episode.files.map(file=>[file.fileId,readFileMutationRevision(file.fileId)]));
          sourceSnapshots=new Map(episode.files.map(file=>{
            const source=readSourceRevision?.(file.fileId);
            return [file.fileId,source?{updated:source.updated,observedMs:source.observedMs}:null];
          }));
        }
        return episode;
      };
      if(shoko)snapshotShoko(shoko);
      const readObservedShoko=async input=>{
        if (!shoko) {
          shoko = snapshotShoko(await readShoko(input, fetchForOperation));
          await checkSavedMultipart({target,episode:shoko,publicLibraryIds,sourceFence,fetchForOperation,
            readExactCandidate:input=>readShokoFileCandidate({baseUrl:shokoBaseUrl,
              apiKey:shokoApiKey,...input,fetchImpl:fetchForOperation})});
        }
        return shoko;
      };
      let discoveryIncomplete=false;
      if (guidProbe) {
        if (!shoko) {
          try { shoko = await readObservedShoko(target); }
          catch { return { state: 'unknown', reason: 'observer_incomplete' }; }
        }
        if (shoko?.state === 'ok' && validId(shoko.shokoEpisodeId) &&
            validId(shoko.shokoSeriesId)) {
          const lookups = publicSections.episode.map((libraryId) => ({
            libraryId, kind: 'episode',
            guid: `tv.plex.agents.custom.shoko://episode/e${shoko.shokoEpisodeId}` }));
          if (target.kind === 'movie' && shoko.tmdbMovieIds?.length === 1 &&
              validId(shoko.tmdbMovieIds[0])) {
            lookups.push(...publicSections.movie.map((libraryId) => ({
              libraryId, kind: 'movie', guid: `tmdb://${shoko.tmdbMovieIds[0]}` })));
          }
          const cards = [];
          for (const lookup of lookups) {
            const found = await readPlexGuidCards({ baseUrl: plexBaseUrl,
              token: plexToken, ...lookup, fetchImpl: fetchForOperation });
            if (found.state !== 'cards' || found.complete !== true) {discoveryIncomplete=true;break;}
            cards.push(...found.cards);
            if (cards.length > 10) return { state: 'unknown',
              reason: 'card_discovery_incomplete' };
          }
          if (cards.length > 0) {
            const pending=includeProof && cards.length===1 && cards[0].kind==='episode' &&
              (target.kind==='series' || !discoveryIncomplete) ? {} : null;
            try {
              const result = await observePublicTarget({ target, publicLibraryIds,
                knownCards: cards, shokoMount, plexMount, plexMounts,
                readShoko: async () => shoko, readPlex: input=>readTargetCard(input,pending), onMetadataContradiction: verifyGap });
              denied = authorizeCommit?.();
              if (denied) return denied;
              if (result.reason === 'source_generation_changed') return sourceGenerationChanged();
              if (result.state === 'available' && !result.proof?.splitEpisode) {
                if(!sameScope(generation))return changedCard();
                if (!result.multipart && scalarSourceChanged(result.proof)) return sourceGenerationChanged();
                if(pending?.key && pending.key!==result.proof.storageKey)return changedCard();
                const verified=includeProof || result.multipart === true
                  ? await indexProvenGuidCard(result, target, shoko, generation,
                    sourceSnapshots, mutationSnapshots, {...observation,pendingMove:pending}) : result;
                if(pending && verified.state==='available')pending.flush=null;
                return publicResult(verified,includeProof);
              }
              if(result.reason==='observer_incomplete')discoveryIncomplete=true;
            } finally {
              if(pending?.flush && sameScope(generation) && !authorizeCommit?.())pending.flush();
            }
          }
        }
      }
      let result;
      try {result = await observeIndexedTarget({ target, publicLibraryIds,
        includeProof: true,
        cardIndex: bound, shokoMount, plexMount, plexMounts,
        readShoko: readObservedShoko,
        readPlex: readTargetCard, onMetadataContradiction: verifyGap });}catch{return changedCard();}
      denied = authorizeCommit?.();
      if (denied) return denied;
      if(!sameScope(generation))return changedCard();
      if (result.reason === 'source_generation_changed') return sourceGenerationChanged();
      if (result.state === 'available' && !result.multipart && scalarSourceChanged(result.proof)) {
        return sourceGenerationChanged();
      }
      if(result.state!=='available' && discoveryIncomplete)return {state:'unknown',reason:'observer_incomplete'};
      if (result.state === 'available' && !result.multipart) result = anchorScalarPart(result);
      return publicResult(result.multipart === true
        ? await indexProvenGuidCard(result, target, shoko, generation,
          sourceSnapshots, mutationSnapshots, observation) : result, includeProof);
    },
    close() { closed=true; scopeAbort.abort(); index.close(); replacementChecks.close(); scope?.close(); },
  };
}
