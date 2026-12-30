import { test } from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release} from './helpers/season-workflow.mjs';

for (const mode of ['valid','translated','missing-alias','repeated','missing-format','future','bad-date',
    'reordered','duplicate','edition','missing-row','outage','malformed','rival','season','different',
    'plural','quality','source','group','extra','no-title','nested','late-alias','late-rival',
    'late-renumber','late-outage','late-contrary','late-format','late-dates']) {
  test('corroborated regular subtitle '+mode,async t=>{
    const title='Sky Legend: Blue & Red', translation='Legend of the Sky: Blue & Red';
    const aliases=[];
    let starting=false;
    const label='[Team] Blue and Red S01E02 1080p NF WEB-DL DUAL AAC2.0 H.264 (Sky Legend: Blue & Red, Dual-Audio, Multi-Subs)';
    const name='Blue.and.Red.S01E02.1080p.NF.WEB-DL.DUAL.AAC2.0.H.264.MSubs-Team.mkv';
    const file=({season:name.replace('S01','S02'),different:name.replace('E02','E03'),
      plural:name.replace('Red','Reds'),quality:name.replace('1080','720'),
      source:name.replace('NF','AMZN'),group:name.replace('Team','Other'),
      extra:name.replace('MSubs','OVA'),nested:'S02/'+name})[mode]??name;
    const x=await fixture(t,{native:true,registered:false,completed:true,episodes:3,
      requested:[1,2,3],owned:[1],title:mode==='translated'?translation:title,aliases,
      items:[{...release('single',mode==='no-title'?label.split(' (')[0]:label,[2]),names:mode==='nested'?[file,'Note.txt']:[file],fileSize:250000000}],
      relatedRows:()=>mode==='rival'||starting&&mode==='late-rival'
        ? [{anidbId:43,title:'Blue and Red',relation:'Prequel'}]:[],
      prediction:()=>mode==='outage'||starting&&mode==='late-outage'?{status:503}
        :mode==='malformed'?{status:200,release:{}}
        :starting&&mode==='late-contrary'?{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,
          OriginalFilename:file,ID:'offline://43-2020',CrossReferences:[{AnidbAnimeID:43,AnidbEpisodeID:2020,PercentageStart:0,PercentageEnd:100}]}}
        :{status:204},readRegisteredIdentity:async()=>null});
    // Populate the title source independently of the fixture's optional prequel.
    aliases.push(title);
    if(mode!=='missing-alias')aliases.push(mode==='repeated'?title:translation);
    if(mode!=='missing-format')x.detail.format='TV Series';
    if(mode==='future')x.detail.endDate='2099-12-01';
    if(mode==='bad-date')x.detail.episodes[1].airDate='2026-02-31';
    if(mode==='reordered')x.detail.episodes.reverse();
    if(mode==='duplicate')x.detail.episodes[2].number=2;
    if(mode==='edition')x.detail.episodes[1].editionAlias=true;
    if(mode==='missing-row')x.detail.episodeCount=4;
    x.reopen();
    let result,opts={};
    for(let i=0;i<6;i++){
      result=await x.run(opts);
      if(!result.nextCandidateOffset)break;
      opts={candidateOffset:result.nextCandidateOffset,candidateFingerprint:result.nextCandidateFingerprint};
    }
    const late=mode.startsWith('late-');
    if(!late&&!['valid','translated','reordered'].includes(mode)){
      assert.deepEqual(x.added,[],JSON.stringify([result,x.previews]));return;
    }
    assert.deepEqual(x.added,['single'],JSON.stringify([result,x.previews]));
    const [plan]=x.acquisitions.getFilePlan(result.attemptId);
    assert.deepEqual(plan.episodeIds,[1002]);
    assert.equal(plan.registeredEd2k,undefined);
    starting=true;x.reopen();
    if(mode==='late-alias')aliases.pop();
    if(mode==='late-format')delete x.detail.format;
    if(mode==='late-renumber')x.detail.episodes[1].number=3;
    if(mode==='late-dates')x.detail.episodes[1].airDate='2028-12-01';
    const start=await x.runStart(result.attemptId);
    assert.deepEqual(x.started,late?[]:['single'],JSON.stringify(start));
  });
}
