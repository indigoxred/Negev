import test from 'node:test';
import assert from 'node:assert/strict';
import {mountManagement} from '../src/web/public/management.mjs';
import {element} from './helpers/controller-dom.mjs';

for(const outcome of ['success','failure'])for(const action of ['close','switch','overlap']){
  test('late password '+outcome+' leaves the new operation alone after '+action,async t=>{
    const nodes=new Map(),byId=id=>{
      if(!nodes.has(id))nodes.set(id,element());
      return nodes.get(id);
    };
    const dialog=byId('manage-account'),form=byId('change-password'),button=element('button');
    form.append(button);
    form.reset=()=>{form.draft=''};
    const calls=[];
    let session=1,cleared=0;
    t.mock.method(globalThis,'FormData',function(){return []});
    mountManagement({byId,sessionResponses:{current:()=>session,isCurrent:id=>id===session},
      message(){},clearWorkspace(){cleared++},api:async path=>path.endsWith('devices')?{devices:[]}:
      new Promise((resolve,reject)=>calls.push({resolve,reject}))});
    const submit=()=>form.onsubmit({preventDefault(){},currentTarget:form});
    byId('manage-devices').onclick();
    await Promise.resolve();
    const first=submit();
    if(action==='switch')session++;
    if(action!=='overlap'){dialog.close();dialog.onclose();byId('manage-devices').onclick();await Promise.resolve();}
    form.draft='new input';
    const second=action==='close'?null:submit();
    if(outcome==='success')calls[0].resolve();else calls[0].reject(new Error('stale'));
    await first;
    assert.equal(form.draft,'new input');
    assert.equal(dialog.open,true);
    assert.equal(button.disabled,!!second);
    assert.equal(cleared,0);
    assert.doesNotMatch(byId('device-feedback').textContent,/stale/);
    if(second){calls[1].reject(new Error('current'));await second;
      assert.equal(button.disabled,false);assert.equal(form.draft,'');}
  });
}
