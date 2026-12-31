import path from 'node:path';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { isOptionalClip, torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { isPackBonusVideo, isStandalonePackClip } from './pack-bonus-name.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import { episodeNumbers } from './plan-torrent-targets.mjs';

export const validRegisteredEd2k = value => typeof value === 'string' && /^[A-F0-9]{32}$/.test(value);

// A stored plan and a generic absence of contradiction cannot establish
// that the exact independent registration still exists at a send boundary.
export async function recheckRegisteredFile(request,files,readRegisteredIdentity,retainCheck){
  if(files?.length!==1 || files[0]?.episodeIds?.length!==1 ||
     !validRegisteredEd2k(files[0].registeredEd2k) || !request.episodeIds.includes(files[0].episodeIds[0]))
    return {state:'held',reason:'file_identity_unverified'};
  const {name,size,episodeIds,registeredEd2k}=files[0];
  let current;
  try{
    current=await readRegisteredIdentity({requestId:request.id,anidbId:request.anidbId,
      file:{name,size,episodeIds:[...episodeIds]},fresh:true,...(retainCheck ? {retainCheck} : {})});
  }catch{return {state:'held',reason:'provider_unavailable'};}
  if(current!==registeredEd2k)return {state:'held',reason:validRegisteredEd2k(current)
    ? 'file_wrong_identity' : current?.state==='held' ? 'provider_unavailable' : 'file_identity_unverified'};
}

export function canSearchRegisteredSingle(request) {
  return !request.monitorFuture && (request.episodeIds.length === 1 ||
    request.linkedExtraWork === true && request.episodeIds.length <= 50);
}

export function canSearchRegisteredPack(request, detail) {
  return canSearchRegisteredSingle(request) || !request.monitorFuture && request.kind === 'series' &&
    request.episodeIds.length > 0 && request.episodeIds.length <= 50 && (['OVA', 'OAD', 'ONA'].includes(detail.format) ||
      request.episodeIds.every(id=>detail.episodes?.some(row=>row.id===id && row.editionAlias===true)));
}

// The registry lookup is keyed by checksum and size. Trying a different
// selected episode reuses that lookup, but only an exact episode reaches
// independent Shoko verification.
export async function planRegisteredCandidate({ request, detail, prepared, readRegisteredIdentity, targetEpisodeId,
  regularPack = false, allowPartial = false }) {
  const allowed = targetEpisodeId === undefined ? request.episodeIds :
    request.episodeIds.filter(id => id === targetEpisodeId);
  const videos = prepared?.files?.filter(file => torrentFileKind(file.name) === 'video') ?? [];
  if (videos.length > 1) {
    return planRegisteredPack({ request: { ...request, episodeIds: allowed }, detail, prepared,
      readRegisteredIdentity, regularPack, allowPartial });
  }
  for (const episodeId of allowed) {
    // A single regular episode in a season still gets exact digest checks.
    // Narrow the identity lookup only. Never change monitoring or consent.
    const watchEpisode = regularPack && request.kind==='series' && allowed.length===1 &&
      detail.episodes.some(e=>e.type==='Episode' && e.id===episodeId && !e.editionAlias);
    const result = await planRegisteredSingle({ request: { ...request, episodeIds: [episodeId],
        ...(watchEpisode ? {monitorFuture:false} : {}) },
      detail, prepared, readRegisteredIdentity });
    if (result) return result;
  }
  return null;
}

// Check only manifest videos with advertised checksums. Resolve each file
// against exact catalogue targets and reject an ambiguous claim before any I/O
// with the downloader. The registry reader reuses its checksum/size lookup.
async function planRegisteredPack({ request, detail, prepared, readRegisteredIdentity, regularPack, allowPartial }) {
  if (typeof readRegisteredIdentity !== 'function' || prepared.state !== 'prepared_stopped' ||
      (!regularPack && !canSearchRegisteredPack(request, detail)) || !request.episodeIds.length ||
      !isCompleteAniDbDetail(detail, request.anidbId) || prepared.files.some(file =>
        !['video', 'subtitle', 'passive'].includes(torrentFileKind(file.name)))) return null;
  const targets = new Set(request.episodeIds);
  if (detail.episodes.filter(episode => targets.has(episode.id) &&
      ['Episode', 'Special'].includes(episode.type)).length !== targets.size) return null;
  const videos = prepared.files.filter(file => torrentFileKind(file.name) === 'video');
  let candidates = videos.filter(file => !isOptionalClip(path.posix.basename(file.name)) &&
    !isStandalonePackClip(file.name) && Number.isSafeInteger(file.size) && file.size > 0 &&
    file.size <= 64 * 1024 ** 3 && /(?:\[[a-f0-9]{8}\]|\([a-f0-9]{8}\))/i.test(path.posix.basename(file.name)));
  if (candidates.length > 30 && !regularPack && ['OVA', 'OAD', 'ONA'].includes(detail.format)) {
    // Large franchise torrents may contain several works. Normal bounded
    // matching can inspect just the marked extras; only exact registered
    // files are selected and everything else remains excluded.
    candidates = candidates.filter(file => isPackBonusVideo(file.name) ||
      /(?:^|[ ._(-])(?:OVA|OAD|ONA)(?=$|[ ._()\d-])/i.test(path.posix.basename(file.name)
        .replace(/^\s*\[[^\]\r\n]{1,120}\]\s*/u, '')));
  }
  if (candidates.length < (allowPartial ? 2 : targets.size) || candidates.length > 30) return null;
  const regularEpisodes = detail.episodes.filter(episode => episode.type === 'Episode');
  const regularTargets = new Map(regularEpisodes
    .map(episode => [episode.number, episode.id]));
  if (regularPack && (request.monitorFuture || request.kind !== 'series' ||
      regularTargets.size !== regularEpisodes.length)) return null;
  const regularCoordinates = new Map(regularPack ? candidates.map(file => [file.name, episodeNumbers(file.name)]) : []);
  const numberedIds = [...regularCoordinates.values()].map(parsed =>
    parsed?.type === 'Episode' && parsed.numbers.length === 1 && regularTargets.get(parsed.numbers[0]));
  const completeRegular = regularPack && candidates.length === videos.length &&
    videos.length === regularEpisodes.length && numberedIds.every(Boolean) &&
    new Set(numberedIds).size === regularEpisodes.length;
  let residualId;
  if (regularPack && !completeRegular) {
    if (targets.size !== 1 || regularEpisodes.length < 2) return null;
    [residualId] = targets;
    if (!regularEpisodes.some(episode => episode.id === residualId)) return null;
  }
  const plannedFiles = [];
  const used = new Set();
  const checks = [];
  const deadline = createReadDeadline();
  for (const file of candidates) {
    const parsed = regularCoordinates.get(file.name);
    const numberedId = parsed?.type === 'Episode' && parsed.numbers.length === 1 && regularTargets.get(parsed.numbers[0]);
    if (completeRegular && !targets.has(numberedId)) continue;
    // In a mixed pack a filename can exclude a plausible match, but only
    // exact registry and Shoko proof can select the remaining regular file.
    if (residualId && parsed?.type !== 'Unnumbered' && numberedId !== residualId) continue;
    if (residualId && parsed?.type === 'Unnumbered') {
      const stem = path.posix.basename(file.name, path.posix.extname(file.name)).replace(/\[[^\]]*\]/g, ' ').trim();
      if (isPackBonusVideo(file.name) || /(?:^|[\s._-])(?:OVAs?|OADs?|ONAs?|Specials?)$/iu.test(stem)) continue;
    }
    for (const id of completeRegular ? [numberedId] : targets) {
      const result = await deadline.read(() => planRegisteredSingle({
        request: { ...request, episodeIds: [id] }, detail,
        prepared: { state: 'prepared_stopped', files: [file] }, readRegisteredIdentity,
        checkingPack: true, retainCheck: check => checks.push(check) }));
      if (deadline.expired) return { state: 'held', reason: 'provider_unavailable' };
      if (result?.state === 'held') return result;
      if (!result) continue;
      if (used.has(id) || plannedFiles.some(plan => plan.name === file.name)) {
        return { state: 'held', reason: 'ambiguous_or_unrequested_video' };
      }
      used.add(id);
      plannedFiles.push(result.plannedFiles[0]);
      break;
    }
  }
  if (allowPartial ? used.size < 2 : used.size !== targets.size) return null;
  // An earlier member can change while later members are being checked.
  if (checks.some(check => !check())) return { state: 'held', reason: 'provider_unavailable' };
  const names = new Set(plannedFiles.map(file => file.name));
  return { state: 'planned_targets', episodeIds: [...used].sort((a, b) => a - b), plannedFiles,
    excludedVideoNames: videos.filter(file => !names.has(file.name)).map(file => file.name) };
}

