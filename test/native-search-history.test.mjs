import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeSearchHistory} from '../src/acquisition/native-search-history.mjs';
import {readShokoOneFile} from '../src/availability/shoko-one-file.mjs';

const at=Date.parse('2026-12-27T00:00:00Z');
const event={FileID:10,IsNewFile:true,IsNewVideo:true,UsedExistingHashes:false,CrossReferences:[],
  ManagedFolderID:1,RelativePath:'/Example.mkv',FileLocationID:30};
const done={FileID:10,IsSaved:true,IsAutomatic:true,IsCancelled:false,ExceptionMessage:null,
  AttemptedProviders:['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee','ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee'],
  ReleaseInfo:null,SelectedProvider:null,StartedAt:new Date(at).toISOString(),CompletedAt:new Date(at+1000).toISOString()};
const preview={anidbId:42,torrentHash:'a'.repeat(40),files:[{episodeIds:[12],name:'Example.mkv',size:101}]};

test('a saved null completion can mask UDP authentication failure and alone says nothing about registration',async()=>{
  let current={state:'unavailable'};
  const writes=[];
  const history=nativeSearchHistory({folderId:1,providerId:done.AttemptedProviders[0],now:()=>at+1500,
    ledger:{rememberSearchMiss:r=>writes.push(r),forgetSearchMiss(){},searchMisses:()=>[]},
    owns:()=>true,observe:async()=>current});
  history.fileEvent('file:hashed',event);
  history.completed(done);
  assert.equal(await history.missed(preview),false);
  current={state:'file',item:{fileId:10,state:'linked'}};
  assert.equal(await history.missed(preview),false);
  assert.deepEqual(writes,[]);
});

test('passive completion needs clean final event, matching delivery, and current unlinked location',async()=>{
 let calls=0, corrected=false;
 const history=nativeSearchHistory({folderId:1,providerId:done.AttemptedProviders[0],now:()=>at+1500,
   owns:q=>q.torrentHash===preview.torrentHash,observe:async fileId=>{
     calls++;
     return readShokoOneFile({fileId,baseUrl:'http://fixture',apiKey:'test',includePaths:true,
       fetchImpl:async()=>Response.json({ID:10,Size:101,IsIgnored:false,Updated:done.CompletedAt,
         Locations:[{FileID:10,ID:30,ManagedFolderID:1,RelativePath:'/Example.mkv',AbsolutePath:'/Import/Example.mkv',IsAccessible:true}],
         SeriesIDs:corrected?[{SeriesID:{AniDB:42},EpisodeIDs:[{AniDB:12}]}]:[]})});
   }});
 for(const patch of [{IsCancelled:true},{ExceptionMessage:'offline'},{IsSaved:false},{IsAutomatic:false},
    {AttemptedProviders:[]},{AttemptedProviders:[done.AttemptedProviders[1],'bbbbbbbb-1111-2222-3333-aaaaaaaaaaaa']},{SelectedProvider:'some'},{ReleaseInfo:{}},{ExceptionMessage:undefined},
    {CompletedAt:new Date(at-5000).toISOString()}]){
    history.fileEvent('file:hashed',event);history.completed({...done,...patch});
    assert.equal(await history.missed(preview),false);
 }
 history.fileEvent('file:hashed',event);
 assert.equal(await history.missed(preview),false);
 history.completed(done);
 assert.equal(await history.missed({...preview,torrentHash:'b'.repeat(40)}),false);
 assert.equal(calls,0);
 assert.equal(await history.missed(preview),true);
 corrected=true;
 assert.equal(await history.missed(preview),false);
 history.clear();
 assert.equal(await history.missed(preview),false);
});

test('ordinary watcher hash policy permits new deliveries but cannot establish a search result by itself',()=>{
 const writes=[];
 const history=nativeSearchHistory({folderId:1,providerId:done.AttemptedProviders[0],now:()=>at+1500,
   ledger:{rememberSearchMiss:r=>writes.push(r),forgetSearchMiss(){}}});
 const observed={item:{fileId:10,state:'provisional'},unlinkedSource:{locationId:30,size:101},
   observedPaths:[{ManagedFolderID:1,RelativePath:'Example.mkv'}]};
 const ordinary={...event,UsedExistingHashes:true};
 for(const patch of [{UsedExistingHashes:null},{UsedExistingHashes:1},{UsedExistingHashes:undefined},
   {IsNewFile:false},{IsNewVideo:false},{CrossReferences:[{}]},{ManagedFolderID:2}]){
   history.fileEvent('file:hashed',{...ordinary,...patch});history.observed(observed);history.completed(done);
 }
 history.fileEvent('file:hashed',ordinary);history.observed(observed);history.clear();history.completed(done);
 assert.equal(writes.length,0);
 for(const first of [true,false]){
   history.clear();history.fileEvent('file:hashed',ordinary);
   if(first)history.observed(observed);
   else history.completed(done);
   assert.equal(writes.length,first?0:1);
   if(first)history.completed(done);
   else history.observed(observed);
   assert.equal(writes.length,first?1:2);
 }
});
