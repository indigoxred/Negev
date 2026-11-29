import assert from 'node:assert/strict';
import test from 'node:test';
import { createStartupDiagnostics } from '../src/web/public/startup-diagnostics.mjs';
for(const slow of ['none','modules','session'])test(`startup timings distinguish bounded phases without private data: ${slow}`,()=>{
  const reports=[];let now=slow==='modules'?6000:200;
  const performance={now:()=>now,getEntriesByType:type=>type==='navigation'?[{domainLookupStart:1,domainLookupEnd:4,
    connectStart:4,connectEnd:14,requestStart:15,responseStart:45,responseEnd:55,name:'https://negev.test/?invite=private-code'}]:[
      {name:'https://negev.test/app.js?secret=private-code',responseEnd:100,transferSize:2000},
      {name:'https://negev.test/controller.mjs',responseEnd:180,transferSize:1000},
      {name:'https://other.test/beacon.js?key=secret',responseEnd:9999,transferSize:99999}]};
  const diagnostics=createStartupDiagnostics({performance,origin:'https://negev.test',report:value=>reports.push(value)});
  now+=slow==='session'?15000:24;
  diagnostics.finish('signed_out');diagnostics.finish('signed_in');
  assert.equal(reports.length,slow==='none'?0:1);
  if(reports.length){assert.equal(reports[0].scriptCount,2);assert.equal(reports[0].scriptTransferBytes,3000);
    assert.equal(reports[0].sessionMs,slow==='session'?15000:24);assert.equal(reports[0].outcome,'signed_out');
    assert.doesNotMatch(JSON.stringify(reports),/private-code|secret|invite|https:|beacon/);}
});
test('missing or failing Performance APIs cannot affect session handling',()=>{
  for(const performance of [undefined,{now(){throw Error('unavailable')}}])assert.doesNotThrow(()=>createStartupDiagnostics({performance,report(){throw Error('logger')}}).finish('retry'));
  assert.doesNotThrow(()=>createStartupDiagnostics({performance:{now:()=>6000,getEntriesByType:()=>[]},report(){throw Error('logger')}}).finish('retry'));
});
