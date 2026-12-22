import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {resolve,sep} from 'node:path';
import {publishedFileName} from '../acquisition/published-file-name.mjs';

const hold=safetyCause=>({state:'held',reason:'import_activity_unverified',safetyCause});
export async function observeStallImport(input,readActivity,inspect){
  const scope={...input,emptyRecovery:true};
  const sample=async()=>{
    try{return await readActivity(true,scope);}catch{return null;}
  };
  const before=await sample();
  if(before?.state!=='quiet_observed'||!before.fingerprint)return hold(before?.safetyCause??2);
  const result=await inspect();
  if(result?.state==='held')return result;
  const after=await sample();
  if(after?.state!=='quiet_observed')return hold(100+(after?.safetyCause??2));
  if(before.fingerprint!==after.fingerprint)return hold(105);
  if(JSON.stringify(before.unrelatedPendingKeys)!==JSON.stringify(after.unrelatedPendingKeys))return hold(106);
  return result;
}

// An import remnant can outlive a complete, fully linked publication. A name,
// size or old inode cannot identify it. Compare to Shoko's exact file once
// per physical revision and retain only a bounded local result.
export function createResidualVerifier({root,now,readFile}){
  const cache=new Map();
  let nextRead=0;
  return async (disk,file,{fileId,anidbId,episodeId})=>{
    let handle;
    try{
      const path=resolve(root,disk.relativePath);
      if(!path.startsWith(root+sep)||disk.relativePath.split('/').some(s=>!s||s==='.'||s==='..')||
         disk.size!==file.size||disk.size<1||disk.size>4*1024**3||await realpath(path)!==path)return false;
      handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const st=await handle.stat({bigint:true});
      if(!st.isFile()||st.nlink!==1n||st.size!==BigInt(disk.size)||String(st.mtimeNs)!==file.mtimeNs||
         Number(st.ctimeNs/1000000n)!==disk.changedAtMs||Number(st.mtimeNs/1000000n)!==disk.modifiedAtMs||
         !(Math.max(disk.modifiedAtMs,disk.changedAtMs)<=now()-86400000))return false;
      const key=[fileId,anidbId,episodeId,st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':');
      if(cache.has(key))return cache.get(key);
      if(now()<nextRead)return false;
      nextRead=now()+120_000;
      const row=await readFile(fileId);
      const series=row?.SeriesIDs?.[0];
      const hashes=row?.Hashes?.filter(h=>h.Type==='SHA1');
      if(row?.ID!==fileId||row.Size!==disk.size||row.IsIgnored!==false||
         row.SeriesIDs?.length!==1||series?.SeriesID?.AniDB!==anidbId||
         series.EpisodeIDs?.length!==1||series.EpisodeIDs[0]?.AniDB!==episodeId||
         !row.Locations?.some(l=>l.IsAccessible===true)||hashes?.length!==1||
         !/^[a-f0-9]{40}$/i.test(hashes[0].Value))return false;
      const digest=createHash('sha1');
      for await(const chunk of handle.createReadStream({autoClose:false,highWaterMark:1024*1024,
        end:disk.size-1,signal:AbortSignal.timeout(90_000)}))digest.update(chunk);
      const after=await handle.stat({bigint:true});
      if(after.ctimeNs!==st.ctimeNs||after.mtimeNs!==st.mtimeNs||after.size!==st.size)return false;
      const same=digest.digest('hex')===hashes[0].Value.toLowerCase();
      if(cache.size>=16)cache.delete(cache.keys().next().value);
      cache.set(key,same);
      return same;
    }catch{return false;}finally{await handle?.close();}
  };
}

export async function settledRemnants({inventory,items,getPureMove,verifyResidual,ownedSubtree,target}){
  const settled=new Set();
  for(const disk of inventory.files){
    const [root,prefix]=disk.relativePath.split('/');
    const id=Number(/^negev-([1-9][0-9]*)-[a-f0-9]{16}$/.exec(prefix)?.[1]);
    if(root!==ownedSubtree||!Number.isSafeInteger(id)||
       items.some(r=>r.Locations?.some(l=>l.RelativePath?.replace(/^\//,'')?.startsWith(root+'/'+prefix+'/'))))continue;
    const move=getPureMove(id);
    const m=move?.manifest;
    if(move?.status!=='published_observed'||m?.attemptId!==id||m.holdingPath.split('/').at(-1)!==prefix||
       prefix!=='negev-'+id+'-'+m.torrentHash.slice(0,16)||m.files.some(f=>f.scope==='bonus'||
         f.episodeIds?.some(e=>target.episodeIds.includes(e))))continue;
    const file=m.files.find(f=>root+'/'+prefix+'/'+publishedFileName(f)===disk.relativePath);
    if(file?.episodeIds?.length===1 && await verifyResidual(id,disk,file))settled.add(disk.relativePath);
  }
  return settled;
}
