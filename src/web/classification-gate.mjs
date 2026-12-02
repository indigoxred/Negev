// A timed-out provider still owns its slot until it really settles. Releasing
// only the HTTP waiter must not turn a provider outage into unbounded fanout.
export function createClassificationGate({read,concurrency=4,maxPending=256,
  timeoutMs=4000,setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  if(typeof read!=='function'||!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>8||
    !Number.isSafeInteger(maxPending)||maxPending<1||maxPending>1000||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000||
    typeof setTimer!=='function'||typeof clearTimer!=='function')throw TypeError('Invalid classification budget');
  const queue=[],jobs=new Set();let active=0,closed=false;
  const pump=()=>{
    while(!closed&&active<concurrency&&queue.length){
      const job=queue.shift();if(job.done)continue;job.started=true;active++;
      void Promise.resolve().then(()=>job.done||!job.current()?null:read(job.id,{signal:job.controller.signal}))
        .then(value=>job.finish(typeof value==='boolean'?value:null),()=>job.finish(null))
        .finally(()=>{active--;jobs.delete(job);pump();});
    }
  };
  return {
    classify(id,current=()=>true){
      if(!Number.isSafeInteger(id)||id<1||closed||queue.length>=maxPending)return Promise.resolve(null);
      return new Promise(resolve=>{
        const job={id,current,controller:new AbortController(),done:false,started:false};
        job.finish=value=>{if(job.done)return;job.done=true;clearTimer(job.timer);resolve(value);};
        job.timer=setTimer(()=>{
          job.finish(null);job.controller.abort();
          if(!job.started){const index=queue.indexOf(job);if(index>=0)queue.splice(index,1);jobs.delete(job);}
        },timeoutMs);
        jobs.add(job);queue.push(job);pump();
      });
    },
    close(){closed=true;for(const job of jobs){job.finish(null);job.controller.abort();}queue.length=0;jobs.clear();},
  };
}
