import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const strict of [true,false])for(const mode of ['episode','series','first','other','only','changed','withdrawn','interrupted','absent','wrong','dub','resolution','competing','waiting','weaker','delay']){
  test('saved '+(strict?'subscription ':'preference ')+mode+' across a watch page',async t=>{
    const fallback=['waiting','weaker','delay'].includes(mode);
    const ids=[3,4],n=26,items=Array.from({length:n},(_,i)=>{
      const target=i===n-1;
      const group=(mode==='only'&&!target || mode==='other'&&target || fallback&&!target)?'Other':'Team';
      const title='['+group+'] Example ';
      const good=target&&!['absent','delay'].includes(mode)||i===24&&fallback||i===0&&['first','competing'].includes(mode);
      const label=target&&mode==='resolution'?'720p':'1080p';
      return {...release('item'+i,title+'S01E03 WEB '+label+(target&&mode==='dub'?' English Dub Only':'')),
        indexerId:ids[i%2],seeders:target&&mode==='weaker'?4:80-Math.floor(i/2),fileSize:210000000+i,
        names:[title+(target&&mode==='wrong'?'S02E03':'- '+(good?'03':'02'))+' ['+(100+i)+'].mkv']};
    });
    let now=NOW,reads=0,changed=false,deadline;
    const f=await fixture(t,{native:true,feed:true,episodes:3,requested:[1,2,3],owned:[1,2],items,indexerIds:ids,
      searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds:ids,includeProxyUrl:true,
        baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async url=>{
          const params=new URL(url).searchParams;
          reads++;
          assert.equal(params.get('limit'),'25');
          if(mode==='interrupted'&&params.get('query')==='Example')return new Response(null,{status:503});
          if(params.get('query')!==(mode==='series'?'Example':'Example 03'))return Response.json([]);
          return Response.json(rows.slice(0,changed&&mode==='withdrawn'?25:n).map(row=>({...row,
            downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
        }})});
    f.detail.format='TV Series';
    const save=(revision,group)=>assert.equal(f.requests.updateReleasePreference(f.requestId,revision,
      {group,...(strict?{strict:true,...(mode==='episode'?{automatic:true}:{})}:{}),resolution:1080,
        audio:'japanese',knownEpisodeIds:[1001,1002],createdMs:now},now).state,'updated');
    save(0,'Team');
    for(let turn=0;turn<25&&!f.added.length;turn++){
      if(turn%5===0||changed)f.reopen();
      const queue=openAcquisitionRequestQueue(f.dbPath);
      try{
        const before=f.inspected.length,prior=reads;
        f.setClock(now);
        await createAcquisitionPageWorker({queue,limit:1,now:()=>now,processRequest:args=>f.run(args)}).runOnce();
        assert.ok(f.inspected.length-before<=5);
        assert.ok(reads-prior<=2);
        const check=queue.getResult(f.requestId);
        if(fallback&&!strict&&!deadline){
          deadline=f.requests.getPreferredWait(f.requestId,now)?.deadlineMs;
          if(deadline)assert.equal(deadline,now+7200000);
        }
        if(check?.reason==='candidate_window_exhausted'&&!changed){
          assert.equal(check.nextDueMs,now+60000);
          if(mode==='changed')save(1,'NewGroup');
          changed=true;
        }
        if(check?.nextDueMs>now+60000){
          if(!strict&&['weaker','delay'].includes(mode)){
            const wait=f.requests.getPreferredWait(f.requestId,now);
            assert.ok(wait);
            assert.equal(check.nextDueMs,wait.deadlineMs);
            assert.equal(wait.deadlineMs,deadline);
            assert.deepEqual(f.added,[]);
            now=wait.deadlineMs;
            continue;
          }
          break;
        }
        now=Math.max(now+15000,check?.nextDueMs??0);
      }finally{queue.close();}
    }
    const expected=!strict&&['delay','weaker'].includes(mode)?['item24']:
      ['episode','series','only','waiting','weaker'].includes(mode)||(!strict&&mode==='resolution')?['item25']:
      ['competing','first'].includes(mode)?['item0']:[];
    if(fallback&&!strict){
      assert.ok(deadline);
      assert.equal(now<deadline,mode==='waiting');
    }
    assert.deepEqual(f.added,expected);
    if(f.added.length){
      assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1003]]);
      f.reopen();await f.runStart(1);
    }
    assert.deepEqual(f.started,expected);
  });
}
