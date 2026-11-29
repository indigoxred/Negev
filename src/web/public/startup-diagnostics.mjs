// One local console receipt for a slow initial load. Never collect URLs,
// account data, request bodies, link codes, cookies or persistent identifiers.
export function createStartupDiagnostics({performance=globalThis.performance,
  origin=globalThis.location?.origin,report=value=>console.info('Negev startup timings',value)}={}) {
  let started=null,finished=false;
  try{started=performance.now();}catch{/* Optional diagnostic only. */}
  const ms=value=>Number.isFinite(value)?Math.round(Math.max(0,Math.min(value,3600000))):0;
  return {finish(outcome){
    if(finished)return;
    finished=true;
    try{
      const at=performance.now();
      if(!Number.isFinite(started)||!Number.isFinite(at)||at<5000)return;
      const navigation=performance.getEntriesByType('navigation')[0];
      const scripts=performance.getEntriesByType('resource').slice(0,200).filter(entry=>{
        try{const url=new URL(entry.name);return url.origin===origin&&/\.(?:mjs|js)$/.test(url.pathname);}catch{return false;}
      });
      report({outcome:['signed_in','signed_out','retry'].includes(outcome)?outcome:'unknown',
        atMs:ms(at),moduleReadyMs:ms(started),sessionMs:ms(at-started),
        dnsMs:ms(navigation?.domainLookupEnd-navigation?.domainLookupStart),
        connectMs:ms(navigation?.connectEnd-navigation?.connectStart),
        htmlFirstByteMs:ms(navigation?.responseStart-navigation?.requestStart),
        htmlBodyMs:ms(navigation?.responseEnd-navigation?.responseStart),
        scriptCount:scripts.length,
        scriptTransferBytes:Math.min(1000000000,scripts.reduce((sum,entry)=>sum+Math.max(0,Number.isFinite(entry.transferSize)?entry.transferSize:0),0))});
    }catch{/* Diagnostics must never change the session flow. */}
  }};
}
