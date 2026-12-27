import assert from 'node:assert/strict';
import test from 'node:test';
import { selectedFileConflict } from '../src/acquisition/selected-file-evidence.mjs';
import { createSeasonReleaseReader } from '../src/catalogue/season-release-evidence.mjs';
import { createAniDbGroupReader } from '../src/catalogue/anidb-group-reader.mjs';

const candidate={title:'Example 2004 S01 Dual BD1080p-Group',seeders:19};
const run=(name,overrides={})=>selectedFileConflict({candidate,detail:{anidbId:42,title:'Example',
  format:'TV Series',airDate:'2004-01-01'},aliases:['The Example'],releaseQueries:{aliases:()=>['Ejemplo']},
  files:[{name:'Example.S01E01.mkv'},{name:name+'.mkv'}],...overrides});

test('only selected manifest videos count, neutral names and episode captions remain eligible',()=>{
  for(const name of ['Another.Story.1998.S01E02','Example World - 02','Example S00 - 01','Example 0th Season - 01','Example S00E01','Example.S02E02','Example.S01E02.720p',
    'Example.S01E02.2160p','Example.S01E02.480p','Example.S01E02.[English Dub Only]',
    'Example.S01E02.[French Subs Only]','Example.S01E02.WEB-DL','Example.S01E02.[No English Subs]'])
    assert.ok(run(name),name);
  for(const name of ['02','S01E02','Example S01 - 01','The.Example - 02','Ejemplo.S01E02','Example.2004.S01E02.Another.Story.1080p',
    'Example - 02 [Dual Audio] [English Subs]','Example - 480'])
    assert.equal(run(name),null,name);
  assert.equal(run('Example - 02 [English Dub Only]',{candidate:{...candidate,selectionPolicy:{allowEnglishDub:true}}}),null);
  assert.equal(run('Example - 02 720p',{candidate:{...candidate,title:'Example 720p'}}),null);
});

test('known installment and linked season names can use the base show',()=>{
  const stage={detail:{title:'Example Second Stage',format:'TV Series'},candidate:{title:'Example Second Stage 1080p'},aliases:[]};
  for(const n of [0,1,2,3]){
    const result=run('',{...stage,files:[{name:'Example - '+n+'X02 - A Different Story.mkv'}]});
    assert.equal(result===null,n===2);
  }
  for(const name of ['Example.S02E02','Example - 2x02 - A Different Story']){
    assert.equal(run(name,{detail:{format:'TV Series',title:'Example Season 2'},aliases:[],
      files:[{name:name+'.mkv'}],candidate:{title:'Example Season 2 Complete [1080p]'}}),null);
  }
});

test('group ambiguity resolves only for one title-bound full name and matching regular range',async()=>{
  const registry=await createAniDbGroupReader({fetchImpl:async()=>Response.json([1,2].map(n=>({
    name:'Publisher '+n,short_name:'Group',anidb_group_id:n}))) }).read();
  assert.equal(registry.match('Group'),null);
  const complete={GroupID:1,GroupName:'Publisher 1',CompletionState:'Finished',EpisodeRange:'1-2, S1-S3',LastEpisodeNumber:2};
  const preview={anidbId:42,completeSeason:true,episodeIds:[1,2],files:[{name:'Example.S01E01-Group.mkv'}]};
  let calls=0,rows=[complete];
  const read=createSeasonReleaseReader({baseUrl:'http://local.invalid',apiKey:'fixture',now:Date.now,
    fetchImpl:async url=>{calls++;assert.equal(url.pathname,'/api/v3/Series/AniDB/42/ReleaseGroupStatus');return Response.json(rows);},
    readGroupRegistry:async()=>registry});
  const scope={};
  for(let i=0;i<2;i++)assert.equal((await read(candidate,preview,scope)).seasonGroup,true);
  assert.equal(calls,1);
  for(rows of [[],[complete,{...complete,GroupID:2}],...[{GroupName:'Other'},{EpisodeRange:'1-1'},
      {UpdatedAt:'2001-01-01'},{Source:'WEB'},{SubtitleLanguages:['fr']},{CompletionState:1}].map(change=>[{...complete,...change}])])
    assert.equal((await read(candidate,preview,{})).seasonGroup,undefined);
});
