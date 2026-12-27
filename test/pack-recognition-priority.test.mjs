import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { chooseReleaseProposal, correspondenceLevel } from '../src/acquisition/release-selection.mjs';

const episodeIds = Array.from({ length: 74 }, (_, i) => 1001 + i);
const request = { id: 4, anidbId: 42, kind: 'series', status: 'held', episodeIds };
const detail = {
  state: 'details', complete: true, total: 74, anidbId: 42, title: 'Example',
  kind: 'series', format: 'TV Series', episodeCount: 74, restricted: false,
  airDate: '2004-01-01', endDate: '2005-01-01',
  episodes: episodeIds.map((id, i) => ({ id, number: i + 1, type: 'Episode' })),
};

function pack(group, matches, seeders, quality = 'BD 1080p') {
  const files = episodeIds.map((id, i) => ({
    name: 'Example - ' + String(i + 1).padStart(2, '0') + '.mkv', size: 1000, episodeIds: [id],
  }));
  const evidence = files.map((file, i) => ({
    ...file, state: i < matches ? 'likely' : 'filename_prediction',
  }));
  return {
    candidate: { guid: group, indexerId: 1, title: '[' + group + '] Example Complete 01-74 [' + quality + ']',
      seeders, evidence: 'unverified', size: 74000 },
    preview: { state: 'preflight', requestId: 4, anidbId: 42, completeSeason: true,
      torrentHash: group.repeat(40), episodeIds, files, shokoPreview: 'exact', correspondence: { files: evidence } },
  };
}

async function automaticChoice(packs,priorMiss) {
  let chosen;
  const run = createAcquisitionRequestProcessor({
    priorMiss,readRequest: () => request, loadDetail: async () => detail,
    requireReleasePolicy: true, preferShokoPreview: true, preferRegisteredCorrespondence: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4, anidbId: 42,
      releaseState: 'completed', seasonPolicy: { older: true }, items: packs.map(p => p.candidate) }),
    previewCandidate: async ({ candidate }) => packs.find(p => p.candidate === candidate).preview,
    submitCandidate: async ({ candidate }) => {
      chosen = candidate;
      return { state: 'stopped_observed', attemptId: 1 };
    },
  });
  let page;
  for(let pass=1;pass<=8&&!chosen;pass++){
    page=await run({requestId:4,pass,candidateOffset:page?.nextCandidateOffset,
      candidateFingerprint:page?.nextCandidateFingerprint});
    if(!chosen)assert.match(page.reason,/^season_pack_(scan_complete|search_pending)$/);
  }
  return chosen;
}

test('Auto favours broader existing episode evidence between comparable full packs', async () => {
  const a = pack('a', 1, 55), b = pack('b', 8, 12);
  assert.equal((await automaticChoice([a, b])).guid, 'b');
  assert.equal(correspondenceLevel(b.preview), 'unknown');
});

test('the interactive selection uses the same evidence without counting duplicate or mismatched rows', () => {
  const a = pack('a', 1, 55), b = pack('b', 8, 12);
  const evidence = a.preview.correspondence.files;
  evidence.push(...Array(10).fill(evidence[0]));
  for (const item of evidence.slice(1, 20)) { item.size++; item.state = 'likely'; }
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'b');
  assert.equal(correspondenceLevel(b.preview), 'unknown');
});

test('multiple pieces of one episode cannot outvote distinct matches', () => {
  const a = pack('a', 2, 55), b = pack('b', 2, 12);
  for (let i = 0; i < 3; i++) {
    const part = { name: 'part-' + i + '.mkv', size: 100, episodeIds: [1001] };
    a.preview.files.push(part);
    a.preview.correspondence.files.push({ ...part, state: 'likely' });
  }
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'a');
  a.preview.files.push({ name: 'unmatched.mkv', size: 100, episodeIds: [1001] });
  assert.equal(chooseReleaseProposal([a, b]).selection.candidate.guid, 'b');
});

test('partial evidence cannot override quality, viable supply or break a tie by order of discovery', async () => {
  const a = pack('a', 1, 55);
  for (const b of [pack('b', 8, 12, 'BD 720p'), pack('b', 8, 12, 'WEB 1080p'),
    pack('b', 8, 4), pack('b', 8, 2), pack('b', 1, 12)]) {
    assert.equal((await automaticChoice([b, a])).guid, 'a');
    assert.equal(chooseReleaseProposal([b, a]).selection.candidate.guid, 'a');
  }
});

for(const seeders of [3,5,41]) test('full file evidence beats source and surplus peers at '+seeders+' seeds',async()=>{
  const a=pack('a',0,92), b=pack('b',74,seeders,'WEB 1080p');
  for(const row of b.preview.correspondence.files)row.state='previously_verified';
  assert.equal((await automaticChoice([a,b])).guid,'b');
  assert.equal(chooseReleaseProposal([a,b]).selection,b);
});
test('sparse evidence and ineligible or weaker files cannot override quality',async()=>{
  const a=pack('a',0,92);
  for(const b of [pack('b',1,41,'WEB 1080p'),pack('b',0,41,'WEB 1080p'),pack('b',74,2),pack('b',74,41,'BD 720p')]){
    assert.equal((await automaticChoice([a,b])).guid,'a');
    assert.equal(chooseReleaseProposal([a,b]).selection,a);
  }
});

