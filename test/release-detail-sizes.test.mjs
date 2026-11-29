import assert from 'node:assert/strict';
import test from 'node:test';
import { element } from './helpers/controller-dom.mjs';
import { compactReleaseRow } from '../src/web/public/release-row.mjs';
for(const rejected of [false,true])test(`expanded release sizes remain readable and exact (rejected=${rejected})`,async()=>{
  const bytes=rejected?1610612736:2048;
  const row=compactReleaseRow({element,candidate:{title:'Example 1080p',eligible:true,size:1024,seeders:10},
    inspect:async()=>{
      if(rejected){const error=Error('Could not map');error.inspectedFiles=[{name:'Unmapped.mkv',size:bytes,type:'video'}];throw error;}
      return {files:[{name:'Video.mkv',episodeIds:[1001]}],episodeIds:[1001],subtitles:[{name:'Video.en.srt',size:bytes}]};
    },isCurrent:()=>true,isBusy:()=>false,setBusy(){},onError:()=> 'Could not map',choose:async()=>{},onSelected(){}});
  const details=row.querySelector('details');details.open=true;await details.emit('toggle');await new Promise(resolve=>setImmediate(resolve));
  const detail=rejected?row.querySelector('.release-inspected-file'):
    row.querySelectorAll('p').find(node=>node.textContent.includes('Video.en.srt'));
  assert.match(detail.textContent,rejected?/1\.50 GiB/:/2\.00 KiB/);
  assert.equal(detail.title,`${bytes.toLocaleString()} bytes`);
  assert.equal(detail.dataset.bytes,String(bytes));
  assert.equal(row.querySelector('.release-pick').disabled,rejected,'inspection failures still cannot be picked');
});
