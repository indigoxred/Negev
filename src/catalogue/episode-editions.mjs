import { DatabaseSync } from 'node:sqlite';
import { parsePartialDate } from './infer-release-state.mjs';

const validId = value => Number.isSafeInteger(value) && value > 0;
const coordinate = row => [row.id,row.type,row.number,row.title];
const regularRows = record => record.episodes.filter(row=>row.type==='Episode').sort((a,b)=>a.number-b.number);
const mediaPart = row => [row.libraryId,row.ratingKey,row.partId,row.fileId].join(':');
const namedPart = /^Part ([1-9][0-9]*) of ([1-9][0-9]*)$/i;
const fullSpecial = /^TV Special$/i;

function deriveSplitAliases(detail, regular, proofs) {
  if (regular.length>16 || !detail.episodes.some(row=>row.type==='Other')) return null;
  const knownAliases=new Set(detail.episodes.filter(row=>row.type==='Other').map(row=>row.id));
  const aliasesByPart=new Map();
  for (const row of proofs) {
    if (row.parts || !knownAliases.has(row.episodeId)) continue;
    const key=mediaPart(row);
    if (!aliasesByPart.has(key)) aliasesByPart.set(key,new Set());
    aliasesByPart.get(key).add(row.episodeId);
  }
  const aliases=[];
  let library, parent;
  for (const target of regular) {
    const groups=proofs.filter(row=>row.episodeId===target.id && row.parts?.[0]?.splitEpisode);
    if (groups.length!==1 || proofs.some(row=>row.episodeId===target.id && !row.parts)) return null;
    for (const part of groups[0].parts) {
      library??=part.libraryId;
      parent??=part.parentShowKey;
      if (!validId(library) || !validId(parent) || part.libraryId!==library ||
          part.parentShowKey!==parent || part.splitEpisode!==true) return null;
      const ids=aliasesByPart.get(mediaPart(part));
      if (ids?.size!==1) return null;
      aliases.push([...ids][0]);
    }
  }
  return aliases.length>regular.length && aliases.length<=64 && new Set(aliases).size===aliases.length ? aliases : null;
}

function numberedGroups(detail, regular) {
  if (!/^TV[ -]?Special$/i.test(detail.format ?? detail.type ?? '') || regular.length<3 ||
      regular.length>32 || new Set(regular.map(e=>e.id)).size!==regular.length || !fullSpecial.test(regular[0].title) ||
      regular.some((row,i)=>!validId(row.id) || row.number!==i+1)) return null;
  const groups=[[regular[0].id]];
  for (let offset=1;offset<regular.length;) {
    const start=namedPart.exec(regular[offset].title);
    const count=Number(start?.[2]);
    if (start?.[1]!=='1' || !validId(count) || count<2 || count>20 ||
        offset+count>regular.length) return null;
    const part=regular.slice(offset,offset+count);
    if (part.some((row,i)=>{
      const match=namedPart.exec(row.title);
      return Number(match?.[1])!==i+1 || Number(match[2])!==count;
    })) return null;
    groups.push(part.map(row=>row.id));
    offset+=count;
  }
  // Two groups with the same advertised shape have no distinguishable edit
  // label. Leave them to the ordinary catalogue rather than guessing.
  return new Set(groups.map(group=>group.length)).size===groups.length ? groups : null;
}

// Use the same catalogue coordinates before and after an archive read.
// Both callers have parsed and validated the complete set of episode rows.
export function numberedIndexFields(record) {
  if (!isEditionCandidate(record) || !/^TV[ -]?Special$/i.test(record.format ?? record.type ?? '')) return {};
  const regular = regularRows(record);
  if (!numberedGroups(record, regular)) return {};
  return { numberedRoster: regular.map(coordinate) };
}

function deriveNamedParts(detail, regular, proofs) {
  const groups=numberedGroups(detail,regular);
  if (!groups) return null;
  const exact=new Set(proofs.map(row=>row.episodeId));
  return groups.find(group=>group.every(id=>exact.has(id))) ?? null;
}

