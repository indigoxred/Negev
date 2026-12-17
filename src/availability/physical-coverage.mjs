// One bounded checkpoint per turn, committed with the cursor. An upgrade
// mid-pass only measures the tail. A retry never counts as a new sweep visit.
export function coverageRecorder(db){
  db.exec(`CREATE TABLE IF NOT EXISTS physical_coverage(
    id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL)`);
  const read=db.prepare('SELECT record FROM physical_coverage WHERE id=1');
  const write=db.prepare('INSERT OR REPLACE INTO physical_coverage VALUES(1,?)');
  const pending=db.prepare('SELECT count(*) n FROM (SELECT 1 FROM physical_pending LIMIT 33)');
  return ({at,start,offset,end})=>{
    const saved=JSON.parse(read.get()?.record??'null');
    const resume=saved?.sweep.end===end && saved.position===start &&
      saved.offset===offset && saved.sweep.completed===null;
    const previous=resume?saved.previous:saved?.sweep.completed?saved.sweep:saved?.previous??null;
    const sweep=resume?saved.sweep:{
      started:at,completed:null,partial:!!(start||offset),end,turns:0,
      traversed:0,verified:0,unmapped:0,ambiguous:0,inaccessible:0,permissionDenied:0,
      missing:0,changed:0,deferred:0,duplicate:0,stale:0,unconfirmedLoss:0,
      probes:0,withdrawals:0,retries:0,retryOutcomes:{},samples:[],
    };
    sweep.turns++;
    const record=(file,reason,retry=false)=>{
      if(retry){
        sweep.retries++;
        sweep.retryOutcomes[reason]=(sweep.retryOutcomes[reason]??0)+1;
        return;
      }
      sweep.traversed++;
      if(reason==='permissionDenied'){sweep.permissionDenied++;reason='inaccessible';}
      sweep[reason]++;
      if(reason!=='verified'&&sweep.samples.length<16)sweep.samples.push([file,reason]);
    };
    function commit(position,offset,probes,withdrawals,resumeRow){
      sweep.probes+=probes;
      sweep.withdrawals+=withdrawals;
      if(position>=end&&!offset)sweep.completed=at;
      const n=pending.get().n;
      const result={position,offset,observed:at,pending:Math.min(n,32),morePending:n>32,sweep,previous};
      db.exec('SAVEPOINT physical_checkpoint');
      try{
        db.prepare('INSERT OR REPLACE INTO physical_cursor VALUES(1,?),(3,?),(4,?),(5,?)')
          .run(position,offset,end,resumeRow??0);
        write.run(JSON.stringify(result));
        db.exec('RELEASE physical_checkpoint');
      }catch(error){
        db.exec('ROLLBACK TO physical_checkpoint; RELEASE physical_checkpoint');
        throw error;
      }
      return {...result,probes,withdrawals};
    }
    return {sweep,record,commit};
  };
}
