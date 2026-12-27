import test from 'node:test';
import assert from 'node:assert/strict';
import {mountManagement} from '../src/web/public/management.mjs';
import {element} from './helpers/controller-dom.mjs';

for(const outcome of ['success','failure'])for(const action of ['closed','close','switch','overlap']){
  test('late password '+outcome+' leaves the new operation alone after '+action,async t=>{
    const nodes=new Map(),byId=id=>{
      if(!nodes.has(id))nodes.set(id,element());
      return nodes.get(id);
    };
    const dialog=byId('manage-account'),form=byId('change-password'),button=element('button');
    form.append(button);
    form.reset=()=>{form.draft=''};
    const calls=[],messages=[];
    let session=1,cleared=0;
    t.mock.method(globalThis,'FormData',function(){return []});
    mountManagement({byId,sessionResponses:{current:()=>session,isCurrent:id=>id===session},
      message(text){messages.push(text)},clearWorkspace(){cleared++;session++},api:async path=>path.endsWith('devices')?{devices:[]}:
      new Promise((resolve,reject)=>calls.push({resolve,reject}))});
    const submit=()=>form.onsubmit({preventDefault(){},currentTarget:form});
    byId('manage-devices').onclick();
    await Promise.resolve();
    const first=submit();
    if(action==='switch')session++;
    if(action!=='overlap'){dialog.close();dialog.onclose();if(action!=='closed')byId('manage-devices').onclick();await Promise.resolve();}
    form.draft='new input';
    const second=action.startsWith('close')?null:submit();
    if(outcome==='success')calls[0].resolve();else calls[0].reject(new Error('stale'));
    await first;
    assert.equal(form.draft,'new input');
    assert.equal(dialog.open,action!=='closed');
    assert.equal(button.disabled,!!second);
    const revoked=outcome==='success'&&action!=='switch';
    assert.equal(cleared,revoked?1:0);
    assert.deepEqual(messages,revoked?['Password changed. Sign in again on each device.']:[]);
    assert.doesNotMatch(byId('device-feedback').textContent,/stale/);
    if(second){calls[1].reject(new Error('current'));await second;
      assert.equal(button.disabled,revoked);assert.equal(form.draft,revoked?'new input':'');}
  });
}

test('service health and events render without the retired Shoko worker',async t=>{
  const nodes=new Map(),byId=id=>{
    if(!nodes.has(id))nodes.set(id,element());
    return nodes.get(id);
  };
  const old=globalThis.document;
  globalThis.document={createElement:element};
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old});
  byId('service-status').open=true;
  mountManagement({byId,sessionResponses:{current:()=>1,isCurrent:()=>true},
    api:async path=>path==='/api/admin/status'?
      {version:'0.0.481',database:'ready',providers:[{name:'Shoko',state:'ready'}],holds:0}:
      {artworkSinceStart:{reads:885,transientFailures:72,missing:16,queues:{},throttled429:72,
        unavailable503:0,probes:44,repeatedGets:276},events:[{at:1,action:'sample',outcome:'ok'}]}});
  await byId('refresh-status').onclick();
  assert.match(byId('status-details').textContent,/72 HTTP 429.*Shoko · ready.*Actions and holds/);
  assert.match(byId('event-log').textContent,/sample · ok/);
});