export function isEditionCandidate(detail) {
  return detail?.kind==='series' && detail.complete!==false && Array.isArray(detail.episodes) && detail.episodes.length<=100 &&
    (detail.episodes.some(row=>row.type==='Other') ||
      /^TV[ -]?Special$/i.test(detail.format ?? detail.type ?? ''));
}

// Playback evidence establishes the edition once. Its roster is independent
// from future availability: a withdrawn file must appear as missing.
function validDeclaration(detail,regular){
  return detail.episodeCount==null || detail.episodeCount===regular.length ||
    (detail.episodeCount===1 && !!numberedGroups(detail,regular));
}

export function deriveEpisodeEdition(detail, proofs) {
  if (!isEditionCandidate(detail) || !Array.isArray(proofs)) return null;
  const regular=regularRows(detail);
  if (!regular.length || regular.some((row,i)=>!validId(row.id) || row.number!==i+1) ||
      !validDeclaration(detail,regular) || new Set(detail.episodes.map(e=>e.id)).size!==detail.episodes.length) return null;
  const split=numberedGroups(detail,regular) ? null : deriveSplitAliases(detail,regular,proofs);
  const episodeIds=split ?? deriveNamedParts(detail,regular,proofs);
  if (!episodeIds) return null;
  const chosen=new Set(episodeIds);
  return { kind:split?'registered_split':'numbered_parts', episodeIds,
    canonical:regular.map(coordinate),
    selected:detail.episodes.filter(row=>chosen.has(row.id)).map(coordinate),
    episodes:episodeIds.map(id=>detail.episodes.find(row=>row.id===id)) };
}

function rowsForEdition(detail, edition) {
  if (!edition || !isEditionCandidate(detail)) return null;
  if (!validDeclaration(detail,regularRows(detail)) || JSON.stringify(regularRows(detail).map(coordinate))!==JSON.stringify(edition.canonical)) return null;
  const chosen=new Set(edition.episodeIds);
  const found=detail.episodes.filter(row=>chosen.has(row.id));
  const source=new Map(edition.selected.map(row=>[row[0],JSON.stringify(row)]));
  if (found.length!==edition.episodeIds.length ||
      found.some(row=>source.get(row.id)!==JSON.stringify(coordinate(row)))) return null;
  return edition.episodeIds.map(id=>found.find(row=>row.id===id));
}

export function describeNumberedEditions(detail, preferred, verifiedIds) {
  if (preferred?.kind!=='numbered_parts' || !rowsForEdition(detail,preferred)) return [];
  return (numberedGroups(detail,regularRows(detail)) ?? [])
    .filter(ids=>!ids.some(id=>preferred.episodeIds.includes(id)))
    .map(episodeIds=>({episodeIds,label:episodeIds.length===1 ? 'Single special' : episodeIds.length+'-part edition',
      verified:episodeIds.filter(id=>verifiedIds.has(id)).length}));
}

export function mixesNumberedEditions(detail, selectedIds) {
  if (!isEditionCandidate(detail) || !Array.isArray(selectedIds) || selectedIds.length<2) return false;
  const groups=numberedGroups(detail,regularRows(detail));
  return (groups?.filter(group=>group.some(id=>selectedIds.includes(id))).length ?? 0)>1;
}

