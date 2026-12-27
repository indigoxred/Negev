import { readBoundedJson, cancelResponseBody } from '../http/bounded-response.mjs';
import { releaseFacts } from '../web/public/release-choice-fields.mjs';

// Advisory only. A completed group entry is neither a particular encode nor
// proof that Shoko can identify a file. An ambiguous global alias has no ID.
export function seasonGroupEvidence({ candidate, preview, registry, rows, now }) {
  if (!preview?.completeSeason || !Array.isArray(rows) || !rows.length) return false;
  const facts = releaseFacts(candidate.title);
  const id = (registry?.forTitle ? registry.forTitle(facts.group,rows) : registry?.match(facts.group))?.groupId;
  const count = preview.episodeIds.length;
  if (!Number.isSafeInteger(id) || id<=0 || count<2 || count!==new Set(preview.episodeIds).size) return false;
  const matches = rows.filter(r=>r?.GroupID===id);
  if (matches.length!==1) return false;
  const row = matches[0];
  if (![3,5,'Complete','Finished'].includes(row.CompletionState) || row.LastEpisodeNumber!==count ||
      typeof row.EpisodeRange!=='string' || !new RegExp('^0*1\\s*-\\s*0*'+count+'$').test(row.EpisodeRange.split(/,\s*[A-Z]/)[0]) ||
      row.GroupName && registry.match(row.GroupName)?.groupId!==id) return false;
  if (row.UpdatedAt != null && !(Date.parse(row.UpdatedAt)<=now && now-Date.parse(row.UpdatedAt)<86400000)) return false;
  if (row.Source && row.Source!==facts.source ||
      row.Resolution && row.Resolution!==facts.resolution ||
      row.AudioLanguages && (!Array.isArray(row.AudioLanguages) || !row.AudioLanguages.includes('ja') ||
        facts.audio==='dual' && !row.AudioLanguages.includes('en')) ||
      row.SubtitleLanguages && (!Array.isArray(row.SubtitleLanguages) || !row.SubtitleLanguages.includes('en'))) return false;
  return preview.files.every(f=>{
    const group=releaseFacts(f.name.split('/').pop()).group;
    return !group || group.toLowerCase()===facts.group.toLowerCase() || registry.match(group)?.groupId===id;
  });
}

// Cache only within one inspection pass. Never queue a Shoko metadata refresh.
export function createSeasonReleaseReader({ baseUrl, apiKey, fetchImpl, readGroupRegistry, now }) {
  const scopes=new WeakMap();
  async function read(id) {
    const url=new URL('/api/v3/Series/AniDB/'+id+'/ReleaseGroupStatus',baseUrl);
    const response=await fetchImpl(url,{method:'GET',redirect:'manual',
      headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},signal:AbortSignal.timeout(1500)});
    if(response.status!==200){await cancelResponseBody(response);return null;}
    const rows=await readBoundedJson(response,256000);
    if(!Array.isArray(rows)||!rows.length||rows.length>500)return null;
    return {rows,registry:await readGroupRegistry()};
  }
  return async (candidate,preview,scope={})=>{
    if(!preview?.completeSeason || !Number.isSafeInteger(preview.anidbId) || !releaseFacts(candidate.title).group)return preview;
    try {
      const id=preview.anidbId;
      if(scopes.get(scope)?.id!==id)scopes.set(scope,{id,pending:read(id)});
      const evidence=await scopes.get(scope).pending;
      if(evidence && seasonGroupEvidence({candidate,preview,...evidence,now:now()}))
        return {...preview,seasonGroup:true};
    } catch { /* Optional metadata. Do not change ordinary eligibility. */ }
    return preview;
  };
}