test('a corroborated exact miss is only an advisory tie breaker',async()=>{
 const a=pack('a',0,92),b=pack('b',0,41);
 const prior=p=>p.torrentHash===a.preview.torrentHash;
 assert.equal((await automaticChoice([a,b],prior)).guid,'b');
 assert.equal((await automaticChoice([a],prior)).guid,'a');
 assert.equal(chooseReleaseProposal([{...a,missed:true},b]).selection,b);
});

test('an exact miss remains fallback across a three-preview boundary',async()=>{
 const a=pack('a',0,92),b=pack('b',0,41,'WEB 1080p');
 const noise=['c','d'].map(id=>({...pack(id,0,50),preview:{state:'held',reason:'release_title_mismatch'}}));
 const missed=p=>p.torrentHash===a.preview.torrentHash;
 assert.equal((await automaticChoice([a,...noise,b],missed)).guid,'b');
 assert.equal((await automaticChoice([a,...noise,b],()=>false)).guid,'a');
 assert.equal((await automaticChoice([a,...noise,pack('e',0,40,'WEB 720p')],missed)).guid,'a');
});

test('complete per-file CRC registry matches rank as likely, never proven',async()=>{
 const a=pack('a',0,92),b=pack('b',74,3,'WEB 1080p');
 b.preview.correspondence.files.forEach((row,i)=>{row.anidbFileId=i+1;row.basis='advertised_crc32_and_size';});
 assert.equal((await automaticChoice([a,b])).guid,'b');
 assert.equal(chooseReleaseProposal([a,b]).selection,b);
 assert.equal(correspondenceLevel(b.preview),'likely');
});

import {createAniDbCorrespondence} from '../src/identity/anidb-correspondence.mjs';
for(const variant of ['clean','no-row','outage','missing','duplicate','720p','two-seeds','one-file-id','different-target']){
 test('cold 74-file registry sample ranks only distinct positive evidence: '+variant,async()=>{
  let calls=0;
  const inspect=createAniDbCorrespondence({fetchImpl:async url=>{
    const crc32=url.searchParams.get('crc32'),id=parseInt(crc32,16);
    calls++;
    if(calls===4 && variant==='outage')return new Response(null,{status:503});
    if(calls===4 && variant==='no-row')return new Response(null,{status:404});
    return Response.json([{anidb_id:42,anidb_file_id:variant==='one-file-id'?9:id,
       anidb_episode_id:variant==='different-target'?id+1:id,size:1000,crc32,ed2k:'e'.repeat(32)}]);
  }});
  const a=pack('a',0,92),b=pack('b',0,variant==='two-seeds'?2:41,variant==='720p'?'WEB 720p':'WEB 1080p');
  for(const f of b.preview.files){
    let id=f.episodeIds[0];
    if(variant==='missing'&&id===1074)continue;
    if(variant==='duplicate'&&id===1074)id=1001;
    f.name=f.name.replace('.mkv',' ['+id.toString(16).padStart(8,'0')+'].mkv');
  }
  b.preview.correspondence=await inspect({...b.preview,filenamePrediction:true});
  const winner=variant==='clean'?b:a;
  assert.equal(calls,8);
  assert.equal(correspondenceLevel(b.preview),'unknown');
  assert.equal((await automaticChoice([a,b])).guid,winner.candidate.guid);
  assert.equal(chooseReleaseProposal([a,b]).selection,winner);
  if(variant==='clean'){
    const noise=['c','d','e','f'].map(id=>({...pack(id,0,50),preview:{state:'held',reason:'release_title_mismatch'}}));
    assert.equal((await automaticChoice([a,...noise,b])).guid,'b');
    assert.equal(calls,8);
  }
 });
}

test('advertised pack markers cannot overturn a measured peer advantage across pages',async()=>{
  const a=pack('a',0,89),b=pack('b',0,14);
  for(const marker of ['S01.','']){
    b.candidate.title='[b] Example '+marker+'Complete 01-74 [BD 1080p]';
    b.candidate.fullRangeHint=true;
    const options=[b,...['c','d','e','f'].map(id=>pack(id,0,8)),a];
    assert.equal(chooseReleaseProposal(options).selection.candidate,a.candidate);
    assert.equal(await automaticChoice(options),a.candidate);
    b.preview.seasonGroup=true;
    assert.equal(chooseReleaseProposal(options).selection.candidate,b.candidate);
    assert.equal(await automaticChoice(options),b.candidate);
    b.preview.seasonGroup=false;
  }
});
