import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function reconcile(original, findings, count=927){
 const seen=new Set(),totals={},out=[];
 if(original.length!==count||findings.size!==count)throw Error('Incomplete comparison');
 for(const row of original){
  const key=row.a+':'+row.id, f=findings.get(key);
  if(seen.has(key)||!Number.isSafeInteger(row.a)||!Number.isSafeInteger(row.id)||!row.original||
    !f?.evidence||!f.action||!Number.isFinite(Date.parse(f.date))||!f.current||
    typeof f.resolved!=='boolean'||f.resolved!==f.current.startsWith('Verified • ')||
    (/alternate|combined/i.test(row.classification)&&/no match/i.test(f.current)&&!f.withdrawal))
    throw Error('Invalid comparison '+key);
  seen.add(key);
  out.push({a:row.a,id:row.id,title:row.title,num:row.num,original:row.original,previous:row.classification,...f});
  totals[f.current]=(totals[f.current]??0)+1;
 }
 if(Object.values(totals).reduce((a,b)=>a+b,0)!==count)throw Error('Unbalanced');
 return {out,totals};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [old,current,destination]=process.argv.slice(2);
 const load=p=>readFileSync(p,'utf8').trim().split(/\r?\n/).map(JSON.parse);
 const observations=load(current), by=new Map(observations.map(({a,id,...f})=>[a+':'+id,f]));
 if(by.size!==observations.length)throw Error('Duplicate decision');
 const {out,totals}=reconcile(load(old),by);
 writeFileSync(destination,out.map(x=>JSON.stringify(x)).join('\n')+'\n',{flag:'wx'});
 console.log(totals);
}
