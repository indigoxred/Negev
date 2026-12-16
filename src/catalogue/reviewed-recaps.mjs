// Audited catalogue classifications only. These never create proof or change acquisition.
// Japanese broadcast dates and clip programme listings verified against
// https://bulbapedia.bulbagarden.net/wiki/Clip_show (AG120, DP048, DP120).
import records from './recap-reviews.json' with {type:'json'};
const byId=new Map(),byNumber=new Map();
for(const [anime,id,number,date] of records){
  const key=anime+':'+number;
  if(![anime,id,number].every(n=>Number.isSafeInteger(n)&&n>0)||
    !/^\d{4}-\d{2}-\d{2}$/.test(date)||byId.has(id)||byNumber.has(key))throw Error('Invalid recap review');
  const entry={anime,id,number,date};
  byId.set(id,entry);byNumber.set(key,entry);
}
export function reviewedRecap(anime,e){
  const match=byNumber.get(anime+':'+e.number);
  const known=byId.get(e.id);
  if(!match&&(!known||known.anime!==anime))return;
  return match&&match===known&&match.date===e.airDate&&e.title?.trim()?'recap':'identity';
}
