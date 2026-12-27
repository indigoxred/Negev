import test from 'node:test';
import assert from 'node:assert/strict';
import { attachPosterRecovery, createPosterQueue } from '../src/web/public/poster-recovery.mjs';

const fixture=(status=503,retryAfter='90')=>{
  const events={},classes=new Set();let callback,delay,cancelled=0,writes=0,probes=0,src='/api/catalogue/posters/anidb/1';
  const image={isConnected:true,classList:{add:x=>classes.add(x),remove:x=>classes.delete(x)},
    addEventListener:(name,fn)=>{events[name]=fn;},getAttribute:()=>src,
    set src(value){src=value;writes++;}};
  attachPosterRecovery(image,{now:()=>1000,probe:async()=>{probes++;return new Response(null,{status,headers:retryAfter?{'Retry-After':retryAfter}:{}});},schedule:(fn,ms)=>{callback=fn;delay=ms;return 1;},cancel:()=>{cancelled++;}});
  return{image,events,classes,run:()=>callback?.(),get probes(){return probes;},get delay(){return delay;},get writes(){return writes;},get cancelled(){return cancelled;}};
};
test('failed native lazy artwork retries once after the actual cooldown, without cache-busting',async()=>{
  const f=fixture();await f.events.error();assert.equal(f.classes.has('missing-art'),false);
  assert.equal(f.delay,90000);f.run();assert.equal(f.writes,1);
  assert.equal(f.classes.has('missing-art'),false);await f.events.error();f.run();
  assert.equal(f.writes,1,'the same timer callback cannot submit another retry');
  assert.equal(f.probes,1,'failed retry cannot create another status probe');
});
test('successful, detached or repurposed image nodes do not retry stale artwork',async()=>{
  const success=fixture();await success.events.error();success.events.load();
  assert.equal(success.cancelled,1);success.run();assert.equal(success.writes,0);
  const detached=fixture();await detached.events.error();detached.image.isConnected=false;detached.run();assert.equal(detached.writes,0);
  const changed=fixture();await changed.events.error();changed.image.src='/other';changed.run();assert.equal(changed.writes,1);
});
test('real missing artwork is not retried and invalid far-future cooldowns cannot overflow timers',async()=>{
  for(const f of[fixture(404,null),fixture(503,'999999999999999999999')]){
    await f.events.error();assert.equal(f.delay,undefined);f.run();assert.equal(f.writes,0);
  }
  const date=fixture(503,'Thu, 01 Jan 1970 00:01:31 GMT');await date.events.error();assert.equal(date.delay,90000);
  const available=fixture(200,null);await available.events.error();assert.equal(available.delay,61000);available.run();assert.equal(available.writes,1);
});

test('60 nearby posters prioritize the visible row and never exceed four reads',async()=>{
 const {createPosterQueue}=await import('../src/web/public/poster-recovery.mjs');
 let deliver;
 const enqueue=createPosterQueue({height:()=>700,Observer:class {
   constructor(fn){deliver=fn} observe(){} unobserve(){}
 }});
 const cards=Array.from({length:60},(_,i)=>{
   const node={isConnected:true,getBoundingClientRect(){},getAttribute(){return this.src},
     addEventListener(type,fn){this[type]=fn}};
   enqueue(node,'/poster/'+i);
   return node;
 });
 deliver(cards.map((target,i)=>({target,isIntersecting:true,boundingClientRect:{top:i<56?750:50,bottom:800}})));
 assert.equal(cards.filter(x=>x.src).length,4);
 assert.ok(cards.slice(-4).every(x=>x.src));
 const done=new Set();
 while(done.size<60){
   const pending=cards.filter(x=>x.src&&!done.has(x));
   assert.ok(pending.length>0&&pending.length<=4);
   pending.forEach(node=>{done.add(node);node.load()});
 }
});

function scroll(probe){
  let ms=0,deliver;
  const timers=new Map(),reads=[];
  const enqueue=createPosterQueue({height:()=>700,now:()=>ms,probe,
    schedule:(fn,delay)=>{timers.set(fn,ms+delay);return fn},cancel:fn=>timers.delete(fn),
    Observer:class{constructor(fn){deliver=fn} observe(node){node.visible=true} unobserve(node){node.visible=false}}});
  const cards=(count,start=1,route='anidb/')=>Array.from({length:count},(_,i)=>{
    const node=new EventTarget(),classes=new Set();
    Object.assign(node,{classes,isConnected:true,getBoundingClientRect(){},
      getAttribute(){return this.url},classList:{add:x=>classes.add(x),remove:x=>classes.delete(x)}});
    Object.defineProperty(node,'src',{set(value){this.url=value;reads.push(this)}});
    enqueue(node,'/api/catalogue/posters/'+route+(i+start));
    return node;
  });
  return {cards,reads,show(nodes){deliver(nodes.filter(n=>n.visible).map(target=>({
    target,isIntersecting:true,boundingClientRect:{top:50,bottom:200}})))},
    finish(type='load'){while(reads.length)reads.shift().dispatchEvent(new Event(type))},
    advance(time){ms=time;for(const [fn,at] of [...timers])if(at<=ms&&timers.delete(fn))fn()}};
}
test('216 distinct rapid scroll cards share one minute across views, back navigation reuses warm URLs',()=>{
  const f=scroll(),first=f.cards(120),next=f.cards(96,121);
  f.show(first);f.finish();f.show(next);f.finish();
  assert.equal(next.filter(n=>n.url).length,60);
  const back=f.cards(20),other=f.cards(2,1,'');
  f.show(back);f.show(other);f.finish();
  assert.ok([...back,...other].every(n=>n.url));
  next[60].isConnected=false;
  f.advance(60_000);assert.equal(f.reads.length,0);
  f.advance(61_000);assert.equal(f.reads.length,4);f.finish();
  assert.equal(next.filter(n=>n.url).length,95);
});
test('GET throttled but HEAD healthy holds one shared queue and retries visible posters only',async()=>{
  let probes=0;
  const f=scroll(async()=>{probes++;return new Response(null,{status:200})});
  const batch=f.cards(40);
  f.show(batch);f.finish('error');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(probes,1);assert.equal(f.reads.length,0);
  assert.ok(batch.every(n=>!n.classes.has('missing-art')));
  f.advance(60_000);assert.equal(f.reads.length,0);
  f.advance(61_000);f.show(batch.slice(1));assert.equal(f.reads.length,4);
  f.finish();assert.equal(batch[0].visible,true);
  assert.ok(batch.slice(1).every(n=>n.url&&!n.visible));
});
