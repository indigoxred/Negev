import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {loadIdentityInstallation} from '../src/availability/identity-installation.mjs';
import {mediaPage,ranges,classifyMedia} from '../src/web/media-reconciliation.mjs';
import {reconcile} from '../tools/reconcile-comparison.mjs';

test('manifest survives omitted, reverted, corrupted and restored editions and guards unrelated IDs',t=>{
 const dir=mkdtempSync(join(tmpdir(),'negev-manifest-')),path=join(dir,'fixture.sqlite'),file=path+'.identities.json';
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const options={index:()=>({regularEpisodes:[{id:1,number:1}]}),trusted:()=>true,sections:new Set([10]),
  witness:()=>({state:'available',unique:true,verifiedAtMs:3})};
 const target={anidbId:2,episodeId:1};
 const write=evidence=>{
   const editions=[{anidbId:2,evidence,sources:[{anime:2,file:1,registered:1,library:10,rating:4,
     part:3,media:2,stamp:'1:2:3:4',path:'/video',segments:['A']}],episodes:[{episodeId:1,number:1,count:1,parts:[[1,1]]}]}];
   const sha256=createHash('sha256').update(JSON.stringify(editions)).digest('hex');
   writeFileSync(file,JSON.stringify({version:1,editions,sha256}));return sha256;
 };
 const open=opts=>loadIdentityInstallation(path,options,opts);
 assert.equal(open(),undefined);
 const first=write('Reviewed in isolation');
 assert.equal(open().resolve(target).state,'available');
 rmSync(file);
 for(const change of [()=>{},()=>writeFileSync(file,'{'),()=>write('Second revision')]){
   change();const view=open();assert.equal(view.warning,true);assert.equal(view.resolve(target).state,'unknown');
   assert.deepEqual([...view.project(2,new Set([1,5]))],[5]);assert.equal(view.resolve({anidbId:1,episodeId:1}),null);
 }
 assert.throws(()=>open({replace:'0'.repeat(64)}));
 assert.equal(open({replace:first}).resolve(target).state,'available');
 write('Reviewed in isolation');assert.equal(open().warning,true);
 write('Second revision');assert.equal(open().resolve(target).state,'available');
});
test('reconciliation prevents double counts and preserves original findings',()=>{
 const rows=[{a:2,id:4,original:'Regular',classification:'Regular'}],entry={current:'Verified • exact',resolved:true,date:'2026-01-01',action:'None',evidence:[1]};
 const by=new Map([['2:4',entry]]);
 assert.equal(reconcile(rows,by,1).out[0].original,'Regular');
 assert.throws(()=>reconcile(rows,by));assert.throws(()=>reconcile([...rows,...rows],new Map([...by,['a',entry]]),2));
 assert.throws(()=>reconcile(rows,new Map([['2:4',{...entry,resolved:false}]]),1));
});
test('admin filters, ranges, paging and per-coordinate evidence categories',()=>{
 assert.equal(ranges([3,4,5,9,9]),'3–5, 9');
 const base={episode:{number:3,airDate:'2010-01-01'},asOf:'2026-01-01'};
 for(const [category,extra] of Object.entries({identity:{review:{state:'unknown'}},withdrawn:{review:{state:'absent'}},verified:{present:true},gap:{},recap:{episode:{...base.episode,title:'Summary 1'}},provisional:{registered:{provisional:true}},future:{episode:{airDate:'2030-01-01'}},undated:{episode:{}},unaired:{episode:{...base.episode,title:'Unaired'}},unverified:{registered:{parts:1}},registered:{registered:{parts:0}},checking:{observed:{priority:1}},edition:{edition:true},search:{request:{searching:true}},processing:{request:{processing:true}},registration:{request:{registration:true}},stale:{observed:{verified:5}}}))
   assert.equal(classifyMedia({...base,...extra}),category);
 const groups=Array.from({length:1000},(_,i)=>({id:i+1,title:'Title '+(i+1),verified:i,total:1000,library:true,rows:[{category:'gap',action:true,number:2}]}));
 const data=mediaPage({groups},{page:'2',expand:'985'});
 assert.equal(data.total,1000);assert.equal(data.items[0].details.length,1);
 assert.equal(mediaPage({groups},{episode:'3'}).total,0);
 assert.equal(mediaPage({groups},{q:'Title 1000'}).total,1);
});
