import { filmCollectionLabel } from './film-editions.mjs';

// Presentation only: never turn an aggregate item count (which may include
// Specials) into a regular-episode coverage claim.
export function validRegularCoverage(value) {
  if(!value||!['total','verified','aired','verifiedAired','upcoming','undated'].every(key=>Number.isSafeInteger(value[key])&&value[key]>=0&&value[key]<=10000))return false;
  if(value.specialTotal!==undefined||value.specialVerified!==undefined){if(!Number.isSafeInteger(value.specialTotal)||!Number.isSafeInteger(value.specialVerified)||value.specialTotal<0||value.specialTotal>10000||value.specialVerified<0||value.specialVerified>value.specialTotal)return false;}
  return value.total>0&&value.verified<=value.total&&value.verifiedAired<=value.aired&&value.verifiedAired<=value.verified&&value.aired+value.upcoming+value.undated===value.total;
}
export function catalogueAvailability(presence, releaseStatus='', kind=null) {
  if(!presence||presence.state!=='in_library')return null;
  const coverage=presence.regularCoverage;
  if(!validRegularCoverage(coverage)){
    const count=presence.verifiedEpisodeCount;
    if(Number.isSafeInteger(count)&&count>0){
      // The saved count can include films or Specials as well as episodes.
      return {text:`${count} item${count===1?'':'s'} verified in Plex`,state:'available'};
    }
    return {text:'In library',state:'unknown'};
  }
  const {total,verified,aired,verifiedAired,upcoming}=coverage;
  const alternate=Number.isSafeInteger(coverage.alternateVerified)&&coverage.alternateVerified>0&&
    coverage.alternateVerified<=10000;
  if ((coverage.kind??kind)==='movie') {
    if (coverage.filmCollection === true && total > 1 && verified > 0) {
      if (aired > 0 && aired < total && verified === verifiedAired) {
        const pending = [upcoming && upcoming+' upcoming',coverage.undated && coverage.undated+' undated'].filter(Boolean);
        return {text: `${verified}/${aired} released films available · ${pending.join(' · ')}`,
          state:verified===aired?'available':'partial'};
      }
      return {text:filmCollectionLabel(verified,total),state:verified===total?'available':'partial'};
    }
    if (coverage.filmAvailable === true ||
        coverage.filmAvailable === undefined && total === 1 && verified === 1) {
      return {text:'Film available',state:'available'};
    }
    if (verified>0) return {text:`${verified} film entr${verified===1?'y':'ies'} available`,state:'partial'};
    if (alternate) return {text:'Alternate entry available · Main film unverified',state:'partial'};
    return {text:'No verified film match',state:'unknown'};
  }
  const ongoing=['ongoing','airing','releasing','currentlyairing'].includes(String(releaseStatus).replace(/[^a-z]/gi,'').toLowerCase());
  if (Number.isSafeInteger(coverage.declaredTotal) && coverage.declaredTotal > total) {
    if (aired > 0 && (upcoming || coverage.undated)) return {
      text: `${verifiedAired}/${aired} aired available · ${total} of ${coverage.declaredTotal} listed`, state:'partial'};
    return {text: 'Episode list incomplete · '+verified+'/'+total+' listed playable',state:'partial'};
  }
  if (coverage.legacyRoster === true && verified > 0) {
    return {text:`${verified} episode${verified===1?'':'s'} verified in Plex`,state:'available'};
  }
  if (alternate && verified===0) return {text:'Alternate entry available · Regular episodes unverified',state:'partial'};
  if((ongoing||upcoming>0||coverage.undated>0)&&aired>0){
    return verifiedAired===aired?{text:`All ${aired} aired episodes available`,state:'available'}:
      verifiedAired>0?{text:`Partial · ${verifiedAired}/${aired} aired available`,state:'partial'}:
        {text:'No verified match for aired episodes',state:'unknown'};
  }
  return verified===total?{text:`${verified}/${total} episodes available`,state:'available'}:
    verified>0?{text:`Partial · ${verified}/${total} episodes`,state:'partial'}:
      {text:'No verified match for regular episodes',state:'unknown'};
}
