const reasons=['eligibility','resolution','file evidence','previous identification',
  'source quality','supply tier','release evidence','more matching episodes',
  'trusted listing','subtitle hint','dual audio hint','reported seeders','smaller size','equivalent options','also inspected','filename context','Japanese audio hint'];

// Separate from comparison reasons so future two-option codes stay compatible.
export const singleReason=Object.freeze({sole:101,sameTorrent:102,otherCoverage:103,recheck:104});
const singleReasons=new Map([
  [singleReason.sole,'This was the only option compared on this pass.'],
  [singleReason.sameTorrent,'Other listings for these episodes pointed to the same torrent.'],
  [singleReason.otherCoverage,'The other options covered different episodes.'],
  [singleReason.recheck,'This selection was rechecked after metadata became available.']
]);
export function reasonCode(reason){ return reasons.indexOf(reason)+1; }
export function decodePackComparison(fields){
  // Titled submissions have four trailing coordinate fields. Without
  // comparison evidence a normal receipt is padded with zeros to those
  // same offsets. Read the previous format without rewriting any history.
  if (!Array.isArray(fields) || ![7,13,17].includes(fields.length)) return null;
  const single=singleReasons.get(fields[0]);
  const length=fields[0]===0||single?7:13;
  if (fields.length<length) return null;
  fields=fields.slice(0,length);
  if (!fields.every(n=>Number.isSafeInteger(n) && n>=0) || (!single && fields[0]>reasons.length)) return null;
  for (let i=1;i<length;i+=6) {
    const [count,,quality,seeders,grade]=fields.slice(i,i+6);
    if (count<1 || quality>7 || seeders<3 || grade<1 || grade>7) return null;
  }
  const describe=([n,res,quality,seeds,grade,matches])=>{
    const evidence=['','prior unlinked delivery','registration unknown','group coverage only','partial match',
      matches+' sampled matches','likely file matches','previously verified files'][grade];
    return [n+(n===1?' episode':' episodes'),res?res+'p':'resolution unknown',[3,5,7].includes(quality)?'BD':null,
      seeds+' reported seeders',evidence].filter(Boolean).join(', ');
  };
  if(single)return 'Auto chose '+describe(fields.slice(1))+'. '+single;
  const reason=reasons[fields[0]-1];
  if(reason==='also inspected')return 'Auto chose '+describe(fields.slice(1))+'. Another inspected option for the same episodes had '+describe(fields.slice(7))+'.';
  return 'Auto chose '+describe(fields.slice(1))+'.'+(reason&&fields.length===13?
    ' Next option had '+describe(fields.slice(7))+'. Decision based on '+reason+'.':'');
}
