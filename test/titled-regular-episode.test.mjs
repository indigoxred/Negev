import { test } from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release} from './helpers/season-workflow.mjs';

const bonuses=['OAV','Shorts','Opening','Recap','NCOP','OAD','Ending','Promo','Preview','Trailer','Summary','Extra','Special','SP','Music Video'];
for (const mode of [...bonuses,'Opening the Door','valid','translated','missing-alias','repeated','missing-format','future','bad-date',
    'reordered','duplicate','edition','missing-row','outage','malformed','rival','season','different',
    'plural','fractional','range','other','extra','no-title','nested','late-alias','late-rival',
    'late-renumber','late-outage','late-contrary','late-format','late-dates']) {
  test('titled regular episode '+mode,async t=>{
    const title='Sky Legend: Blue & Red', translation='Legend of the Sky: Blue & Red';
    const aliases=[];
    let starting=false;
    const label='Blue and Red S01E02 1080p YT WEB-DL DUAL AAC2.0 H.264 (Sky Legend: Blue & Red, English Dub, Japanese Dub)';
    const name='BLUE & RED - Ep. 02 - Sunset Breeze.mkv';
    const file=bonuses.includes(mode)||mode==='Opening the Door'?name.replace('Sunset Breeze',mode):({season:name.replace('Sunset','Second Season'),different:name.replace('02','03'),
      plural:name.replace('RED','REDS'),fractional:name.replace('02','02.5'),
      range:name.replace('02','02-03'),other:name.replace('BLUE','OTHER'),
      extra:name.replace('Sunset','OVA'),nested:'S02/'+name})[mode]??name;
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
    // Populate the title range independently of the fixture's optional prequel.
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
    if(!late&&!['valid','translated','reordered','Opening the Door'].includes(mode)){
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
