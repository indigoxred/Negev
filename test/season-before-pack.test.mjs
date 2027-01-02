import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release} from './helpers/season-workflow.mjs';
import {stoppedPack} from './helpers/stopped-pack.mjs';
import {contradictsCatalogueSeason,selectedFileConflict} from '../src/acquisition/selected-file-evidence.mjs';

const files=[{name:'Example - 03.mkv',episodeIds:[1003]}];
for(const format of ['TV Series','Web'])for(const season of [1,2])
test('explicit season words before a batch or range, '+format+' '+season,()=>{
  const detail={format,title:'Example',episodes:[{id:1003,number:3,type:'Episode'}]};
  const aliases=['Example','Example Season '+season];
  const other=season===1?'Season Two':'Season One';
  const right=season===1?'First Season':'Second Season';
  assert.equal(contradictsCatalogueSeason(detail,[],null,'Example '+other+' S0'+season+' Complete Batch',files),true);
  assert.equal(contradictsCatalogueSeason(detail,[],null,'Example '+other+' Complete Batch',files),false);
  const check=title=>contradictsCatalogueSeason(detail,aliases,null,title,files);
  for(const label of [other+' Complete Batch',other+' 01-03',other+' - 01-03',other+' - Complete Batch','['+other+'] S0'+season+' Complete Batch',
      other+' S0'+season+' Complete Batch']){
    const title='[Team] Example '+label+' [1080p WEB] [Multi-Subs]';
    assert.ok(check(title),title);
    assert.equal(selectedFileConflict({detail,aliases,files,candidate:{title}}),'related_installment_mismatch');
  }
  for(const title of ['Example '+right+' Complete Batch','Example '+(season===1?'Season One':'Season Two')+' 01-03',
    '['+other+'] Example Complete Batch','Example - 03 - '+other+' Memories','Example - 03 - '+other+' Complete Batch'])
    assert.equal(check(title),false,title);
  assert.equal(contradictsCatalogueSeason({...detail,title:'Example '+other},['Example Season '+season],null,
    'Example '+other+' Complete Batch',files),false);
});

for(const [label,allowed] of [['Season Two Complete Batch',false],['[Season Two] S01 Complete Batch',false],
    ['Season Two 01-03',false],['Season One Complete Batch',true],['S01 Complete Batch',true]])
test('check batch season again on reopened Start: '+label,async t=>{
  const aliases=['Example Season 1','Example'];
  const item=release('only','[Team] Example '+label+' [1080p WEB] [Multi-Subs]',[1,2,3]);
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],aliases,items:[item],prediction:false});
  f.detail.format='TV Series';
  await f.run({searchTargetEpisodeIds:[1003]});
  assert.equal(f.added.length,Number(allowed));
  const x=await stoppedPack(t,{count:3,selected:[3],fileNames:item.names,releaseTitle:item.title,priorityFailure:'none'});
  assert.equal((await x.submit()).state,'stopped_observed');
  x.reopen();
  await x.start({loadDetail:async()=>f.detail,releaseQueries:async()=>aliases,offlineLookup:async()=>({status:204}),
    readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:[]})});
  assert.equal(x.state.starts,Number(allowed));
});