export function projectEpisodeEdition(detail, edition, { selectedIds, request=false } = {}) {
  let rows=rowsForEdition(detail,edition);
  if (!rows) return detail;
  if (edition.kind==='numbered_parts' && request && selectedIds?.length) {
    const groups=numberedGroups(detail,regularRows(detail));
    const chosen=groups?.filter(group=>group.some(id=>selectedIds.includes(id)));
    if (chosen?.length!==1) return detail;
    rows=chosen[0].map(id=>detail.episodes.find(row=>row.id===id));
  }
  const displayed=new Set(rows.map(row=>row.id));
  if (selectedIds?.length &&
      (!selectedIds.some(id=>displayed.has(id)) ||
        selectedIds.some(id=>!displayed.has(id) && detail.episodes.some(row=>row.id===id && row.type==='Episode')))) return detail;
  const episodes=rows.map((row,index)=>({...row,type:'Episode',
    number:request ? row.number : index+1,
    ...(request ? {editionAlias:true} : {})}));
  const others=detail.episodes.filter(row=>row.type!=='Episode' && !displayed.has(row.id));
  const total=episodes.length+others.length;
  const start=parsePartialDate(detail.airDate);
  const end=parsePartialDate(detail.endDate);
  const dates=episodes.map(row=>parsePartialDate(row.airDate,true));
  const latest=dates.every(Boolean)? dates.map(date=>date.last).sort().at(-1):null;
  // A later exact date can belong to the separately proved edition rather
  // than the canonical combined broadcast. Preserve any malformed schedule
  // for the ordinary release guard to reject.
  const endDate=start && end && end.last>=start.first && latest && latest>end.last
    ? latest : detail.endDate;
  return {...detail,endDate,episodeCount:episodes.length,total,episodes:[...episodes,...others]};
}

export function indexEpisodeEdition(index, edition) {
  if (!index || !edition) return index;
  if (edition.kind === 'numbered_parts') {
    if ((index.episodeCount!=null && index.episodeCount!==1 && index.episodeCount!==index.numberedRoster?.length) || JSON.stringify(index.numberedRoster)!==JSON.stringify(edition.canonical)) return index;
    const groups=numberedGroups({format:'TV Special'},index.numberedRoster.map(([id,type,number,title])=>({id,type,number,title})));
    if (!groups?.some(ids=>JSON.stringify(ids)===JSON.stringify(edition.episodeIds))) return index;
  } else if (edition.kind !== 'registered_split' || !edition.episodeIds.every(id=>index.alternateIds?.includes(id)) ||
      JSON.stringify(index.regularIds)!==JSON.stringify(edition.canonical.map(row=>row[0]))) return index;
  const episodes=edition.episodes.map((row,index)=>({...row,type:'Episode',number:index+1}));
  const alternateIds=index.alternateIds?.filter(id=>!edition.episodeIds.includes(id));
  return {...index,regularEpisodes:episodes,regularIds:edition.episodeIds,episodeCount:episodes.length,legacyRoster:false,
    ...(alternateIds ? {alternateIds} : {})};
}

export function openEpisodeEditions(dbPath) {
  const db=new DatabaseSync(dbPath,{timeout:5000});
  db.exec(`CREATE TABLE IF NOT EXISTS public_episode_editions (
    anidb_id INTEGER PRIMARY KEY CHECK(anidb_id>0),
    edition_json TEXT NOT NULL CHECK(json_valid(edition_json))
  ) STRICT`);
  const read=db.prepare('SELECT edition_json FROM public_episode_editions WHERE anidb_id=?');
  const save=db.prepare(`INSERT INTO public_episode_editions(anidb_id,edition_json) VALUES(?,?)
    ON CONFLICT(anidb_id) DO UPDATE SET edition_json=excluded.edition_json`);
  const get=anidbId=>{
    const row=read.get(anidbId);
    return row ? JSON.parse(row.edition_json) : null;
  };
  return {
    get,
    observe(detail, proofs) {
      if (!validId(detail?.anidbId) || !isEditionCandidate(detail)) return null;
      const known=get(detail.anidbId);
      const rows=rowsForEdition(detail,known);
      const reliable=rows ? {...known,episodes:rows} : deriveEpisodeEdition(detail,proofs);
      if (!reliable && known && detail.state==='details' && detail.complete===true &&
          detail.page===1 && detail.nextPage===null && detail.total===detail.episodes.length) {
        db.prepare('DELETE FROM public_episode_editions WHERE anidb_id=? AND edition_json=?')
          .run(detail.anidbId,JSON.stringify(known));
      }
      if (reliable && JSON.stringify(reliable)!==JSON.stringify(known)) {
        save.run(detail.anidbId,JSON.stringify(reliable));
      }
      return reliable;
    },
    close:()=>db.close(),
  };
}
