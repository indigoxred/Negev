import assert from 'node:assert/strict';
import test from 'node:test';
import { element } from './helpers/controller-dom.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { createAdminController } from '../src/web/public/admin-controller.mjs';
for(const status of ['used','active','revoked','expired'])for(const createdMs of [null,undefined,1000]){
 test(`invitation separates creator and redeemer (status=${status},created=${createdMs})`,async()=>{
  const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
  const controller=createAdminController({byId,element,state:{user:{id:7,role:'admin'}},sessionResponses:createResponseEpoch(),
    api:async()=>({items:[{id:1,status,createdMs,createdBy:'Pure',usedBy:'Yuuki',usedMs:null,expiresMs:null,revokedMs:null}],nextBeforeId:null})});
  await controller.loadInvites();const text=byId('admin-invites').textContent;
  assert.match(text,createdMs==null?/created by Pure/:/created .* by Pure/);
  assert.doesNotMatch(text,/Invalid Date|undefined|null|on\s+·|expires\s+·/);
  if(status==='used')assert.match(text,/used by Yuuki/);
 });
}
