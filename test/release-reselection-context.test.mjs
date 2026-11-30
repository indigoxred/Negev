import test from 'node:test';import assert from 'node:assert/strict';
import {createReleaseSelection} from '../src/acquisition/release-selection.mjs';
for(const mode of ['legacy','ordinary','auto','preview','consumed'])test('release context exposes only current legacy Manual recovery: '+mode,async()=>{
 let needed=mode!=='ordinary',control={mode:mode==='auto'?'auto':'manual',phase:mode==='consumed'?'consumed':'chosen',revision:1};
 const request={id:1,anidbId:42,kind:'series',monitorFuture:false,episodeIds:[1001],...(mode==='preview'?{preview:true}:{})};
 const selection=createReleaseSelection({requests:{getRequest:()=>request,getReleaseControl:()=>control},
  discoverCandidates:async()=>({state:'candidates',items:[]}),previewCandidate:async()=>null,
  loadDetail:async()=>({state:'details',releaseStatus:'FINISHED'}),readReselectionRequired:()=>needed,now:()=>100});
 assert.equal((await selection.context(1)).reselectionRequired===true,mode==='legacy');
 assert.equal(selection.contextSnapshot(1).reselectionRequired===true,mode==='legacy');
 needed=false;assert.notEqual((await selection.context(1)).reselectionRequired,true,'cached metadata cannot retain recovery capability');
 needed=true;control={...control,phase:'consumed'};
 assert.notEqual(selection.contextSnapshot(1).reselectionRequired,true,'changed control revokes recovery immediately');
});
