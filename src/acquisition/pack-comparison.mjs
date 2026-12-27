const reasons=['eligibility','resolution','file evidence','previous identification',
  'source quality','supply tier','release evidence','more matching episodes',
  'trusted listing','subtitle hint','dual audio hint','reported seeders','smaller size','equivalent options'];

export function reasonCode(reason){ return reasons.indexOf(reason)+1; }
export function decodePackComparison(fields){
  if(![7,13].includes(fields.length)||!fields.every(Number.isSafeInteger))return null;
  const describe=([n,res,quality,seeds,grade,matches])=>{
    const evidence=['','prior miss','registration unknown','group coverage only','partial match',
      matches+' sampled matches','likely file matches','previously verified files'][grade];
    return [n+' episodes',res?res+'p':'resolution unknown',[3,5,7].includes(quality)?'BD':null,
      seeds+' reported seeders',evidence].filter(Boolean).join(', ');
  };
  const reason=reasons[fields[0]-1];
  return 'Auto chose '+describe(fields.slice(1))+'.'+(reason&&fields.length===13?
    ' Next option had '+describe(fields.slice(7))+'. Decision based on '+reason+'.':'');
}
