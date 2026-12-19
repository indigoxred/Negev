import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyShokoImportBaseline} from '../src/availability/shoko-import-baseline.mjs';
import {trackVerdict} from '../src/acquisition/handoff-media.mjs';
import {requestNeedsReleaseChoice} from '../src/web/public/request-progress-text.mjs';

test('only unmet exhausted Automatic requests offer recovery and never over a live transfer',()=>{
  const item={status:'held',releaseSelection:{mode:'auto',phase:'consumed'},progress:{manualRecovery:true,targetCount:2}};
  assert.ok(requestNeedsReleaseChoice(item));
  for(const p of [{manualRecovery:false},{transfer:{transferState:'active'}},
      {publicAvailability:'verified_recently',publicVerifiedTargets:2}])
    assert.ok(!requestNeedsReleaseChoice({...item,progress:{...item.progress,...p}}));
});

test('handoff requires playable tracks and rejects explicit conflicts without guessing missing language',()=>{
  const check=(audio,sub,policy,height=1080)=>trackVerdict({streams:[
    {codec_type:'video',codec_name:'h264',width:1920,height},
    ...audio.map(language=>({codec_type:'audio',codec_name:'aac',tags:{language}})),
    ...sub.map(language=>({codec_type:'subtitle',tags:{language}}))]},policy);
  assert.equal(check(['jpn'],['eng']),null);
  assert.equal(check(['jpn','eng'],['eng'],{dual:true}),null);
  assert.equal(check(['eng'],[],{english:true}),null);
  assert.equal(check(['und'],[]),null);
  assert.equal(check(['eng'],['eng']),'audio_conflict');
  assert.equal(check(['jpn'],['fra']),'subtitle_conflict');
  assert.equal(check(['jpn'],[],{},2160),'quality_conflict');
  assert.equal(check([],[]),'invalid_media_tracks');
});

test('only settled, indexed, hashed manual inventory can remain unassigned during target checks',()=>{
  const nowMs=Date.now(), age=nowMs-86400001;
  const disk={relativePath:'unknown.mkv',size:123,changedAtMs:age,modifiedAtMs:age};
  const file={ID:1,Size:123,SeriesIDs:[],MetadataCrossReferences:[],IsIgnored:false,
    Updated:new Date(age).toISOString(),Hashes:[{Type:'ED2K',Value:'A'.repeat(32)}],
    Locations:[{FileID:1,ManagedFolderID:3,RelativePath:'/unknown.mkv',IsAccessible:true}]};
  const check=(changes={},diskChanges={},manual=true)=>classifyShokoImportBaseline({
    managedFolderId:3,diskFiles:[{...disk,...diskChanges}],nowMs,settledManual:manual,
    shokoPage:{Total:1,List:[{...file,...changes}]}}).state;
  assert.equal(check(),'recognized_baseline');
  for(const x of [{Hashes:[]},{Updated:new Date().toISOString()},{MetadataCrossReferences:[{}]},
    {IsIgnored:true},{Locations:[]},{Size:122},{SeriesIDs:null}])assert.equal(check(x),'held');
  assert.equal(check({},{changedAtMs:nowMs}),'held');
  assert.equal(check({},{},false),'held');
});
