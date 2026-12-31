import test from 'node:test';
import assert from 'node:assert/strict';
import {createAniDbCorrespondence} from '../src/identity/anidb-correspondence.mjs';
import {planRegisteredCandidate} from '../src/acquisition/registered-single-release.mjs';

for (const mode of ['same', 'change', 'outage', 'ambiguous', 'expiry', 'pack', 'pack cached']) {
  test('registered check at return with ' + mode, async () => {
    const files = [1,2].map(n => ({name:'Example - 0'+n+' ['+String(n).repeat(8)+'].mkv',
      size:100+n, episodeIds:[n]}));
    let at = 10, reads = 0, checks = 0, changed = false;
    const inspect = createAniDbCorrespondence({now:()=>at, fetchImpl:async url=>{
      reads++;
      const n = Number(url.searchParams.get('size')) - 100;
      const row = {size:100+n,crc32:String(n).repeat(8),anidb_file_id:n,
        anidb_id:42,anidb_episode_id:n,ed2k:'A'.repeat(32)};
      if (changed) {
        if (mode==='outage') return new Response(null,{status:503});
        if (mode==='ambiguous') return Response.json([row,row]);
        row.ed2k = (mode==='same'?'a':'B').repeat(32);
      }
      return Response.json([row]);
    }});
    const pack = mode.startsWith('pack');
    const accept = n=>({state:'accepted',fileId:n,isCorrupted:false,coverage:[{start:0,end:100}]});
    const read = args=>inspect.readRegisteredIdentity({...args,verify:async ({episodeIds:[n]})=>{
      checks++;
      if (n===(pack?2:1)) {
        if (mode==='expiry') at+=21600000;
        else {
          changed=true;
          await inspect.readRegisteredIdentity({file:files[0],anidbId:42,fresh:true,verify:async()=>({state:'held'})});
        }
      }
      return accept(n);
    }});
    if (pack) {
      if (mode==='pack cached') await read({file:files[0],anidbId:42,checkingPack:true});
      const result=await planRegisteredCandidate({
        request:{kind:'series',anidbId:42,episodeIds:[1,2]}, regularPack:true,
        detail:{state:'details',complete:true,anidbId:42,total:2,
          episodes:[1,2].map(id=>({id,type:'Episode',number:id}))},
        prepared:{state:'prepared_stopped',files},readRegisteredIdentity:read});
      assert.equal(result?.state,'held');
    } else {
      const result=await read({file:files[0],anidbId:42});
      if (mode==='same') assert.equal(result,'A'.repeat(32));
      else assert.equal(result?.state,'held');
    }
    assert.equal(checks,pack?2:1);
    assert.equal(reads,pack?3:mode==='expiry'?1:2);
  });
}
