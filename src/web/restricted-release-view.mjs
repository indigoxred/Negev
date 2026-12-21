import { correspondenceLevel } from '../acquisition/release-selection.mjs';
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const candidateView=(candidate,index=0)=>{
 const resolution=Number.isSafeInteger(candidate?.resolution)&&candidate.resolution>0?candidate.resolution:null;
 const source=['Blu-ray','WEB','DVD','TV'].includes(candidate?.source)?candidate.source:'Not advertised';
 return {...pick(candidate,['token','indexerId','size','seeders']),
  ...(/^[a-f0-9]{64}$/.test(candidate?.guid??'')?{guid:candidate.guid}:{}),
  title:`Release ${index+1} · identity not verified`,metadataHidden:true,
  group:'Not advertised',groupRegistration:null,source,resolution,
  qualityLabel:[source==='Not advertised'?null:source,resolution?`${resolution}p`:null].filter(Boolean).join(' ')||'Not specified',
  evidence:'unverified',coverage:'Inspect files to check requested coverage',coverageKind:'unknown',
  audio:'unknown',audioLabel:'Not verified',languageHints:'Not verified',
  eligible:candidate?.eligible===true,reason:candidate?.eligible===true?null:'Release unavailable',
  indexer:`Indexer ${Number.isSafeInteger(candidate?.indexerId)?candidate.indexerId:'unknown'}`};
};

// Requested coverage alone is not identity proof. Reveal only previously
// verified requested members; never expose names from predictions or rejection.
const inspectionView=(value,targets)=>{
 const files=value?.state==='preflight'&&Array.isArray(value.files)?value.files.filter(file=>
  Array.isArray(file?.episodeIds)&&file.episodeIds.length>0&&file.episodeIds.every(id=>targets.has(id))&&
  value.correspondence?.files?.some(proof=>proof.name===file.name&&proof.size===file.size&&proof.state==='previously_verified'))
  .map(file=>pick(file,['name','size','episodeIds'])):[];
 const correspondence=Array.isArray(value?.correspondence?.files)?value.correspondence.files
  .filter(proof=>files.some(file=>file.name===proof.name&&file.size===proof.size))
  .map(proof=>pick(proof,['name','size','state'])):[];
 return {...pick(value,['state','requestId','selectionStatus','reason','coverage','selectedExtraCoverage']),
  files,metadataHidden:true,registration:correspondenceLevel(value),
  ...(Array.isArray(value?.episodeIds)?{episodeIds:value.episodeIds.filter(id=>targets.has(id))}:{}),
  ...(value?.correspondence?{correspondence:{files:correspondence}}:{})};
};
const selectionView=(value,targets)=>value?{candidate:candidateView(value.candidate),
 preview:inspectionView({...value.preview,state:'preflight'},targets),registration:value.registration}:undefined;
const waitView=value=>({...pick(value,['audio','firstSeenMs','deadlineMs']),groupHidden:Boolean(value.group)});
const preferenceView=value=>({...pick(value,['audio']),groupHidden:Boolean(value.group)});
export function restrictedHistoryReleaseView(value){
 return {...value,...(value.preferredWait?{preferredWait:waitView(value.preferredWait)}:{}),
  ...(value.releasePreference?{releasePreference:preferenceView(value.releasePreference)}:{})};
}

export function restrictedReleaseView(value,savedRequest){
 const targets=new Set(savedRequest?.episodeIds??[]);
 const result=pick(value,['state','requestId','created','normalRequestId','intentId','previewId','queued','reason','waitingFor','exhaustive','filteredOut',
  'nextOffset','releaseState','completedSeries','confirmedAiring','searchIncomplete']);
 result.metadataRestricted=true;
 if(value?.reselectionRequired===true)result.reselectionRequired=true;
 if(value&&'preferredGroup' in value)result.preferredGroupHidden=Boolean(value.preferredGroup);
 if(value?.preferredWait)result.preferredWait=waitView(value.preferredWait);
 if(value?.context){
  result.context={...pick(value.context,['completedSeries','confirmedAiring']),metadataRestricted:true,
   ...(value.context.reselectionRequired===true?{reselectionRequired:true}:{}),
   preferredGroupHidden:Boolean(value.context.preferredGroup)};
  if(value.context.preferredWait)result.context.preferredWait=waitView(value.context.preferredWait);
 }
 if(Array.isArray(value?.items))result.items=value.items.map(candidateView);
 if(Array.isArray(value?.files)||['preflight','inspection'].includes(value?.state))return inspectionView(value,targets);
 if(value?.control){
  result.control=pick(value.control,['mode','phase','revision','expiresMs','resumeAuto']);
  if(value.control.preference)result.control.preference=preferenceView(value.control.preference);
  if(value.control.selection)result.control.selection=selectionView(value.control.selection,targets);
  if(value.control.proposal)result.control.proposal={
   registered:selectionView(value.control.proposal.registered,targets),better:selectionView(value.control.proposal.better,targets),
   benefit:'An alternative release is available'};
 }
 return result;
}
