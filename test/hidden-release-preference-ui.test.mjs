import test from 'node:test';
import assert from 'node:assert/strict';
import {element} from './helpers/controller-dom.mjs';
import {createReleaseDialog} from '../src/web/public/release-dialog.mjs';
test('hidden saved group supports explicit replace and clear without saving an untouched empty editor',async()=>{
 const previous=globalThis.document,body=element('body'),commands=[];globalThis.document={body,createElement:element};
 let control={mode:'auto',phase:'consumed',revision:2,preference:{groupHidden:true,audio:'japanese'}};
 const context={confirmedAiring:true,preferredGroupHidden:true,metadataRestricted:true};
 const picker=createReleaseDialog({element,api:async(_url,options)=>{if(options){const command=JSON.parse(options.body);commands.push(command);control={...control,revision:control.revision+1};return {state:'updated',control,context}}return {control,context}}});
 try{
  await picker.open({requestId:12,title:'Safe title',preferenceOnly:true});
  assert.match(body.textContent,/Saved group hidden/);
  const editor=body.querySelector('.release-preference-editor'),input=editor.querySelector('input'),save=editor.querySelectorAll('button').find(node=>node.textContent==='Save group'),clear=editor.querySelectorAll('button').find(node=>node.textContent==='Clear preference');
  assert.equal(input.value,'');assert.equal(clear.disabled,false);await save.click();await new Promise(resolve=>setImmediate(resolve));assert.equal(commands.length,0,'empty untouched hidden input is not a clear intent');
  input.value='ExplicitGroup';await save.click();await new Promise(resolve=>setImmediate(resolve));assert.equal(commands.length,1);assert.equal(commands[0].group,'ExplicitGroup');
  await clear.click();await new Promise(resolve=>setImmediate(resolve));assert.equal(commands.length,2);assert.equal(commands[1].group,null);
 }finally{picker.close();globalThis.document=previous}
});
