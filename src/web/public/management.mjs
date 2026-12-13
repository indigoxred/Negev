import {requestRoute} from './consumer-route.mjs';
// Session-scoped views. Never keep a device list or an admin response across accounts.
export function mountManagement({api,sessionResponses,byId,clearWorkspace,message}){
  const dialog=byId('manage-account'),status=byId('service-status');
  if(!dialog?.showModal||!status?.querySelector)return;
  const time=t=>t?new Date(t).toLocaleString():'unknown';
  const line=(parent,text)=>{
    const p=document.createElement('p');p.textContent=text;parent.append(p);
    return p;
  };
  let deviceSeq=0,overviewSeq=0;
  const post=(endpoint,body)=>api('/api/account/'+endpoint,{method:'POST',body:JSON.stringify(body)});
  async function devices(key){
    const seq=++deviceSeq,s=sessionResponses.current();
    const valid=()=>seq===deviceSeq&&sessionResponses.isCurrent(s)&&dialog.open;
    const list=byId('active-devices'),feedback=byId('device-feedback');
    feedback.textContent='Checking sessions…';
    list.replaceChildren();
    try{
      if(key)await post('disconnect',{key});
      if(!valid())return;
      const result=await api('/api/account/devices');
      if(!valid())return;
      feedback.textContent=key?'Signed out.':'';
      for(const item of result.devices){
        const row=line(list,(item.current?'This device':'Other session')+' · Signed in '+time(item.created)+' · Last active '+time(item.lastSeen));
        if(!item.current){
          const revoke=document.createElement('button');revoke.type='button';revoke.textContent='Sign out';
          revoke.onclick=()=>void devices(item.key);row.append(' ',revoke);
        }
      }
      byId('disconnect-others').hidden=result.devices.length<2;
    }catch(e){if(valid())feedback.textContent=e.message}
  }
  byId('manage-devices').onclick=()=>{dialog.showModal();void devices()};
  byId('disconnect-others').onclick=()=>void devices('others');
  byId('close-management').onclick=()=>dialog.close();
  dialog.onclose=()=>{deviceSeq++;byId('change-password').reset();byId('active-devices').replaceChildren();byId('device-feedback').textContent=''};
  byId('change-password').onsubmit=async e=>{
    e.preventDefault();
    const s=sessionResponses.current(),form=e.currentTarget,button=form.querySelector('button');
    button.disabled=true;
    try{
      await post('password',Object.fromEntries(new FormData(form)));
      if(!sessionResponses.isCurrent(s))return;
      dialog.close();clearWorkspace();message('Password changed. Sign in again on each device.');
    }catch(e){if(sessionResponses.isCurrent(s))byId('device-feedback').textContent=e.message}
    finally{form.reset();button.disabled=false}
  };
  let eventSession,category='',pages=[null];
  async function overview(){
    const s=sessionResponses.current(),seq=++overviewSeq;
    const valid=()=>seq===overviewSeq&&sessionResponses.isCurrent(s)&&status.open;
    const panel=byId('status-details'),events=byId('event-log');
    panel.replaceChildren();events.replaceChildren();
    panel.textContent='Loading…';
    try{
      const filter=byId('event-category').value;
      if(eventSession!==s||category!==filter){pages=[null];category=filter;eventSession=s}
      const params=new URLSearchParams();
      if(filter)params.set('category',filter);
      if(pages.at(-1))params.set('before',pages.at(-1));
      const [d,log]=await Promise.all([api('/api/admin/status'),api('/api/admin/events'+(params.size?'?'+params:''))]);
      if(!valid())return;
      panel.replaceChildren();
      line(panel,'Negev '+d.version+' · '+(d.revision??'Unknown build')+' · Database '+d.database);
      const button=(parent,label,fn)=>{
        const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;parent.append(b);
      };
      const history=filter=>{byId('event-category').value=filter;pages=[null];void overview().then(()=>events.scrollIntoView({block:'start'}))};
      const mnt=d.maintenance??{};
      const daily=mnt.daily_success;
      line(panel,'Last scheduled backup · '+(daily?time(daily.at):'No scheduled success recorded'));
      if(!daily||Date.now()-daily.at>36*3600000)
        line(panel,daily?'Scheduled backup overdue · Check the host schedule and logs.':'Awaiting the first scheduled backup. Check the host schedule.');
      const fault=[mnt.daily_failed,mnt.daily_restore_failed,mnt.daily_retention_failed].filter(Boolean).sort((a,b)=>b.at-a.at)[0];
      if(fault&&fault.at>=(daily?.at??0))
        line(panel,'Scheduled job failed · '+fault.action.replaceAll('_',' ')+' · '+time(fault.at)+' · Check the host log.');
      if(mnt.daily_attempt)line(panel,'Scheduled attempt · '+time(mnt.daily_attempt.at));
      if(mnt.daily_integrity)line(panel,'Scheduled integrity verified · '+time(mnt.daily_integrity.at));
      line(panel,'Manual and pre-upgrade backups');
      for(const [key,label] of [['backup_attempt','Last backup attempt'],['backup_success','Last successful backup'],['backup_integrity','Integrity check'],['restore_test','Latest restore test (all runs)']]){
        const r=mnt[key]??(key==='restore_test'?d.backup:null);
        const due=key==='restore_test'&&r&&Date.now()-r.at>36*3600000;
        line(panel,label+' · '+(r?r.outcome+' '+time(r.at)+(due?' · Overdue':''):'No recorded result'));
      }
      const failure=[mnt.backup_failed,mnt.restore_failed].filter(Boolean).sort((a,b)=>b.at-a.at)[0];
      if(failure&&failure.at>(mnt.backup_success?.at??0))line(panel,'Maintenance failed. Check the host job log, available space and snapshot permissions.');
      if(failure)line(panel,'Last failed maintenance · '+failure.action.replaceAll('_',' ')+' · '+time(failure.at));
      button(panel,'Review backup and restore events',()=>history('backup'));
      line(panel,'Last worker progress · '+(d.progress?d.progress.outcome+' '+time(d.progress.at):'No recent receipt')+' · '+d.holds+' parked checks');
      for(const p of d.providers)line(panel,p.name+' · '+p.state+(p.reason&&p.state!=='stale'?' · '+p.reason.replaceAll('_',' '):'')+(p.at?' · '+time(p.at):''));
      const m=d.worker;
      line(panel,'Shoko recovery since startup · '+m.turns+' turns · '+m.linked+' linked · '+m.bytesHashed.toLocaleString()+' bytes hashed · '+m.probes+' probes · '+m.providerUnits+' provider units · '+m.elapsedMs+' ms');
      const disk=d.storage;
      const gib=n=>Number.isFinite(n)?(n/2**30).toFixed(2)+' GiB':'unknown';
      if(!disk?.paths)line(panel,disk?'Storage unavailable. Check the mounts.':'Storage monitoring inactive');
      else {
        line(panel,'Storage checked '+time(disk.at)+' · Committed '+gib(disk.committed)+(disk.reason?' · Waiting for storage':''));
        disk.paths.forEach((p,i)=>line(panel,['Staging','Holding','Import'][i]+' · Device '+p.device+' · '+gib(p.free)+' free · '+gib(p.headroom)+' reserved'));
      }
      const seen=new Set();
      for(const issue of [...(disk?.blocked??[]).map(r=>({...r,kind:'Storage'})),...(d.issues??[])]){
        if(!issue.requestId||seen.has(issue.kind+issue.requestId))continue;
        seen.add(issue.kind+issue.requestId);
        const row=line(panel,issue.kind+' · '+(issue.required?'Needs '+gib(issue.required)+' · ':''));
        const link=document.createElement('a');link.href=requestRoute(issue.requestId);
        link.textContent='View request #'+issue.requestId;row.append(link);
        if(issue.due)row.append(document.createTextNode(' · Due '+time(issue.due)));
      }
      if(disk?.reason)button(panel,'Storage events',()=>history('storage'));
      if(d.holds||d.issues?.some(r=>r.kind==='Overdue work'))button(panel,'Worker events',()=>history('acquisition'));
      if(pages.length>1)button(events,'Newer events',()=>{pages.pop();void overview().then(()=>events.scrollIntoView({block:'start'}))});
      for(const event of log.events)line(events,time(event.at)+' · '+event.action+' · '+event.outcome+(event.actor?' · Account #'+event.actor:'')+(event.object?' · Object #'+event.object:''));
      if(!log.events.length)line(events,pages.length>1?'This page has expired. Return to newer events.':'No matching events');
      if(log.next)button(events,'Older events',()=>{pages.push(log.next);void overview().then(()=>events.scrollIntoView({block:'start'}))});
    }catch(e){if(valid())panel.textContent=e.message}
  }
  status.ontoggle=()=>{if(status.open)void overview()};
  byId('event-category').onchange=overview;
  byId('refresh-status').onclick=overview;
}
