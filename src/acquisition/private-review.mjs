import { randomBytes } from 'node:crypto';
import { assessRelease, compareReleases } from './release-preference.mjs';
import { matchesReleaseFilters } from '../web/public/release-choice-fields.mjs';

const held=reason=>({state:'held',reason});
const hashPattern=/^[a-f0-9]{40}$/;

// A preview is not acquisition permission. Only a live confirmation can
// schedule a hash-specific search. The normal worker still owns claim transfer.
export function createPrivateReview({ledger,discover,inspect,registered,authorize,verifyScope,now=Date.now}){
  const previews=new Map();
  const busy=new Set();
  return async function review({attemptId,actorId,authorizeAction,action,confirmation}){
    const current=()=>authorizeAction?.()===true && ledger.privateImportReview(attemptId);
    const row=current();
    if (!row?.confirmation || !['preview','replace'].includes(action))return held('not_in_review');
    const input={attemptId,actorId,confirmation:row.confirmation};
    if(row.manual){
      if(action!=='replace'||confirmation!==row.confirmation)return held('not_in_review');
      return ledger.confirmPrivateRecovery({...input,nowMs:now()});
    }
    const confirm=action==='replace';
    const prior=confirm?previews.get(confirmation):null;
    const valid=()=>!confirm || (prior && prior.actorId===actorId && prior.expires>now() &&
      prior.revision===row.confirmation && prior.attemptId===attemptId);
    if(!valid() || !confirm && confirmation!==row.confirmation)return held('not_in_review');
    if(busy.has(attemptId)||busy.size>=2)return held('recovery_busy');
    if(confirm)previews.delete(confirmation);
    busy.add(attemptId);
    try{
      const {episodeId,requestId,anidbId,torrent}=row;
      const scope={attemptId,requestId,anidbId,episodeIds:[episodeId]};
      const unchanged=()=>valid() && current()?.confirmation===row.confirmation;
      if(!await authorize(scope)||!unchanged())return held('not_in_review');
      const result=await discover({requestId,searchTargetEpisodeId:episodeId});
      if(result?.state!=='candidates'||result.requestId!==requestId||result.anidbId!==anidbId||
        !Array.isArray(result.items)||result.items.length>50)return held('release_search_unavailable');
      const preference=JSON.parse(row.control??'null')?.preference;
      const audio=preference?.audio==='japanese'?'japanese_dual':preference?.audio;
      const items=result.items.filter(c=>(!audio||matchesReleaseFilters(c,{quality:'all',audio})) &&
        (!prior || prior.indexerId===c.indexerId && prior.guid===c.guid) && assessRelease(c).eligible);
      const offlineCache=new Map();
      for(const candidate of items.sort((a,b)=>compareReleases(a,b)).slice(0,6)){
        if(!unchanged())return held('not_in_review');
        const p=await inspect({requestId,candidate,offlineCache});
        if(p?.state!=='preflight'||p.anidbId!==anidbId||p.requestId!==requestId||
          !hashPattern.test(p.torrentHash)||p.torrentHash===torrent||p.bonusFiles?.length||
          p.files?.length!==1||p.episodeIds?.length!==1||p.episodeIds[0]!==episodeId)continue;
        const file=p.files[0];
        if(file.episodeIds?.length!==1||file.episodeIds[0]!==episodeId||file.scope ||
          !Number.isSafeInteger(file.size)||file.size<=0||!Number.isSafeInteger(candidate.indexerId))continue;
        const ed2k=await registered({requestId,anidbId,file});
        if(typeof ed2k!=='string'||!/^[0-9A-F]{32}$/.test(ed2k))continue;
        if(!unchanged())return held('not_in_review');
        const preview={hash:p.torrentHash,bytes:file.size,seeders:candidate.seeders,indexerId:candidate.indexerId};
        if(!confirm){
          const token=randomBytes(32).toString('hex');
          previews.set(token,{...preview,ed2k,guid:candidate.guid,attemptId,actorId,
            revision:row.confirmation,expires:now()+120000});
          while(previews.size>32)previews.delete(previews.keys().next().value);
          return {state:'preview',...preview,confirmation:token};
        }
        if(prior.hash!==preview.hash||prior.bytes!==file.size||prior.ed2k!==ed2k)return held('replacement_changed');
        if(!await verifyScope(scope,torrent,preview.hash)||!await authorize(scope)||!unchanged())return held('recovery_scope_unverified');
        return ledger.confirmPrivateRecovery({...input,nowMs:now(),torrentHash:preview.hash});
      }
      return held(confirm?'replacement_changed':'no_verified_alternative');
    }finally{busy.delete(attemptId)}
  };
}
