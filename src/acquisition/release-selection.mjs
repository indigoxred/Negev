import { subtitleAssociatedWithVideo } from './exclusive-subtitle-names.mjs';
import { hasSeriesBasenames } from './selected-file-evidence.mjs';
import { reasonCode, singleReason } from './pack-comparison.mjs';
import { transientInspectionFailure } from './quality-inspection-retry.mjs';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { compareAudioHint, assessListing, assessRelease, listingIdentityOrder, compareReleases, compareReleaseRecognitionTier } from './release-preference.mjs';
import { releaseFacts, matchesReleaseFilters, validReleaseFilters, DEFAULT_RELEASE_FILTERS } from '../web/public/release-choice-fields.mjs';
import { inferReleaseState, parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { validPreferredGroup } from './preferred-release.mjs';
import { recoveryCovers } from '../requests/manual-recovery.mjs';
import { hasFutureOnlyConsent, needsFutureOnlyReconfirmation } from './release-control.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held=reason=>({state:'held',reason});
const heldAfter = heldReporter('acquisition/release-selection');
// Display-only identity for browser deduplication, not a provider descriptor or
// acquisition receipt. The process-local key keeps even guessable GUIDs private.
// Receipt validation and durable acquisition continue using the private candidate.
const publicIdentityKey = randomBytes(32);
export function publicRelease(c) {
  const title=c.title;
  const {state,evidence,assessment}=assessListing(c,{manual:true});
  const {facts,language}=evidence;
  const hint=evidence.coordinates.coverage;
  const coverage=hint.kind==='single_episode'?`Episode ${hint.episodeNumber} advertised; inspect file coverage`:
    hint.kind==='advertised_pack'?'Season pack advertised; inspect file coverage':'Coverage unknown; inspect files';
  const guid=createHmac('sha256',publicIdentityKey)
    .update(JSON.stringify([c.indexerId,c.guid])).digest('hex');
  return {guid,indexerId:c.indexerId,title,size:c.size,seeders:c.seeders??null,
    evidence:'unverified',group:facts.group??'Not advertised',
    source:facts.source==='BD'?'Blu-ray':facts.source??'Not advertised',
    resolution:facts.resolution,coverage,coverageKind:hint.kind,audio:facts.audio,audioLabel:facts.audioLabel,
    qualityLabel:[facts.source,facts.resolution?`${facts.resolution}p`:null].filter(Boolean).join(' ')||'Not specified',
    indexer:typeof c.indexer==='string'?c.indexer.slice(0,120):`Indexer ${c.indexerId}`,
    languageHints:language.reason==='no_english_subtitles'?'No English subtitles advertised':
      facts.audio==='other'?'Incompatible audio advertised':
      facts.audio==='dual'?'Dual audio advertised; subtitles unverified':
      facts.audio==='english'?'English dub advertised; Japanese audio not advertised':
      facts.audio==='japanese'?'Japanese audio advertised; tracks unverified':
      assessment.subtitleHint?'English subtitle hint advertised; tracks unverified':'Languages not advertised',
    eligible:state==='inspect',reason:assessment.reason};
}
const fileCorrespondence = (preview, file) => preview.correspondence?.files?.find(
  entry => entry.name === file.name && entry.size === file.size)?.state;
const knownMatch = state => state === 'likely' || state === 'previously_verified';
export function correspondenceLevel(preview) {
  const files=preview?.files;
  if (!files?.length) return 'unknown';
  const states=files.map(f=>fileCorrespondence(preview,f));
  return states.every(s=>s==='previously_verified')?'confirmed':
    states.every(knownMatch)?'likely':'unknown';
}
// A provider response matched to every selected file is stronger than
// source/peer labels. A registry CRC match stays 'likely' in member UI.
export function fullRegistration(preview) {
  return correspondenceLevel(preview)==='confirmed' ||
    (correspondenceLevel(preview)==='likely' && preview.files.every(f=>
      preview.correspondence.files.some(row=>row.name===f.name && row.size===f.size &&
        Number.isSafeInteger(row.anidbFileId) && row.anidbFileId>0 &&
        ['likely','previously_verified'].includes(row.state) &&
        Array.isArray(row.episodeIds) && row.episodeIds.length===f.episodeIds.length &&
        f.episodeIds.every(id=>row.episodeIds.includes(id)))));
}
const coverageKey=s=>[...s.preview.episodeIds].sort((a,b)=>a-b).join(',');
// Ranking only. Partial correspondence never changes the displayed proof
// level or the identity required for any selected file.
export function recognitionRank(preview) {
  const level = correspondenceLevel(preview);
  if (level === 'confirmed') return 3;
  if (level === 'likely') return 2;
  return preview?.files?.some(f => knownMatch(fileCorrespondence(preview,f))) ? 1 : 0;
}
// Compare only the existing evidence for the same targets. A multipart episode
// counts once and only when every selected part has matching evidence.
function matchedEpisodeCount(preview) {
  const matched = new Set(), missing = new Set();
  for (const file of preview.files) {
    const ids = knownMatch(fileCorrespondence(preview, file)) ? matched : missing;
    for (const id of file.episodeIds ?? []) ids.add(id);
  }
  return preview.episodeIds.filter(id => matched.has(id) && !missing.has(id)).length;
}
export function cleanPackSample(preview) {
  return preview.completeSeason===true && preview.correspondence?.state==='partial' &&
    preview.correspondence.examinedMatches>=8 && preview.correspondence.sampledPackLength===preview.files.length && preview.files.length>8 &&
    preview.files.length===preview.episodeIds.length;
}
export function strongerPartialMatch(next, prior) {
  return compareReleaseRecognitionTier(next.candidate,prior.candidate)===0 &&
    assessRelease(next.candidate).quality === assessRelease(prior.candidate).quality &&
    matchedEpisodeCount(next.preview) > matchedEpisodeCount(prior.preview);
}
// Discovery hints have served their purpose once a descriptor is mapped.
// Cursor grades only prioritize fresh inspections. Never submit from a grade.
export function packGrade(preview, missed) {
  if (fullRegistration(preview)) return correspondenceLevel(preview)==='confirmed'?7:6;
  if (missed) return 1;
  if (cleanPackSample(preview)) return 5;
  if (recognitionRank(preview)) return 4;
  return preview.seasonGroup ? 3 : 2;
}

// Never infer registration from a successful filename prediction.
export function compareFilenameContext(a,b) {
  if(!a?.preview || !b?.preview || a.missed || b.missed ||
     packGrade(a.preview)!==2 || packGrade(b.preview)!==2 ||
     coverageKey(a)!==coverageKey(b) || !assessRelease(a.candidate).eligible ||
     compareReleases(a.candidate,b.candidate)!==0 ||
     compareReleases(a.candidate,b.candidate,{preferSeasonPack:true})!==0)return 0;
  const score=p=>p.shokoPreviewConflict?0:p.shokoPreview==='exact'?2:Number(hasSeriesBasenames(p));
  return score(b.preview)-score(a.preview);
}

// Freeze the comparison policy for the entire inspected set. Switching
// policies pair by pair would let an unlike third offer create a cycle.
export function comparablePackEvidence(options) {
  if(options.length<2)return false;
  const first=options[0], ref=first.preview;
  const grade=packGrade(ref,first.missed);
  if(![2,6,7].includes(grade) || !['exact','uncertain'].includes(ref.shokoPreview) ||
     !ref.identityTitle || !ref.episodeIds.length || !ref.files?.length)return false;
  const coverage=coverageKey(first), facts=assessRelease(first.candidate);
  const named=hasSeriesBasenames(ref);
  const tracks=new Set(options.map(item=>releaseFacts(item.candidate.title).audio));
  if(tracks.size!==2 || !tracks.has('japanese') || !tracks.has('dual'))return false;
  return options.every(item=>{
    const {candidate,preview,missed}=item;
    const other=assessRelease(candidate);
    return other.eligible && preview.anidbId===ref.anidbId && preview.requestId===ref.requestId &&
      preview.files?.length===ref.files.length && !preview.activeEpisodeIds?.length &&
      !preview.correspondence?.files?.some(file=>file.reason &&
        !['no_advertised_checksum','registry_no_row'].includes(file.reason)) &&
      !preview.bonusFiles?.length && !preview.seasonPartition && preview.completeSeason && preview.state==='preflight' &&
      /^[a-f0-9]{40}$/i.test(preview.torrentHash) && !missed && !preview.shokoPreviewConflict &&
      preview.shokoPreview===ref.shokoPreview && preview.identityTitle===ref.identityTitle &&
      hasSeriesBasenames(preview)===named && packGrade(preview)===grade && coverageKey(item)===coverage &&
      other.resolution===facts.resolution && other.quality===facts.quality && other.supplyTier===facts.supplyTier;
  });
}

export function chooseInspectedPack(options, fallback) {
  if(!comparablePackEvidence(options))return fallback ?? options.toSorted(comparePacks)[0];
  return options.toSorted((a,b)=>packDecision(a,b,true)[0])[0];
}

export function packDecision(a,b,aligned=false) {
  const x=assessRelease(a.candidate), y=assessRelease(b.candidate);
  const left=a.grade??packGrade(a.preview,a.missed), right=b.grade??packGrade(b.preview,b.missed);
  const matched=left===4 && right===4 && a.preview && b.preview;
  const criteria=[
    [Number(y.eligible)-Number(x.eligible),'eligibility'],
    [y.resolution-x.resolution,'resolution'],
    [Math.max(right,4)-Math.max(left,4),'file evidence'],
    [Number(left===1)-Number(right===1),'previous identification'],
    [y.quality-x.quality,'source quality'],
    [y.supplyTier-x.supplyTier,'supply tier'],
    [right-left,'release evidence'],
    [matched ? matchedEpisodeCount(b.preview)-matchedEpisodeCount(a.preview):0,'more matching episodes'],
    [Number(y.trusted)-Number(x.trusted),'trusted listing'],
    [Number(y.subtitleHint)-Number(x.subtitleHint),'subtitle hint'],
    [aligned?compareAudioHint(x,y):-compareAudioHint(x,y),aligned?'Japanese audio hint':'dual audio hint'],
    [y.seeders-x.seeders,'reported seeders'],
    [(a.candidate.size??0)-(b.candidate.size??0),'smaller size'],
    [left===2&&right===2?compareFilenameContext(a,b):0,'filename context']
  ];
  return criteria.find(([n])=>n)??[0,'equivalent options'];
}

// Compact numeric fields in the existing bounded decision history. No
// descriptor URLs, titles, file names or indexer credentials.
export function comparisonFields(selected,others,comparedPacks=true,rechecked=false,completeInspection=true){
  const alternatives=others.filter(s=>s.candidate!==selected.candidate && s.preview.torrentHash && selected.preview.torrentHash);
  const comparable=alternatives.filter(s=>coverageKey(s)===coverageKey(selected));
  const singleCode=rechecked ? singleReason.recheck : comparable.length ? singleReason.sameTorrent :
    alternatives.length ? singleReason.otherCoverage : singleReason.sole;
  const aligned=comparedPacks && completeInspection && comparablePackEvidence(others);
  const second=comparable.filter(s=>s.preview.torrentHash.toLowerCase()!==selected.preview.torrentHash.toLowerCase())
    .sort((a,b)=>packDecision(a,b,aligned)[0])[0];
  const describe=s=>{
    const a=assessRelease(s.candidate);
    return [s.preview.episodeIds.length,a.resolution,a.quality,a.seeders,packGrade(s.preview,s.missed),
      s.preview.correspondence?.examinedMatches??0];
  };
  return [second?reasonCode(selected.comparisonReason??(comparedPacks?packDecision(selected,second,aligned)[1]:'also inspected')):singleCode,
    ...describe(selected),...(second?describe(second):[])];
}
export function comparePacks(a,b) { return packDecision(a,b)[0]; }

// Use the original eligible winner as a fixed reference. Pairwise proximity
// comparisons can cycle when three adjacent sizes are nearly equal.
export function recognitionOpportunity(first,second,registered) {
  const base=assessRelease(first),facts=assessRelease(second);
  if(!base.eligible || !facts.eligible || facts.quality<base.quality ||
     facts.supplyTier<base.supplyTier || base.trusted&&!facts.trusted ||
     base.dualAudio&&!facts.dualAudio || base.subtitleHint&&!facts.subtitleHint)return false;
  if(registered)return base.resolution===1440 && facts.resolution===1080;
  // A prediction is weaker than registration. Only allow one peer and
  // one percent additional size inside the same existing quality tiers.
  return base.resolution>0 && facts.resolution===base.resolution &&
    facts.quality===base.quality && facts.supplyTier===base.supplyTier &&
    facts.seeders>=base.seeders-1 && Number.isSafeInteger(first.size) && first.size>0 &&
    Number.isSafeInteger(second.size) && second.size>0 && second.size<=first.size*1.01;
}

function predictedMember(preview,file) {
  return preview.correspondence?.files?.some(row=>row.name===file.name && row.size===file.size &&
    row.state==='filename_prediction' && row.basis==='shoko_filename_prediction' &&
    row.registration==='unknown' && row.reason==='no_advertised_checksum');
}

// Compare only the bounded inspected set, never an unvisited alternative.
// Each alternative must cover the entire remainder, with the same evidence.
// An existing claim excludes a file from this decision, never proves it.
export function residualPackChoice(head,inspected,missingIds,accountedWindow=false) {
  if(inspected.length<2 || inspected.length>50 || inspected[0].candidate!==head.candidate || head.missed)return head;
  const old=inspected[0];
  // A fully inspected single can duplicate one member of the remainder.
  // It cannot establish coverage or stand in for a pack. Keep it in the
  // evidence checks below, including paired subtitle roles and byte sizes.
  const single=p=>p.episodeIds.length===1 && !p.activeEpisodeIds?.length;
  const next=inspected.find(item=>!item.preview.activeEpisodeIds?.length && !single(item.preview));
  if(!next || next===old)return head;
  const repeated=inspected.slice(1).some(item=>item.preview.activeEpisodeIds?.length);
  if(repeated && (!accountedWindow || old.preview.shokoPreview!=='exact'))return head;
  const a=old.preview,b=next.preview;
  // Equal complete predictions may break a coverage tie. They are not
  // registered identities. Never compare them with missing predictions.
  const predicted=a.shokoPreview==='exact';
  if(!predicted && inspected.length>5)return head;
  const count=b.episodeIds.length;
  const claimed=new Set(a.activeEpisodeIds);
  if(!claimed.size || claimed.size!==a.activeEpisodeIds.length || count<2 || count>24 ||
     !a.episodeIds.length || a.episodeIds.length>=count || a.episodeIds.length+claimed.size!==count ||
     !a.torrentHash)return head;
  const target=new Set(missingIds.filter(id=>!claimed.has(id)));
  if(target.size!==count || !a.episodeIds.every(id=>target.has(id)))return head;
  const hashes=new Set([a.torrentHash.toLowerCase()]);
  for(const other of inspected.slice(1)){
    const p=other.preview;
    const hash=p.torrentHash?.toLowerCase();
    const partial=p.activeEpisodeIds?.length>0;
    if(partial && (p.activeEpisodeIds.length!==claimed.size || new Set(p.activeEpisodeIds).size!==claimed.size ||
        !p.activeEpisodeIds.every(id=>claimed.has(id))))return head;
    if(single(p)){
      if(!accountedWindow || !predicted || !hash || hashes.has(hash) || !target.has(p.episodeIds[0]) ||
         p.seasonPartition || !p.files?.[0] || p.files[0].episodeIds?.[0]!==p.episodeIds[0])return head;
      hashes.add(hash);
      continue;
    }
    const expected=partial?a.episodeIds:b.episodeIds;
    if(!hash || hashes.has(hash) || p.episodeIds.length!==expected.length ||
       !p.episodeIds.every(id=>target.has(id) && expected.includes(id)) ||
       comparePacks(old,other) || compareReleases(old.candidate,other.candidate) ||
       compareReleases(old.candidate,other.candidate,{preferSeasonPack:true}))return head;
    hashes.add(hash);
  }

  const sizes=new Map();
  let disclosure,pattern,companions,packCaption;
  for(const {candidate,preview:p,packGroup,missed,untrimmed} of inspected){
    const one=single(p);
    const members=p.mappingFiles??p.files;
    const repeatedPartial=repeated && p.activeEpisodeIds?.length;
    if(repeatedPartial && (untrimmed?.files?.length!==count ||
        untrimmed.correspondence?.files?.length!==count))return head;
    const subs=p.subtitles??[];
    if(!Number.isSafeInteger(candidate.size) || candidate.size<1 ||
       packGroup || missed || p.completeSeason || p.bonusFiles?.length || p.unsentReplacements?.length ||
       p.packOwnedEpisodeIds?.length || p.shokoPreview!==(predicted?'exact':'uncertain') || p.shokoPreviewConflict ||
       packGrade(p)!==2 || p.identityTitle!==a.identityTitle || !hasSeriesBasenames(p) ||
       members.length!==(one?1:count) || subs.length>members.length*2 || p.files.length!==p.episodeIds.length ||
       p.correspondence?.files?.length!==p.files.length ||
       (predicted && !p.files.every(file=>predictedMember(p,file))) ||
       p.correspondence.files.some(row=>row.state!==(predicted?'filename_prediction':'unknown') || row.reason &&
         !['no_advertised_checksum','registry_no_row'].includes(row.reason)) ||
       candidate.seeders!==old.candidate.seeders || (!one && candidate.size!==old.candidate.size))return head;
    const {group,audio,source,resolution}=releaseFacts(candidate.title);
    const prefix=group?'['+group+'] ':'';
    const strip=text=>text.startsWith(prefix)?text.slice(prefix.length):text;
    let caption=strip(candidate.title);
    if(one){
      const number=/ - (\d{2,3})\.mkv$/.exec(members[0].name)?.[1];
      const coordinate=/ S(\d{2})E(\d{2,3}) /.exec(caption);
      if(!coordinate || coordinate[2]!==number ||
         candidate.size!==members[0].size+subs.reduce((sum,row)=>sum+row.size,0))return head;
      // Only the coverage marker may differ. All packs must still have
      // identical captions, including any batch qualifier.
      if(!['',' Batch',' Complete',' Complete Batch',' - Batch'].some(suffix=>
        caption.replace(coordinate[0],' S'+coordinate[1]+suffix+' ')===packCaption))return head;
      caption=packCaption;
      // Compare actual assessments without promoting a single to a pack.
      const base=assessRelease(old.candidate),facts=assessRelease(candidate);
      if(!facts.eligible || Object.keys(base).some(key=>base[key]!==facts[key]))return head;
    }
    packCaption??=caption;
    const label=JSON.stringify([caption,source,resolution,audio]);
    if((disclosure??=label)!==label)return head;
    const seen=new Set(),paired=new Set();
    for(const file of members){
      const match=/^(.+) - (\d{2,3})\.mkv$/.exec(strip(file.name));
      if(!match || (pattern??=match[1])!==match[1] || !Number.isSafeInteger(file.size) || file.size<1)return head;
      const roles=[];
      const stem=file.name.slice(0,-4);
      for(const sub of subs){
        if(!subtitleAssociatedWithVideo(sub.name,file.name))continue;
        if(!sub.name.startsWith(stem+'.') || paired.has(sub.name) ||
           !Number.isSafeInteger(sub.size) || sub.size<1)return head;
        roles.push([sub.name.slice(stem.length),sub.size]);
        paired.add(sub.name);
      }
      const shape=JSON.stringify(roles.sort().map(([role])=>role));
      if((companions??=shape)!==shape)return head;
      const retained=p.files.find(row=>row.name===file.name&&row.size===file.size);
      // Repeated partials must also agree on files removed by the claim
      // filter. Never infer the skipped episode from its displayed number.
      let member=retained;
      if(repeatedPartial){
        member=untrimmed.files.find(row=>row.name===file.name && row.size===file.size);
        if(!member || !predictedMember(untrimmed,file))return head;
        if(retained && retained.episodeIds?.[0]!==member.episodeIds?.[0])return head;
      }
      if(!member)continue;
      const id=member.episodeIds?.[0];
      const signature=JSON.stringify([match[2],file.size,roles]);
      if(member.episodeIds?.length!==1 || seen.has(id) || !(retained?p.episodeIds.includes(id):claimed.has(id)) ||
         (sizes.has(id)&&sizes.get(id)!==signature))return head;
      seen.add(id);
      sizes.set(id,signature);
    }
    if(seen.size!==(repeated&&!one?count:p.files.length) || paired.size!==subs.length)return head;
  }
  return next;
}

export function preferRecognition(reference,options) {
  if(!reference || reference.missed || packGrade(reference.preview)!==2)return reference;
  const peers=options.filter(other=>{
    if(other===reference || other.candidate===reference.candidate || other.missed ||
       other.preview.shokoPreviewConflict || !other.preview.torrentHash ||
       other.preview.torrentHash===reference.preview.torrentHash ||
       Boolean(other.preview.completeSeason)!==Boolean(reference.preview.completeSeason) ||
       coverageKey(other)!==coverageKey(reference))return false;
    const registered=fullRegistration(other.preview);
    if(!registered && (packGrade(other.preview)!==2 || reference.preview.shokoPreview==='exact' ||
        other.preview.shokoPreview!=='exact'))return false;
    return recognitionOpportunity(reference.candidate,other.candidate,registered);
  });
  return peers.sort((a,b)=>packGrade(b.preview)-packGrade(a.preview) ||
    comparePacks(a,b) || a.preview.torrentHash.localeCompare(b.preview.torrentHash))[0]??reference;
}

export function chooseReleaseProposal(selections,{allowPreference=true,completeInspection=true}={}) {
  const result=ordinaryProposal(selections,allowPreference && completeInspection);
  if(allowPreference && result.state==='selected')result.selection=preferRecognition(result.selection,selections);
  return result;
}

function ordinaryProposal(selections,allowPreference) {
  const packs=selections.filter(s=>s.preview.completeSeason && assessRelease(s.candidate).eligible);
  if(packs.length && packs.every(s=>coverageKey(s)===coverageKey(packs[0])))
    return {state:'selected',selection:allowPreference && packs.length===selections.length?chooseInspectedPack(packs):packs.sort(comparePacks)[0]};
  const ordered=selections.filter(s=>assessRelease(s.candidate).eligible)
    .sort((a,b)=>compareReleases(a.candidate,b.candidate));
  const first=ordered[0];
  const strongest=first?.missed ? ordered.find(s=>!s.missed &&
    coverageKey(s)===coverageKey(first) && assessRelease(s.candidate).resolution===
      assessRelease(first.candidate).resolution)??first : first;
  if (!strongest) return {state:'empty'};
  // Registration is a recognition preference, never permission to drop the
  // resolution or viability tier. Source improvements can be offered explicitly.
  const full=ordered.filter(s=>fullRegistration(s.preview) &&
    assessRelease(s.candidate).resolution===assessRelease(strongest.candidate).resolution &&
    coverageKey(s)===coverageKey(strongest));
  if(full.length)return {state:'selected',selection:full.find(s=>correspondenceLevel(s.preview)==='confirmed')??full[0]};
  const peers=ordered.filter(s=>(!s.missed || s===strongest) && compareReleaseRecognitionTier(strongest.candidate,s.candidate)===0 &&
    coverageKey(s)===coverageKey(strongest));
  const registered=peers.find(s=>correspondenceLevel(s.preview)==='confirmed') ??
    peers.find(s=>correspondenceLevel(s.preview)==='likely');
  if (!registered) {
    const sample=recognitionRank(strongest.preview)===0 && ordered.find(s=>
      !s.missed && cleanPackSample(s.preview) && coverageKey(s)===coverageKey(strongest) &&
      assessRelease(s.candidate).resolution===assessRelease(strongest.candidate).resolution);
    if(sample)return {state:'selected',selection:sample};
    const partial = peers.filter(s=>recognitionRank(s.preview)===1 &&
      assessRelease(s.candidate).quality===assessRelease(strongest.candidate).quality)
      .reduce((best, s) => !best || strongerPartialMatch(s, best) ? s : best, null);
    const preferred=partial??peers.reduce((best,s)=>compareFilenameContext(s,best)<0?s:best,strongest);
    return {state:'selected',selection:preferred};
  }
  const a=assessRelease(strongest.candidate),b=assessRelease(registered.candidate);
  const benefit=a.quality>b.quality?'Blu-ray source instead of the advertised web source':
    a.trusted&&!b.trusted?'Preferred trusted indexer source':
      a.seeders>=Math.max(10,b.seeders*3)?`More reported peers (${a.seeders} versus ${b.seeders})`:null;
  return strongest!==registered && benefit && correspondenceLevel(strongest.preview)==='unknown'
    ?{state:'proposal',registered,better:strongest,benefit}
    :{state:'selected',selection:registered};
}

// Candidate receipts are bounded and short-lived; the selected descriptor and
// exact torrent hash are persisted in the request ledger before any worker wake.
export function createReleaseSelection({requests,priorMiss,discoverCandidates,previewCandidate,
  readPublicCoverage,readRecoveryHints,loadDetail,verifyReleaseDates,legacyCopy=false,readGroupRegistry=async()=>null,suggestSubscription=()=>null,readReselectionRequired=()=>false,wake=()=>{},now=Date.now,
  today=()=>new Date(now()).toISOString().slice(0,10)}) {
  const receipts=new Map();
  const inFlight=new Map();
  const contexts=new Map();
  const contextReads=new Map();
  const snapshot=id=>requests.getReleaseControl(id,now());
  const save=(id,revision,next)=>requests.updateReleaseControl(id,revision,next,now());
  const remember=(id,request,releaseState)=>{
    contexts.set(id,{completedSeries:request.kind==='series'&&request.episodeIds.length>1&&releaseState==='completed',confirmedAiring:request.kind==='series'&&request.monitorFuture&&!request.watchClosed&&releaseState==='airing',until:now()+300_000});
    while(contexts.size>100)contexts.delete(contexts.keys().next().value);
  };
  const contextValue=(id,request,saved)=>{
    const control=snapshot(id);
    const suggested=!control.preference && saved?.confirmedAiring && !request.preview ? suggestSubscription(request) : null;
    return {
    ...(suggested?{suggested}:{}),
    completedSeries:saved?.completedSeries===true,
    confirmedAiring:saved?.confirmedAiring===true || Boolean(control.preference?.strict && request.monitorFuture && request.watchClosed && request.status==='held'),
    preferredWait:request?.preview?null:requests.getPreferredWait?.(id,now())??null,
    preferredGroup:control?.preference?.group??null,
    ...(!request?.preview && control?.mode==='manual' && control.phase==='chosen' &&
      readReselectionRequired(id)===true ? {reselectionRequired:true} : {}),
  };};
  const context=id=>{
    const request=requests.getRequest(id),saved=contexts.get(id);
    if(saved?.until>now())return Promise.resolve(contextValue(id,request,saved));
    if(contextReads.has(id))return contextReads.get(id);
    const pending=(async()=>{
      let state='unknown';try{if(loadDetail){const detail=await loadDetail({anidbId:request.anidbId,page:1});
        if(detail?.state==='details')state=inferReleaseState({...detail,today:new Date(now()).toISOString().slice(0,10)}).state;}}
      catch{/* Preference controls stay hidden until metadata is known. */}
      remember(id,request,state);
      return contextValue(id,request,contexts.get(id));
    })().finally(()=>contextReads.delete(id));
    contextReads.set(id,pending);return pending;
  };
  // Optional Auto display hints cannot delay durable request commitment.
  // Warm one background context at a time and coalesce repeated snapshots.
  const contextSnapshot=id=>{
    const request=requests.getRequest(id),saved=contexts.get(id);
    const current=saved?.until>now()?saved:null;
    if(!current&&contextReads.size<1)void context(id).catch(()=>{});
    return contextValue(id,request,current);
  };
  // Auto excludes UHD. Existing strict subscriptions remain readable so that
  // the owner can repair or clear them without changing the saved Manual pick.
  const incompatible=p=>p?.strict===true && p.resolution>=2160;
  const makePreference=(id,group,audio,resolution)=>{
    if(!validPreferredGroup(group))return null;
    const request=requests.getRequest(id),prior=snapshot(id).preference;
    return {group,strict:true,...(resolution?{resolution}:{}),audio:['english','dual'].includes(audio)?audio:'japanese',
      knownEpisodeIds:prior?.knownEpisodeIds??[...request.episodeIds],createdMs:prior?.createdMs??now()};
  };
  const cache=(requestId,candidate,preview=null,recovery=null)=>{
    for(const [key,value] of receipts) if(value.expiresMs<=now()) receipts.delete(key);
    while(receipts.size>=500) receipts.delete(receipts.keys().next().value);
    const token=randomUUID();receipts.set(token,{requestId,candidate,preview,recovery,expiresMs:now()+600_000});return token;
  };
  const receipt=(id,token)=>{
    const value=receipts.get(token);return value?.requestId===id&&value.expiresMs>now()?value:null;
  };
  const recoveryScope = id => {
    const control = snapshot(id);
    if (control.mode!=='auto' || control.phase!=='consumed' || hasFutureOnlyConsent(control)) return null;
    const scope = requests.manualRecovery?.(id,now());
    return scope?.exhausted ? scope : null;
  };
  const inspect=async(id,token,knownCoverage)=>{
    const found=receipt(id,token);if(!found) return held('release_search_expired');
    const scope = () => JSON.stringify(requests.getRequest(id)?.packOwnedEpisodeIds ?? []);
    const initialScope = scope();
    const currentPreview = preview => preview?.packOwnedEpisodeIds === undefined ||
      JSON.stringify(preview.packOwnedEpisodeIds) === scope();
    if (!currentPreview(found.preview)) found.preview = null;
    if (found.preview?.state === 'preflight' && verifyReleaseDates) {
      const request = requests.getRequest(id);
      try {
        const denied = await verifyReleaseDates({ anidbId: request?.anidbId, episodeIds: found.preview.episodeIds });
        if (denied) return denied;
      } catch (error) { return heldAfter(error, 'detail_unavailable'); }
    }
    if(!found.preview) {
      // Share only the in-flight read and successful identity evidence. A
      // temporary provider/busy result must not poison this receipt's retry.
      found.pending??=Promise.resolve().then(async () => {
        const request = requests.getRequest(id);
        let coverage = knownCoverage;
        const canUseResidual = request?.kind === 'series' && !request.monitorFuture &&
          request.episodeIds.length > 1 && request.episodeIds.length <= 30;
        if ((request?.linkedExtraWork || canUseResidual || legacyCopy) && !coverage) {
          try { coverage = await readPublicCoverage(request); }
          catch { /* An optional positive only narrows the registered plan. */ }
        }
        const available = coverage?.availableEpisodeIds;
        const preview = await previewCandidate({ requestId: id, candidate: found.candidate, includeFileListing: true,
          ...(legacyCopy && Array.isArray(available) ? { legacyAvailableEpisodeIds: available } : {}),
          ...(Array.isArray(available) && available.length && (request?.linkedExtraWork ||
            canUseResidual && request.episodeIds.length - available.length === 1)
            ? { verifiedAvailableEpisodeIds: available } : {}) });
        return { preview, coverage };
      });
      try {
        const { preview: checked, coverage } = await found.pending;
        knownCoverage ??= coverage;
        if(checked?.state!=='preflight'){
          if(checked?.state==='held'&&Array.isArray(checked.inspectedFiles)&&checked.inspectedFiles.length<=500) return {state:'inspection',requestId:id,reason:checked.reason,selectionStatus:'rejected',files:checked.inspectedFiles.map(f=>({name:f.name,size:f.size,type:f.type}))};
          return checked??held('torrent_preflight_unavailable');
        }
        if (scope() !== initialScope || !currentPreview(checked)) return held('stale_release_selection');
        found.preview=checked;
      } catch (error) { return heldAfter(error, 'torrent_preflight_unavailable'); }
      finally {found.pending=null;}
    }
    if(found.preview?.state==='preflight') {
      try {
        const coverage=knownCoverage??await readPublicCoverage(requests.getRequest(id));
        const available=new Set(coverage.availableEpisodeIds??[]);
        const owned=new Set([...(coverage.uncertainEpisodeIds??[]),...(coverage.pendingEpisodeIds??[])]);
        const recovery=recoveryScope(id);
        if (found.recovery && (!recovery || found.recovery.stalledAttempt!==recovery.stalledAttempt ||
            found.recovery.stalledSince!==recovery.stalledSince))
          return held('stale_release_selection');
        const blocked=recovery && (!recoveryCovers(recovery,found.preview.episodeIds,found.preview.torrentHash) ||
          found.recovery && !recoveryCovers(found.recovery,found.preview.episodeIds,found.preview.torrentHash) ||
          found.preview.episodeIds.some(x=>available.has(x)));
        const availableIds=new Set([...available,...owned]);
        const wanted=requests.getRequest(id).episodeIds.filter(id=>
          (!recovery || recovery.eligible.includes(id)) && !availableIds.has(id) && !found.preview.packOwnedEpisodeIds?.includes(id));
        const covered=wanted.filter(id=>found.preview.episodeIds.includes(id));
        found.preview={...found.preview,coverage:{coveredEpisodeCount:covered.length,requestedEpisodeCount:wanted.length,
          completeRequested:wanted.length>0&&covered.length===wanted.length},selectionStatus:found.preview.episodeIds.every(x=>available.has(x))?'already_available':
          blocked || found.preview.episodeIds.some(x=>owned.has(x))?'owned_unverified':'eligible'};
      } catch {found.preview={...found.preview,selectionStatus:'unchecked'};}
    }
    return currentPreview(found.preview) ? found.preview : held('stale_release_selection');
  };
  const search=async(id,query,resultOffset=0,filters=DEFAULT_RELEASE_FILTERS)=>{
    if(filters!==null&&!validReleaseFilters(filters))return held('invalid_release_filters');
    const request=requests.getRequest(id);
    if(!request||request.status!=='held') return held('request_missing');
    if(!request.episodeIds.length) return {state:'candidates',requestId:id,items:[],waitingFor:'first_episode'};
    // Only the server can nominate recovery targets. Refresh the same
    // coverage again on inspection before authorizing any selection.
    const recovery=recoveryScope(id);
    let recoveryTargets;
    if(recovery && request.kind==='series' && filters!==null){
      let coverage;
      try{coverage=readRecoveryHints?.(request)??{availableEpisodeIds:[]};}catch{return held('availability_evidence_stale');}
      if(!Array.isArray(coverage?.availableEpisodeIds))return held('availability_evidence_stale');
      const excluded=new Set([...coverage.availableEpisodeIds,...(coverage.uncertainEpisodeIds??[]),
        ...(coverage.pendingEpisodeIds??[]),...(request.packOwnedEpisodeIds??[])]);
      recoveryTargets=recovery.eligible.filter(ep=>request.episodeIds.includes(ep)&&!excluded.has(ep));
      if(!recoveryTargets.length)return held('stale_release_selection');
    }
    const registryRead=filters===null ? null : Promise.resolve().then(()=>readGroupRegistry()).catch(()=>null);
    let result;
    try {result=await discoverCandidates({requestId:id,interactive:true,resultOffset,filters,...(recoveryTargets?{searchTargetEpisodeIds:recoveryTargets.slice(0,10)}:{}),...(filters===null?{delegateSeason:true}:{}),...(query?{query}:{})});}
    catch (error) { return heldAfter(error, 'release_search_unavailable'); }
    if(result?.state!=='candidates') return result??held('release_search_unavailable');
    remember(id,request,result.releaseState);
    const items=result.items.filter(c=>filters===null||matchesReleaseFilters(c,filters)).map(c=>filters===null?c:
      {...c,selectionPolicy:{allowUhd:true,allowEnglishDub:filters.audio==='english'}});
    const registry=await registryRead;
    const current=await context(id);
    if(recovery && JSON.stringify(recoveryScope(id))!==JSON.stringify(recovery))return held('stale_release_selection');
    const publicCandidate=c=>{const item=publicRelease(c);let groupRegistration=null;
      try{groupRegistration=registry?.match(item.group)??null;}catch{/* Optional display evidence stays neutral. */}
      if(recoveryTargets) item.coverage=(c.targetedEpisode===true?'Matches a requested episode number. ':
        item.coverageKind==='single_episode'?'No confirmed recovery match. ':'Check for missing episodes. ')+item.coverage;
      return {...item,groupRegistration,token:cache(id,c,null,recovery)};};
    return {...result,...current,
      items:items.sort((a,b)=>(recoveryTargets ? Number(b.targetedEpisode===true)-Number(a.targetedEpisode===true) : 0)||
        Number(b.titleHintMatch===true)-Number(a.titleHintMatch===true)||
        compareReleases(a,b,{preferSeasonPack:request.kind==='series'&&result.releaseState==='completed'})).map(publicCandidate)};
  };
  const begin=(id,mode,revision)=>{
    if(!['auto','manual'].includes(mode)) return held('invalid_release_selection');
    if (hasFutureOnlyConsent(snapshot(id))) return held('future_airing_mode_unavailable');
    if(mode==='auto' && incompatible(snapshot(id).preference))return held('future_resolution_unsupported');
    const updated=save(id,revision,{mode,phase:'selecting',...(mode==='auto'?{expiresMs:now()+300_000}:{})});
    if(updated.state==='updated') wake(id);
    return updated;
  };
  // Interactive callers may supply a fresh access check returning a held
  // result or null. Run it after evidence awaits, immediately before saving.
  const choose=async(id,token,revision,preferFutureGroup=false,authorize,{preserveFuturePreference=false,canChangeFuturePreference,recoveryEpisodeIds,futureResolution}={})=>{
    const found=receipt(id,token);if(!found) return held('release_search_expired');
    if(assessListing(found.candidate,{manual:true}).state!=='inspect') return held('release_not_eligible');
    if (hasFutureOnlyConsent(snapshot(id))) return held('future_airing_mode_unavailable');
    const preview=await inspect(id,token);
    if(preview?.state!=='preflight') return preview?.state==='inspection'?held(preview.reason):preview??held('torrent_preflight_unavailable');
    if(['already_available','owned_unverified'].includes(preview.selectionStatus))return held(
      preview.selectionStatus==='already_available'?'target_already_available':'target_already_owned');
    const recovery=recoveryScope(id);
    if ((found.recovery || recoveryEpisodeIds) && !recovery) return held('stale_release_selection');
    if (recoveryEpisodeIds && preview.episodeIds.some(episodeId=>!recoveryEpisodeIds.includes(episodeId)))
      return held('stale_release_selection');
    if (recovery && (preview.selectionStatus!=='eligible' ||
        !recoveryCovers(recovery,preview.episodeIds,preview.torrentHash))) return held('stale_release_selection');
    if(!preview.episodeIds.length) return held('release_has_no_requested_episodes');
    let preference;
    const ctx=await context(id);
    if(authorize){const denied=await authorize();if(denied)return denied;}
    if(recovery && !recoveryCovers(recoveryScope(id),preview.episodeIds,preview.torrentHash))
      return held('stale_release_selection');
    // All evidence and authorization awaits precede the final policy read.
    preserveFuturePreference ||= Boolean(canChangeFuturePreference && canChangeFuturePreference()!==true);
    if(futureResolution!==undefined && (futureResolution!==1080 || !preferFutureGroup || preserveFuturePreference))
      return held('invalid_release_preference');
    if(preferFutureGroup&&!preserveFuturePreference){
      if(!ctx.confirmedAiring)return held('title_not_airing');
      const facts=releaseFacts(found.candidate.title);
      if(futureResolution!==undefined && !(facts.resolution>=2160))return held('invalid_release_preference');
      if(facts.resolution>=2160 && futureResolution===undefined)return held('future_resolution_unsupported');
      preference=makePreference(id,facts.group,facts.audio,futureResolution??facts.resolution);
      if(!preference)return held('release_group_unavailable');
    }else if(!recovery&&ctx.confirmedAiring&&!preserveFuturePreference)preference=null;
    const updated=save(id,revision,{mode:'manual',phase:'chosen',...(recovery?{resumeAuto:true}:{}),
      ...(recovery?.stalledAttempt ? {stalledAttempt:recovery.stalledAttempt,stalledSince:recovery.stalledSince} : {}),
      ...(preference===undefined?{}:{preference}),selection:{candidate:found.candidate,preview}});
    if(updated.state==='updated') wake(id);
    return updated;
  };
  const auto=async(id,revision,authorize)=>{
    if(inFlight.has(id)) return held('release_search_in_progress');
    inFlight.set(id,true);
    try {
      const current=snapshot(id);
      if(current.revision!==revision || current.mode!=='auto'||current.phase!=='selecting') return held('stale_release_selection');
      const request=requests.getRequest(id);
      if(current.preference&&request.kind==='series'&&request.monitorFuture&&!request.watchClosed){
        // The ordinary worker owns the persisted per-episode group deadline.
        // Pinning an interactive alternative here would bypass that policy.
        if(authorize){const denied=await authorize();if(denied)return denied;}
        const updated=save(id,revision,{mode:'auto',phase:'consumed'});
        if(updated.state==='updated')wake(id);
        return updated;
      }
      const found=await search(id,undefined,0,null);
      if(found.state!=='candidates') return found;
      // The durable worker inspects the entire bounded pack sweep before singles.
      if(found.seasonPolicy){
        if(authorize){const denied=await authorize();if(denied)return denied;}
        const updated=save(id,revision,{mode:'auto',phase:'consumed'});
        if(updated.state==='updated')wake(id);
        return updated;
      }
      const coverage=await readPublicCoverage(request);
      const available=new Set([...(coverage.availableEpisodeIds??[]),...(coverage.uncertainEpisodeIds??[]),
        ...(requests.getRequest(id)?.packOwnedEpisodeIds??[])]);
      const preferPack=found.releaseState==='completed'&&request.kind==='series'&&request.episodeIds.filter(x=>!available.has(x)).length>1;
      const inspected=[],transient=[];
      const eligible=found.items.filter(c=>c.eligible).map(c=>({...c,entry:receipt(id,c.token)}));
      if(eligible.some(c=>!c.entry))return held('release_search_expired');
      for(const c of eligible.filter(row=>assessListing(row.entry.candidate).state==='inspect').sort((a,b)=>Number(b.entry.candidate.titleHintMatch===true)-Number(a.entry.candidate.titleHintMatch===true)||compareReleases(
        a.entry.candidate,b.entry.candidate,{preferSeasonPack:preferPack}) ||
        listingIdentityOrder(a.entry.candidate,b.entry.candidate)).slice(0,3)) {
        const preview=await inspect(id,c.token,coverage);
        if(eligible.some(row=>receipt(id,row.token)!==row.entry))return held('release_search_expired');
        if(transientInspectionFailure(preview))transient.push(c.entry.candidate);
        if(preview?.state!=='preflight'||preview.episodeIds.every(x=>available.has(x))||
          preview.episodeIds.some(x=>(coverage.uncertainEpisodeIds??[]).includes(x))) continue;
        if(preferPack&&request.episodeIds.some(x=>!available.has(x)&&!preview.episodeIds.includes(x))) continue;
        inspected.push({candidate:c.entry.candidate,preview,missed:await priorMiss?.(preview)});
      }
      const proposal=chooseReleaseProposal(inspected,{allowPreference:!found.searchIncomplete,
        completeInspection:!transient.length && !found.remainingWindow && inspected.length===eligible.length});
      const proposed=proposal.selection??proposal.registered;
      if(proposal.state==='empty'||transient.some(c=>assessRelease(c,{manual:true}).quality>assessRelease(proposed.candidate).quality&&
          (!c.targetedEpisode||!Number.isSafeInteger(c.targetEpisodeId)||proposed.preview.episodeIds.includes(c.targetEpisodeId)))||found.searchIncomplete===true&&
          (publicRelease(proposed.candidate).resolution??0)<1080) {
        // No interactive decision is useful; normal bounded acquisition can
        // continue through later candidate pages without waiting on this tab.
        if(authorize){const denied=await authorize();if(denied)return denied;}
        const updated=save(id,revision,{mode:'auto',phase:'consumed'});if(updated.state==='updated') wake(id);return updated;
      }
      const next=proposal.state==='proposal'?{mode:'auto',phase:'proposal',expiresMs:now()+300_000,
        proposal:{registered:proposal.registered,better:proposal.better,benefit:proposal.benefit}}:
        {mode:'auto',phase:'chosen',selection:proposal.selection};
      if(authorize){const denied=await authorize();if(denied)return denied;}
      const updated=save(id,revision,next);if(updated.state==='updated') wake(id);
      return updated;
    } finally {inFlight.delete(id);}
  };
  const queueAuto=(id,revision)=>{
    const request=requests.getRequest(id),control=snapshot(id);
    if(request?.status!=='held'||control.mode!=='auto'||control.phase!=='selecting'||control.revision!==revision) return held('stale_release_selection');
    wake(id);return {state:'updated',requestId:id,queued:true,control};
  };
  const autoPickFuture = async (id, revision, authorize) => {
    const request = requests.getRequest(id);
    const control = snapshot(id);
    if (control.revision !== revision) return held('stale_release_selection');
    const activeWatch = row => row?.status === 'held' && row.kind === 'series' &&
      row.monitorFuture && !row.watchClosed && !row.preview;
    const reconfirming = needsFutureOnlyReconfirmation(control);
    if (!activeWatch(request) ||
        (!reconfirming && (control.mode !== 'manual' || !['selecting', 'consumed'].includes(control.phase)))) {
      return held('future_airing_mode_unavailable');
    }
    if(incompatible(control.preference))return held('future_resolution_unsupported');
    if (!reconfirming && request.episodeIds.length) {
      const coverage = await readPublicCoverage(request);
      const available = new Set(coverage?.availableEpisodeIds);
      if (coverage?.targetCount !== request.episodeIds.length ||
          coverage.verifiedTargets !== request.episodeIds.length ||
          request.episodeIds.some(episodeId => !available.has(episodeId))) {
        return held('current_episodes_pending');
      }
    }
    const denied = authorize ? await authorize() : null;
    if (denied) return denied;
    if (!loadDetail) return held('detail_unavailable');
    const optedInOn = today();
    const detail = await collectAniDbDetail({ anidbId: request.anidbId, loadPage: loadDetail });
    if (detail.state !== 'details' || detail.kind !== 'series' || today() !== optedInOn ||
        !parsePartialDate(optedInOn, true)) return held('detail_unavailable');
    const excluded = new Set([...(control.futureOnlyExcludedEpisodeIds ?? []), ...request.episodeIds]);
    // Preserve known backlog exclusions even if a date later moves forward.
    // Undated targets still need positive evidence after the saved cutoff.
    for (const episode of detail.episodes) {
      if (episode.type !== 'Episode') continue;
      const date = parsePartialDate(episode.airDate);
      if (date && date.last <= optedInOn) excluded.add(episode.id);
    }
    const accessChanged = authorize ? await authorize() : null;
    if (accessChanged) return accessChanged;
    const latest = requests.getRequest(id);
    if (!activeWatch(latest) || latest.episodeIds.length !== request.episodeIds.length ||
        request.episodeIds.some((episodeId, index) => latest.episodeIds[index] !== episodeId)) {
      return held('current_episodes_pending');
    }
    const updated = save(id, revision, { mode: 'auto', phase: 'consumed', futureOnlyOptedInOn: optedInOn,
      futureOnlyExcludedEpisodeIds: [...excluded].sort((a, b) => a - b) });
    if (updated.state === 'updated') wake(id);
    return updated;
  };
  const decide=(id,action,revision)=>{
    const current=snapshot(id);
    if(current.revision!==revision||current.phase!=='proposal'||!['better','registered'].includes(action)) return held('stale_release_selection');
    const updated=save(id,revision,{mode:'auto',phase:'chosen',selection:current.proposal[action]});
    if(updated.state==='updated') wake(id);return updated;
  };
  const setPreference=async(id,group,revision,audio,authorize,futureResolution)=>{
    if(group!==null&&!(await context(id)).confirmedAiring)return held('title_not_airing');
    const current=snapshot(id);
    if(current.revision!==revision)return held('stale_release_selection');
    const suggestion=group!==null&&!current.preference?suggestSubscription(requests.getRequest(id)):null;
    const profile=suggestion?.group===group?suggestion:current.preference?.group===group?current.preference:null;
    if(futureResolution!==undefined && (futureResolution!==1080 || !group || !(profile?.resolution>=2160)))
      return held('invalid_release_preference');
    if(group && profile?.resolution>=2160 && futureResolution===undefined)return held('future_resolution_unsupported');
    const preference=group===null?null:makePreference(id,group,profile?.audio??audio??'japanese',futureResolution??profile?.resolution);
    if(group!==null&&!preference)return held('release_group_unavailable');
    if(authorize){const denied=await authorize();if(denied)return denied;}
    const updated=requests.updateReleasePreference(id,revision,preference,now());
    if(updated.state==='updated')wake(id);return updated;
  };
  return {search,inspect,begin,choose,auto,queueAuto,autoPickFuture,decide,snapshot,context,contextSnapshot,setPreference};
}
