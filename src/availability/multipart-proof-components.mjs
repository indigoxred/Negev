import { validSplitComponents } from './split-episode-proof.mjs';
// Version 2 includes fresh selected-Movie identity and final component fences.
// Older multipart cache rows remain historical until independently reverified.
export const MULTIPART_METADATA_VERSION = 2;

const id=x=>Number.isSafeInteger(x)&&x>0;
// Private SQL expressions only. NULL/scalar witnesses predate multipart and
// remain valid; a multipart array must carry independently checked metadata.
export function currentMultipartMetadata(column, allowScalar = false) {
 const json=`CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END`;
 return `(${column} IS NULL OR (json_valid(${column}) AND (
   ${allowScalar?`json_array_length(${json})=1 OR`:''}
   (json_array_length(${json}) BETWEEN 2 AND 8 AND NOT EXISTS (
     SELECT 1 FROM json_each(${json}) m WHERE COALESCE(json_extract(m.value,'$.metadataVersion'),0)<>${MULTIPART_METADATA_VERSION})))))`;
}
export function compositeComponents(proof,revision,checkedMs) {
 const parts=proof.parts,sources=revision.sources;
 if(!Array.isArray(parts)||parts.length<2||parts.length>8||!Array.isArray(sources)||sources.length!==parts.length||new Set(sources.map(s=>s.fileId)).size!==parts.length) return null;
 if (proof.splitEpisode === true) {
  if (!validSplitComponents(proof)) return null;
  const accepted=[];
  for (const part of parts) {
   const source=sources.find(row=>row.fileId===part.fileId);
   const checked=part.cardObservedMs, signature=part.cardSignature;
   if (source?.metadataVersion!==MULTIPART_METADATA_VERSION || !Number.isSafeInteger(source.observedMs) ||
       source.observedMs<0 || source.observedMs>checkedMs || typeof source.updated!=='string' ||
       !Number.isFinite(Date.parse(source.updated)) || !Number.isSafeInteger(checked) ||
       checked<0 || checked>checkedMs || typeof signature!=='string' || signature.length>100_000 ||
       !/^\d+:[1-9]\d*:[1-9]\d*$/.test(part.storageKey)) return null;
   if (part===parts[0] && (revision.card.observedMs!==checked || revision.card.identitySignature!==signature)) return null;
   let card;
   try {card=JSON.parse(signature);} catch {return null;}
   const [kind,rows]=card ?? [];
   if (kind!=='episode' || rows?.length!==1 || rows[0][0]!==part.partId || rows[0][3]!==part.itemGuid ||
       rows[0][4]!==part.showGuid || rows[0][6]!==part.storageKey || rows[0][10]!==part.mediaId ||
       rows[0][11]!==false || rows[0][12]!==part.parentShowKey) return null;
   accepted.push({...part,metadataVersion:MULTIPART_METADATA_VERSION,sourceUpdated:source.updated,
     sourceObservedMs:source.observedMs});
  }
  return accepted;
 }
 if(parts[0].fileId!==proof.fileId||parts[0].partId!==proof.partId||parts[0].storageKey!==proof.storageKey||!id(parts[0].mediaId))return null;
 if(['fileId','partId','storageKey'].some(k=>new Set(parts.map(p=>p[k])).size!==parts.length))return null;
 let indexed;try{indexed=JSON.parse(revision.card.identitySignature)[1];}catch{return null;}
 if(!Array.isArray(indexed))return null;
 const media=indexed.filter(p=>p[7]===parts[0].mediaId);
 if(media.length!==parts.length)return null;
 const result=[];for(const [i,p]of parts.entries()) {
  const source=sources.find(s=>s.fileId===p.fileId);
  if(source?.metadataVersion!==MULTIPART_METADATA_VERSION)return null;
  if(!id(p.fileId)||!id(p.partId)||p.libraryId!==proof.libraryId||p.ratingKey!==proof.ratingKey||p.mediaId!==parts[0].mediaId||p.partIndex!==i||p.partCount!==parts.length||!/^\d+:[1-9]\d*:[1-9]\d*$/.test(p.storageKey)||p.storageKey.length>128||typeof source?.updated!=='string'||!Number.isFinite(Date.parse(source.updated))||!Number.isSafeInteger(source.observedMs)||source.observedMs<0||source.observedMs>checkedMs)return null;
  if(!media.some(row=>row[0]===p.partId&&row[6]===p.storageKey&&row[8]===i&&row[9]===parts.length))return null;
  result.push({...p,metadataVersion:MULTIPART_METADATA_VERSION,sourceUpdated:source.updated,sourceObservedMs:source.observedMs,cardObservedMs:revision.card.observedMs,cardSignature:revision.card.identitySignature});
 }return result;
}
