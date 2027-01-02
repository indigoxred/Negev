import { titledCaption } from './titled-episode.mjs';
import { fractionalEpisode } from '../web/public/release-choice-fields.mjs';
import { outsideQualityProfile, allowsRegistrySingleCaption, contractedCaption, streamedCaption } from './selected-file-evidence.mjs';
import { reusedRegistration } from '../identity/anidb-correspondence.mjs';
import {enumeratedEpisodes} from '../web/public/release-choice-fields.mjs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';

const relatedGuardRevision = 'trusted-title-season-v11-captioned-partition';
const packBudgetRevision = 'completed-pack-capacity-v2';
const titleIdentityRevision = ({request,candidate}) => request.kind==='series' &&
  !request.monitorFuture && request.episodeIds.length>1 && contractedCaption(candidate.title)
    ? (streamedCaption(candidate.title) ? 'regular-subtitle-v1' : 'registered-subtitle-v1')
    : 'literal-season-title-v10-named-marker';
const titleEvidenceRevision = 14;
const previewIdentityRevision = 'absolute-scope-v3-pinned-single';
const packSubsetRevision = 'trusted-special-directory-v7-tagged-title';
// Revisit only holds whose caption supports a newer single-file check.
function subsetRevision({request,candidate}, result) {
  if (result.reason!=='ambiguous_or_unrequested_video' || request.kind!=='series' ||
      request.monitorFuture || request.episodeIds.length<=1) return packSubsetRevision;
  if (titledCaption(candidate.title)) return 'titled-episode-v1';
  return allowsRegistrySingleCaption(candidate.title) ? 'named-single-registration-v1' : packSubsetRevision;
}
const manifestPolicyRevision = 'excluded-flac-soundtrack-v1';
const mappingContextRevision = 5;
// Only revisit prior title rejections that can describe two labelled works.
const numberedLabel=(candidate,result)=>result.state==='held' &&
  ['related_installment_mismatch','release_title_mismatch','ambiguous_or_unrequested_video',
   'targeted_result_wrong_episode','file_wrong_identity','shoko_preview_wrong_identity'].includes(result.reason) &&
  /(?:\bS0?[12]E|\bE(?:p(?:isode)?)?[ ._-]*|[ ._-])\d{1,4}(?:v\d+)?(?:$|[ .\[-])/i.test(candidate.title);
const courLabel=(candidate,result)=>result.state==='held' &&
  ['release_title_mismatch','related_installment_mismatch','offline_lookup_inconclusive'].includes(result.reason) &&
  /\b(?:part|cour)[ ._-]*0?[1-4]\b|[1-4](?:st|nd|rd|th)[ ._-]+(?:part|cour)\b|s\d{1,2}[ ._-]*e\d/i.test(candidate.title);
const compoundLabel = (candidate,result) => result.state==='held' &&
  ['release_title_mismatch','related_installment_mismatch'].includes(result.reason) &&
  /\([\p{L} ]+ (?:and|&) [\p{L} ]+\)/iu.test(candidate.title);
const deterministic = new Set(['release_title_mismatch', 'shoko_preview_wrong_identity', 'file_wrong_identity',
  'targeted_result_wrong_episode', 'shoko_video_format_unsupported',
  'related_installment_mismatch', 'invalid_metainfo', 'unsafe_torrent_path',
  'unsafe_file_type', 'duplicate_episode', 'ambiguous_episode_numbering']);
for (const reason of ['ambiguous_catalogue_number','ambiguous_movie_scope',
  'ambiguous_or_unrequested_video','ambiguous_pack_numbering','no_requested_video',
  'unsafe_or_unselected_file','video_budget_exceeded','conflicting_file_views',
  'invalid_piece_list','unsupported_torrent_version']) deterministic.add(reason);
const fields = ['state', 'reason', 'requestId', 'anidbId', 'searchQuery', 'identityTitle','catalogueCaption',
  'torrentHash', 'shokoPreview', 'shokoPreviewConflict', 'correspondence', 'version', 'totalBytes',
  'episodeIds', 'completeSeason', 'files', 'mappingFiles', 'seasonPartition', 'packOwnedEpisodeIds', 'bonusFiles', 'skippedBonuses', 'subtitles', 'filesToExclude', 'registeredInAniDb', 'downloadStarted'];

// Hash only local evidence already consulted for this title. A title dump
// refresh or reciprocal-link change need not emit a hydration notification.
export function candidateTitleContext(id,aliases,related,releaseQueries,catalogueTitle){
  if(related?.state!=='related_titles'||related.anidbId!==id||!Array.isArray(aliases))return;
  try{
    const names=aid=>[...(releaseQueries.aliases?.(aid)??[])].sort();
    const direct=related.items.map(r=>[r.anidbId,r.relation,r.title,r.aliases??[],names(r.anidbId)]);
    const indirect=(related.indirectInstallments??[]).map(r=>[r.anidbId,r.title,names(r.anidbId)]);
    const byId=(a,b)=>a[0]-b[0];
    return createHash('sha256').update(JSON.stringify([id,aliases,names(id),
      direct.sort(byId),indirect.sort(byId),catalogueTitle])).digest('hex');
  }catch{return;}
}
const keyFor = ({ request, candidate }) => createHash('sha256').update(JSON.stringify([
  'candidate-check-v4-bonuses', request.id, request.anidbId, request.kind,
  [...request.episodeIds].sort((a, b) => a - b), candidate.indexerId,
  request.title, candidate.guid, candidate.title, candidate.size,
  candidate.sourceQuery, candidate.targetEpisodeId, ...(candidate.siblingEpisodeId?[['sibling',candidate.siblingEpisodeId]]:[]),
  ...(candidate.infoHash ? [candidate.infoHash] : []),
  ...(candidate.v1Checks ? [['v1-checks',candidate.v1Checks]] : []),
  ...(request.linkedExtraWork ? [request.packOwnedEpisodeIds ?? []] : []),
  ...(candidate.broadSourceQuery === undefined ? [] : [candidate.broadSourceQuery]),
])).digest('hex');

// Private bounded memo of read-only checks, never a dispatch authorization.
// No raw GUID, download URL, credential or torrent bytes are persisted.
// Persist only structured release coordinates. No raw title, URL or provider payload.
export function inspectionCoordinates(title){
  const s=typeof title==='string'?title.slice(0,500).normalize('NFKC').replace(/^\s*\[[^\]]+\]/,''):'';
  const read=re=>Number(re.exec(s)?.[1]??0);
  // In "2nd Season - 09" the spaced dash introduces an episode. Never
  // consume that separator as part of the season token.
  const season=read(/\b(?:s|season(?!\s+-\s+)[ ._-]*)(\d{1,2})(?=e\d|$|[^a-z0-9])/i)
    ||read(/\b(\d{1,2})(?:st|nd|rd|th)[ ._-]+season\b/i);
  return [read(/\b((?:19|20)\d{2})\b/),season,
    read(/(\d)[ ._-]*(?:cour\b|クール)/i)||read(/\bcour[ ._-]*(\d)\b/i),
    read(/(?:\bepisode[ ._-]*|\be|(?<=\bs\d{1,2})e| - )(\d{1,4})(?=v\d{1,2}\b|$|[^a-z0-9])/i)];
}
export function openCandidateCheckCache(dbPath, { now = Date.now } = {}) {
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_candidate_checks (
    cache_key TEXT PRIMARY KEY, anidb_id INTEGER NOT NULL,
    targets_json TEXT NOT NULL, result_json TEXT NOT NULL,
    checked_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL
  ) STRICT`);
  // Shared provider deadlines have no title or request owner. Keep them
  // outside candidate invalidation, receipt pruning and selection authority.
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_listing_cooldowns (
    scope_key TEXT PRIMARY KEY CHECK(length(scope_key)=64),
    status INTEGER NOT NULL CHECK(status IN (429,503)),
    until_ms INTEGER NOT NULL CHECK(until_ms>0)
  ) STRICT`);
  const deadline=db.prepare('SELECT status,until_ms AS untilMs FROM acquisition_listing_cooldowns WHERE scope_key=? AND until_ms>?');
  const extend=db.prepare(`INSERT INTO acquisition_listing_cooldowns VALUES (?,?,?)
    ON CONFLICT(scope_key) DO UPDATE SET status=excluded.status,until_ms=excluded.until_ms
    WHERE excluded.until_ms>acquisition_listing_cooldowns.until_ms`);
  const expired=db.prepare('DELETE FROM acquisition_listing_cooldowns WHERE until_ms<=?');
  const scopeKey=scope=>createHash('sha256').update(scope).digest('hex');
  const get = db.prepare('SELECT result_json,checked_ms FROM acquisition_candidate_checks WHERE cache_key=? AND expires_ms>?');
  const put = db.prepare(`INSERT INTO acquisition_candidate_checks VALUES (?,?,?,?,?,?)
    ON CONFLICT(cache_key) DO UPDATE SET result_json=excluded.result_json,
    checked_ms=excluded.checked_ms,expires_ms=excluded.expires_ms`);
  const prune = db.prepare(`DELETE FROM acquisition_candidate_checks WHERE cache_key IN
    (SELECT cache_key FROM acquisition_candidate_checks ORDER BY checked_ms DESC LIMIT -1 OFFSET 512)`);
  const invalidate = db.prepare(`DELETE FROM acquisition_candidate_checks WHERE anidb_id=?
    AND EXISTS (SELECT 1 FROM json_each(targets_json) WHERE value=?)`);
  db.prepare('DELETE FROM acquisition_candidate_checks WHERE expires_ms<=?').run(now());
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_candidate_decisions (
    id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, stage TEXT NOT NULL,
    candidate_key TEXT, outcome TEXT NOT NULL, details_json TEXT NOT NULL, checked_ms INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS acquisition_candidate_decisions_request
    ON acquisition_candidate_decisions(request_id, stage, id DESC)`);
  const insertDecision = db.prepare('INSERT INTO acquisition_candidate_decisions VALUES (NULL,?,?,?,?,?,?)');
  const pruneRequestDecisions = db.prepare(`DELETE FROM acquisition_candidate_decisions WHERE id IN
    (SELECT id FROM acquisition_candidate_decisions WHERE request_id=? AND stage=? ORDER BY id DESC LIMIT -1 OFFSET ?)`);
  // Noisy searches must not immediately erase the only comparison
  // receipt for an actual Add. Reserve space inside the existing caps.
  const pruneSubmits=db.prepare(`DELETE FROM acquisition_candidate_decisions WHERE id IN
    (SELECT id FROM acquisition_candidate_decisions WHERE request_id=? AND stage='submit'
     AND id NOT IN (SELECT id FROM acquisition_candidate_decisions WHERE request_id=? AND stage='submit'
       AND outcome='stopped_observed' ORDER BY id DESC LIMIT 26)
     ORDER BY id LIMIT (SELECT max(0,count(*)-36) FROM acquisition_candidate_decisions
       WHERE request_id=? AND stage='submit'))`);
  // Cache hits carry no descriptor. Retain the newest inspection per key
  // and its original diagnostic within the existing request/global limits.
  const pruneInspections=db.prepare(`DELETE FROM acquisition_candidate_decisions WHERE id IN (
    WITH recent AS (SELECT id,candidate_key,outcome,details_json FROM acquisition_candidate_decisions
      WHERE request_id=? AND stage='inspection'),
    latest AS (SELECT max(id) id FROM recent GROUP BY candidate_key ORDER BY max(id) DESC LIMIT 50),
    evidence AS (SELECT max(r.id) id FROM recent r JOIN recent h
      ON h.candidate_key=r.candidate_key AND h.outcome=r.outcome
      WHERE h.id IN (SELECT id FROM latest) AND json_valid(r.details_json)
        AND json_extract(r.details_json,'$[0]')=0 AND json_array_length(r.details_json)>=34
        AND r.outcome IN ('ambiguous_or_unrequested_video','release_title_mismatch')
      GROUP BY r.candidate_key)
    SELECT id FROM recent ORDER BY CASE WHEN id IN (SELECT id FROM latest) THEN 0
      WHEN id IN (SELECT id FROM evidence) THEN 1 ELSE 2 END,id DESC LIMIT -1 OFFSET 64)`);
  const pruneDecisions = db.prepare(`DELETE FROM acquisition_candidate_decisions WHERE id IN
    (SELECT id FROM acquisition_candidate_decisions WHERE id NOT IN
      (SELECT id FROM acquisition_candidate_decisions WHERE stage='submit' AND outcome='stopped_observed'
       ORDER BY id DESC LIMIT 256)
     ORDER BY id LIMIT (SELECT max(0,count(*)-1536) FROM acquisition_candidate_decisions))`);
  // Only in-flight work outlives a deletion. No preview survives process
  // shutdown. When bounded bookkeeping rolls over, fence every older read.
  const generations=new Map();
  let base=0, serial=0;
  const generation=id=>generations.get(id)??base;
  function changed(id){
    if(generations.size>=512){generations.clear();base=++serial;}
    generations.set(id,++serial);
  }
  // Separate from reusable previews. This one-hour memo cannot authorize
  // selection. Only an identical advertised and previously verified hash
  // can avoid a new descriptor. The caller always checks live ownership.
  const singleKey=(request,candidate,hash,file,numbering)=>createHash('sha256').update(JSON.stringify([
    'single-target-v2',numbering,titleEvidenceRevision,mappingContextRevision,
    keyFor({request,candidate:{...candidate,sourceQuery:null,targetEpisodeId:null,broadSourceQuery:null}}),
    hash.toLowerCase(),...(candidate.infoHash===hash.toLowerCase()?[]:[file.name,file.size])
  ])).digest('hex');
  return {
    listingCooldowns:{
      read(scope,at){return deadline.get(scopeKey(scope),at);},
      record(scope,status,untilMs,at){
        extend.run(scopeKey(scope),status,untilMs);
        expired.run(at);
      },
    },
    generation,
    // This separate namespace only records a verified descriptor match.
    // The caller must re-establish current completion and coverage on every hit.
    completedDescriptor({request,candidate,prepared,numbering,prior}){
      if(!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate.infoHash))return false;
      const {attemptId,episodeId,name,size}=prior;
      const key=singleKey(request,candidate,candidate.infoHash,null,
        JSON.stringify(['completed',numbering,attemptId,episodeId,name,size]));
      const ms=now();
      if(!prepared){
        const row=get.get(key,ms);
        return !!row && row.checked_ms<=ms && JSON.parse(row.result_json).completed===attemptId;
      }
      if(prepared.expected?.hash!==candidate.infoHash || prepared.files?.length!==1 ||
          prepared.files[0].name!==name || prepared.files[0].size!==size)return false;
      put.run(key,request.anidbId,JSON.stringify([episodeId]),JSON.stringify({completed:attemptId}),ms,ms+3600000);
      prune.run();
      return true;
    },
    rememberSingle({request,candidate,result,numbering,watch}){
      if(!numbering)return;
      if(result?.state!=='preflight'||result.files?.length!==1||result.episodeIds?.length!==1||
        result.filesToExclude?.length||result.bonusFiles?.length||result.seasonPartition||
        !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(result.torrentHash))return;
      const [id]=result.episodeIds,[file]=result.files;
      if(!request.episodeIds.includes(id)||file.episodeIds?.length!==1||file.episodeIds[0]!==id)return;
      const ms=now();
      const owner=watch?.owner(id);
      if(watch && (!Number.isSafeInteger(owner) || owner<1 || result.shokoPreview!=='exact' ||
          (candidate.infoHash && candidate.infoHash!==result.torrentHash.toLowerCase())))return;
      // Watch entries are skip-only. One ordinary rotation can take slightly
      // over an hour. Never renew a skip on a hit or extend the actual preview.
      put.run(singleKey(request,candidate,result.torrentHash,file,numbering),request.anidbId,
        JSON.stringify([id]),JSON.stringify(watch?{single:id,owner,round:watch.round}:{single:id}),
        ms,ms+(watch?2:1)*3600000);
      prune.run();
    },
    singleTarget({request,candidate,prepared,numbering,watch}){
      // Broad turns must inspect even a matching prior memo. Only a new
      // exact result may seed the next focused turn.
      if(!numbering || watch?.writeOnly)return;
      if(prepared && (prepared.files?.length!==1||!prepared.expected?.hash))return;
      const hash=prepared?.expected.hash??candidate.infoHash;
      if(typeof hash!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash))return;
      const ms=now();
      const row=get.get(singleKey(request,candidate,hash,prepared?.files[0],numbering),ms);
      if(!row||row.checked_ms>ms)return;
      const {single:id,owner,round}=JSON.parse(row.result_json);
      if(watch ? (!Number.isSafeInteger(round) || round+1!==watch.round ||
        !Number.isSafeInteger(owner) || owner<1 || watch.owner(id)!==owner) : owner!==undefined)return;
      if(Number.isSafeInteger(id)&&request.episodeIds.includes(id))return id;
    },
    recordDecision({ requestId, stage, candidate, outcome, descriptor, titleHold, details = [] }) {
      if (!Number.isSafeInteger(requestId) || requestId < 1 ||
          !['watch', 'window', 'search', 'query', 'title', 'policy', 'inspection', 'identity', 'submit'].includes(stage) ||
          !/^[a-z][a-z0-9_]{0,79}$/.test(outcome ?? '')) return;
      const key = candidate ? createHash('sha256').update(JSON.stringify([
        candidate.indexerId, candidate.guid
      ])).digest('hex') : null;
      const mismatch=stage==='inspection'&&(outcome==='release_title_mismatch'||details[3]===5);
      const counts = details.slice(0, stage==='window'?261:stage==='search'?46:stage==='submit'?18:stage==='query'&&outcome==='provider_unavailable'?6:mismatch?4:5).map(value => Number.isSafeInteger(value) && value >= 0 ? value : null);
      if(mismatch)counts.push(...inspectionCoordinates(candidate?.title),Number.isInteger(details[4])&&details[4]>=0&&details[4]<=12?details[4]:null);
      if(mismatch&&counts[5]>0&&counts[5]===counts[7]){
        const label=candidate?.title?.slice(0,500).normalize('NFKC').replace(/^\s*\[[^\]]+\]/,'')??'';
        // Disambiguate a literal SxxExx from a separated season token.
        counts.push(/\bs\d{1,2}e\d{1,4}\b/i.test(label)?1:/\bseason[ ._-]*\d/i.test(label)?2:3);
      }
      if(mismatch&&details[3]===5&&Number.isInteger(details[5])&&details[5]>=0&&details[5]<=7){
        // Fixed diagnostic positions 9 (label style), 10 (phase), 11 (target).
        if(counts.length===9)counts.push(0);
        counts.push(details[5],Number.isSafeInteger(details[6])&&details[6]>0?details[6]:0);
      }
      if(mismatch&&details[3]===4&&Number.isInteger(details[7])&&details[7]>0&&details[7]<=7){
        // Leave continuous progress columns empty on title rejection.
        while(counts.length<12)counts.push(0);
        const label=candidate.title.normalize('NFKC').replace(/^\s*\[[^\]]+\]/,'');
        counts.push(details[7],Number(/\bseason\s+-\s+\d/i.test(label)));
      }
      if (['policy','title','inspection','submit','identity'].includes(stage) && candidate?.title) {
        const [,season,,episode]=inspectionCoordinates(candidate.title);
        while(counts.length<14)counts.push(0);
        counts.push(season,episode,Number.isSafeInteger(candidate.targetEpisodeId)?candidate.targetEpisodeId:0,
          stage==='inspection' && Number.isSafeInteger(details[8])?details[8]:0);
      }
      if(stage==='inspection' && counts.length===18 && ([11,18].includes(details.length)||
          (details.length===26 && outcome==='preflight')))
        counts.push(...details.slice(9).map(n=>Number.isSafeInteger(n)&&n>=0?n:null));
      if(stage==='inspection' && details[0]===0 && Array.isArray(descriptor) && [6,7].includes(descriptor.length) &&
        descriptor.slice(0,6).every(n=>Number.isSafeInteger(n)&&n>=0)){
        counts.push(...descriptor.slice(0,6));
        if(outcome==='ambiguous_or_unrequested_video' && descriptor[1]===1 && descriptor[4]===0 &&
           [1,2,3,4,5].includes(descriptor[6]))counts.push(descriptor[6]);
        if(outcome==='release_title_mismatch' && Array.isArray(titleHold) && titleHold.length===7 &&
           titleHold.every(n=>Number.isSafeInteger(n)&&n>=0))counts.push(...titleHold);
      }
      insertDecision.run(requestId, stage, key, outcome, JSON.stringify(counts), now());
      if(stage==='submit')pruneSubmits.run(requestId,requestId,requestId);
      else if(stage==='inspection')pruneInspections.run(requestId);
      else pruneRequestDecisions.run(requestId, stage,stage==='watch'?1:stage==='window'?4:36);
      pruneDecisions.run();
    },
    get(input) {
      const ms=now();
      const row = get.get(keyFor(input), ms);
      try {
        if (!row || row.checked_ms>ms || (input.beforeMs!==undefined && row.checked_ms>=input.beforeMs)) return null;
        const result = JSON.parse(row.result_json);
        if(result._titleContext && result._titleContext!==input.titleContext)return null;
        delete result._titleContext;
        if (result.state === 'preflight' && result._titleEvidenceRevision !== titleEvidenceRevision) return null;
        if(result.state==='preflight' && input.request.kind==='series' &&
           (fractionalEpisode(input.candidate.title) || result.files?.some(file=>fractionalEpisode(file.name))))return null;
        delete result._titleEvidenceRevision;
        if (result.state === 'preflight' && (result.seasonPartition || result.bonusFiles?.length ||
            result.filesToExclude?.some(file => torrentFileKind(file.name) === 'video')) &&
            result._mappingContextRevision !== mappingContextRevision) return null;
        delete result._mappingContextRevision;
        // Old parsing decisions must not hold saved requests for six hours.
        // Keep unrelated negatives and positive evidence reusable.
        if (result.state === 'held' && result.reason === 'related_installment_mismatch' &&
            result._relatedGuardRevision !== relatedGuardRevision) return null;
        if (result.state === 'held' && result.reason === 'release_title_mismatch' &&
            result._titleIdentityRevision !== titleIdentityRevision(input)) return null;
        if (result.state === 'held' && result.reason === 'shoko_preview_wrong_identity' &&
            result._previewIdentityRevision !== previewIdentityRevision) return null;
        if (result.state === 'held' && result.reason === 'video_budget_exceeded' &&
            result._packBudgetRevision !== packBudgetRevision) return null;
        if (result.state === 'held' && ['ambiguous_or_unrequested_video', 'no_requested_video'].includes(result.reason) &&
            result._packSubsetRevision !== subsetRevision(input,result)) return null;
        if (result.state === 'held' && result.reason === 'unsafe_or_unselected_file' &&
            result._manifestPolicyRevision !== manifestPolicyRevision) return null;
        if(numberedLabel(input.candidate,result)&&result._numberedPolicy!==(enumeratedEpisodes(input.candidate.title)?3:2))return null;
        delete result._numberedPolicy;
        if(courLabel(input.candidate,result)&&result._courPolicy!==5)return null;
        delete result._courPolicy;
        if(compoundLabel(input.candidate,result) && result._captionFolders!==1)return null;
        delete result._captionFolders;
        delete result._packBudgetRevision;
        delete result._relatedGuardRevision;
        delete result._titleIdentityRevision;
        delete result._previewIdentityRevision;
        delete result._packSubsetRevision;
        delete result._manifestPolicyRevision;
        // A retained inspection can predate the current dimension parser.
        // Reassess the selected members without fetching the descriptor again.
        if(result.state==='preflight' && outsideQualityProfile(input.candidate.title,
          result.files??[],input.candidate.selectionPolicy?.allowUhd))
          return {state:'held',reason:'outside_quality_profile'};
        if (reusedRegistration(result.correspondence?.files)) {
          result.correspondence = {state:'unknown',files:[]};
        }
        // A historical contender must earn its grade again on retry. Keep
        // unrelated hits and the original receipt available to ordinary reads.
        if (input.refreshVerifiedHash && result.state==='preflight' &&
            input.refreshVerifiedHash===result.torrentHash &&
            result.correspondence?.state==='previously_verified') return null;
        return result;
      } catch { return null; }
    },
    put(input) {
      const {request,candidate,result,titleContext,generation:started}=input;
      if(started!==undefined && started!==generation(request.anidbId))return;
      const positive = result?.state === 'preflight';
      // Cross-query proof is specific to this inspection. In particular, a
      // refusal at final verification must not replay a cached approval.
      if(positive && candidate.siblingEpisodeId)return;
      if (!positive && !(result?.state === 'held' && deterministic.has(result.reason))) return;
      const safe = Object.fromEntries(fields.filter(key => result[key] !== undefined)
        .map(key => [key, result[key]]));
      if(Object.hasOwn(input,'titleContext') && (positive || ['release_title_mismatch',
          'related_installment_mismatch','ambiguous_or_unrequested_video','ambiguous_pack_numbering',
          'no_requested_video'].includes(result.reason))){
        if(typeof titleContext!=='string'||!/^[a-f0-9]{64}$/.test(titleContext))return;
        safe._titleContext=titleContext;
      }
      if (positive) {
        safe._mappingContextRevision = mappingContextRevision;
        safe._titleEvidenceRevision = titleEvidenceRevision;
      }
      if (result.reason === 'related_installment_mismatch') safe._relatedGuardRevision = relatedGuardRevision;
      if (result.reason === 'release_title_mismatch') safe._titleIdentityRevision = titleIdentityRevision(input);
      if (result.reason === 'shoko_preview_wrong_identity') safe._previewIdentityRevision = previewIdentityRevision;
      if (result.reason === 'video_budget_exceeded') safe._packBudgetRevision = packBudgetRevision;
      if (['ambiguous_or_unrequested_video', 'no_requested_video'].includes(result.reason)) safe._packSubsetRevision = subsetRevision(input,result);
      if (result.reason === 'unsafe_or_unselected_file') safe._manifestPolicyRevision = manifestPolicyRevision;
      if(numberedLabel(candidate,result))safe._numberedPolicy=enumeratedEpisodes(candidate.title)?3:2;
      if(courLabel(candidate,result))safe._courPolicy=5;
      if(compoundLabel(candidate,result))safe._captionFolders=1;
      const json = JSON.stringify(safe);
      if (Buffer.byteLength(json) > 64_000) return;
      const checkedMs = now();
      const ttl = positive ? 15 * 60_000 :
        request.episodeIds.length === 1 && ['related_installment_mismatch', 'release_title_mismatch',
          'ambiguous_or_unrequested_video'].includes(result.reason) ? 5 * 60_000 : 6 * 3_600_000;
      put.run(keyFor({ request, candidate }), request.anidbId,
        JSON.stringify(positive ? result.episodeIds : request.episodeIds), json, checkedMs,
        checkedMs + ttl);
      prune.run();
    },
    invalidateTarget({ anidbId, episodeId }) { changed(anidbId);invalidate.run(anidbId, episodeId); },
    invalidateTitle(anidbId) {
      changed(anidbId);
      db.prepare('DELETE FROM acquisition_candidate_checks WHERE anidb_id=?').run(anidbId);
    },
    close() { db.close(); },
  };
}