export function canMatchRegisteredSingle(request, detail) {
  if (request.monitorFuture || request.episodeIds.length !== 1 ||
      !isCompleteAniDbDetail(detail, request.anidbId)) return false;
  const target = detail.episodes.find(episode => episode.id === request.episodeIds[0]);
  return target?.type === 'Special' || target?.type === 'Episode';
}

export async function planRegisteredSingle({ request, detail, prepared, readRegisteredIdentity, retainCheck, checkingPack = false }) {
  if (typeof readRegisteredIdentity !== 'function' || !canMatchRegisteredSingle(request, detail) ||
      prepared?.state !== 'prepared_stopped') return null;
  const videos = prepared.files.filter(file => torrentFileKind(file.name) === 'video');
  if (videos.length !== 1 || prepared.files.some(file =>
    !['video', 'subtitle', 'passive'].includes(torrentFileKind(file.name)))) return null;
  const [{ name, size }] = videos;
  if (isOptionalClip(path.posix.basename(name)) || isStandalonePackClip(name) || !Number.isSafeInteger(size) ||
      size < 1 || size > 64 * 1024 ** 3) return null;
  const episodeIds = [...request.episodeIds];
  let ed2k;
  try { ed2k = await readRegisteredIdentity({ anidbId: request.anidbId,
    ...(!request.preview ? { requestId: request.id } : {}),
    ...(checkingPack ? { checkingPack, retainCheck } : {}),
    file: { name, size, episodeIds } }); }
  catch { return { state: 'held', reason: 'provider_unavailable' }; }
  if (ed2k?.state === 'held' && ed2k.reason === 'provider_unavailable') return ed2k;
  return validRegisteredEd2k(ed2k) ? { state: 'planned_targets', episodeIds,
    plannedFiles: [{ name, size, episodeIds, registeredEd2k: ed2k }] } : null;
}
