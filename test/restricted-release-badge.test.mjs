import assert from 'node:assert/strict';import test from 'node:test';
import {restrictedReleaseView} from '../src/web/restricted-release-view.mjs';
import {correspondenceLevel} from '../src/acquisition/release-selection.mjs';
import {compactReleaseRow} from '../src/web/public/release-row.mjs';
for(const states of [['previously_verified','unknown'],['likely','likely'],['previously_verified','previously_verified'],['unknown','unknown']])test('restricted full-pack badge agrees with server receipt: '+states.join('+'),async()=>{
  const all=[];const element=(tag,textContent,className='')=>{const e={tag,textContent,className,children:[],dataset:{},append(...c){this.children.push(...c);},replaceChildren(...c){this.children=c;},setAttribute(){},addEventListener(){},classList:{add(){},toggle(){}}};all.push(e);return e;};
  const files=states.map((state,i)=>({name:'private-file-'+i+'.mkv',size:100+i,episodeIds:[1+i]}));
  const preview={state:'preflight',episodeIds:[1,2],files,coverage:{coveredEpisodeCount:2,requestedEpisodeCount:2},correspondence:{files:files.map((file,i)=>({...file,state:states[i]}))}};
  const view=restrictedReleaseView(preview,{episodeIds:[1,2]});let inspect;
  compactReleaseRow({candidate:{title:'Release 1',eligible:true,size:201},element,inspect:async()=>view,choose:async()=>{},isCurrent:()=>true,isBusy:()=>false,setBusy(){},onError(){},onSelected(){},observeEvidence:(_,fn)=>inspect=fn});
  await inspect();
  const tier=correspondenceLevel(preview),badge=all.find(e=>e.className.includes('release-registration'));
  assert.ok(badge.className.includes('registration-'+tier),badge.textContent);
  assert.equal(view.registration,tier);
  for(const [i,state]of states.entries())if(state!=='previously_verified')assert.ok(!JSON.stringify(view).includes(files[i].name),'unverified filename stays hidden');
});
