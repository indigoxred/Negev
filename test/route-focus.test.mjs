import test from 'node:test';import assert from 'node:assert/strict';
import {createRouteFocus} from '../src/web/public/route-focus.mjs';
function fixture(browseHash='#/discover?q=fixture'){
 const location={hash:browseHash},calls=[];
 const body={},main={focus:options=>{calls.push({id:'main',options});document.activeElement=main;}};
 const link={isConnected:true,hidden:false,getAttribute:()=> '#/title/42',closest:selector=>selector==='[hidden]'?link.hidden?{}:null:selector==='[id]'?{id:'results'}:link,
  matches:()=>true,focus:options=>{calls.push({id:'result',options});document.activeElement=link;}};
 let result=link;const document={body,activeElement:body,querySelectorAll:()=>result?[result]:[]};
 const container={querySelectorAll:()=>result?[result]:[]};
 const focus=createRouteFocus({document,location,byId:id=>id==='results'?container:main});
 const navigate=(page,id)=>{location.hash=page==='title'?'#/title/'+id:browseHash;focus.navigate({hash:location.hash,page,anidbId:id});};
 return {focus,navigate,document,location,link,main,calls,container,replace:()=>{link.isConnected=false;const fresh={...link,isConnected:true,focus:options=>{calls.push({id:'replacement',options});document.activeElement=fresh;}};result=fresh;document.activeElement=body;return fresh;}};
}
test('title entry focuses the stable main landmark once, then restores its originating result',()=>{
 const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);
 assert.equal(x.document.activeElement,x.main);x.navigate('title',42);assert.equal(x.calls.length,1,'duplicate route notification must not steal focus');
 x.navigate('discover');x.focus.restore();assert.equal(x.document.activeElement,x.link);assert.deepEqual(x.calls[0].options,{preventScroll:true});
 const fresh=x.replace();x.focus.restore();assert.equal(x.document.activeElement,fresh,'asynchronously replaced result receives focus again');
});
for(const boundary of ['intent','reset','hidden','different-route'])test('focus restoration respects '+boundary,()=>{
 const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);x.navigate('discover');
 if(boundary==='intent')x.focus.cancel();if(boundary==='reset')x.focus.reset();if(boundary==='hidden')x.link.hidden=true;
 if(boundary==='different-route')x.location.hash='#/library';
 x.focus.restore();assert.equal(x.document.activeElement,x.main);
});
test('newly focused form controls are never displaced by a delayed result render',()=>{
 const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);x.navigate('discover');
 const input={};x.document.activeElement=input;x.focus.restore();assert.equal(x.document.activeElement,input);
});
test('replacement lookup stays in the original list when another list has the same title',()=>{
 const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);x.navigate('discover');
 const fresh=x.replace(),wrong={...fresh,focus:()=>assert.fail('wrong same-title list received focus')};x.document.querySelectorAll=()=>[wrong,fresh];
 x.focus.restore();assert.equal(x.document.activeElement,fresh);
});
test('a control inside a closed disclosure is not a visible restoration target',()=>{
 const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);x.navigate('discover');
 x.link.getClientRects=()=>[];x.focus.restore();assert.equal(x.document.activeElement,x.main);
});


test('a legitimately removed originating card falls back to the main landmark',()=>{
  const x=fixture();x.navigate('discover');x.document.activeElement=x.link;x.navigate('title',42);x.navigate('discover');
  x.link.isConnected=false;x.container.querySelectorAll=()=>[];x.document.activeElement=x.document.body;
  x.focus.restore();assert.equal(x.document.activeElement,x.main);
});

for (const hidden of [true, false]) {
  test('title Back can return focus only after its focused link is hidden: '+hidden, () => {
    const x = fixture();
    const titleBack = { id: 'back-to-discover', closest: selector => selector === '[hidden]' && hidden ? {} : null };
    x.navigate('discover');
    x.document.activeElement = x.link;
    x.navigate('title', 42);
    x.document.activeElement = titleBack;
    x.navigate('discover');
    x.focus.restore();
    assert.equal(x.document.activeElement, hidden ? x.link : titleBack);
  });
}

for (const mode of ['browser Back', 'page Back', 'other control']) {
  test(`only the disclosure that supplied the title link reopens on Airing ${mode}`, () => {
    const x = fixture('#/airing');
    const tracked = { open: true, isConnected: true, closest: () => null };
    const previous = x.link.closest;
    x.link.closest = selector => selector === '#tracked-titles[open]'
      ? tracked.open ? tracked : null : previous(selector);
    x.link.getClientRects = () => tracked.open ? [{}] : [];
    x.navigate('airing');
    // Some pointer input activates an anchor without making it active first.
    x.focus.rememberTrackedLink?.(x.link);
    x.navigate('title', 42);
    tracked.open = false;
    const returnFocus = mode === 'page Back'
      ? { id: 'back-to-discover', closest: () => ({}) } : mode === 'other control' ? {} : x.main;
    x.document.activeElement = returnFocus;
    x.navigate('airing');
    x.focus.restore();
    assert.equal(tracked.open, mode !== 'other control');
    assert.equal(x.document.activeElement, mode === 'other control' ? returnFocus : x.link);
  });
}
