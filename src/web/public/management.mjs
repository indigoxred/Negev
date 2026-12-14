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
  let deviceSeq=0,overviewSeq=0,passwordSeq=0;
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
        // An opaque session reference distinguishes identical timestamps without fingerprinting.
        const label=item.current?'This device':'Other session '+item.key.slice(0,8).toUpperCase();
        const row=line(list,label+' · Signed in '+time(item.created)+' · Last active '+time(item.lastSeen));
        if(!item.current){
          const revoke=document.createElement('button');revoke.type='button';revoke.textContent='Sign out';
          revoke.setAttribute('aria-label','Sign out '+label+' signed in '+time(item.created));
          revoke.onclick=()=>void devices(item.key);row.append(' ',revoke);
        }
      }
      byId('disconnect-others').hidden=result.devices.length<2;
    }catch(e){if(valid())feedback.textContent=e.message}
  }
  function resetPassword(){
    passwordSeq++;
    const form=byId('change-password');
    form.reset();
    form.querySelector('button').disabled=false;
  }
  byId('manage-devices').onclick=()=>{resetPassword();dialog.showModal();void devices()};
  byId('disconnect-others').onclick=()=>void devices('others');
  byId('close-management').onclick=()=>dialog.close();
  dialog.onclose=()=>{if(dialog.open)return;deviceSeq++;resetPassword();byId('active-devices').replaceChildren();byId('device-feedback').textContent=''};
  byId('change-password').onsubmit=async e=>{
    e.preventDefault();
    const s=sessionResponses.current(),form=e.currentTarget,button=form.querySelector('button');
    const operation=++passwordSeq;
    const owns=()=>operation===passwordSeq&&dialog.open&&sessionResponses.isCurrent(s);
    button.disabled=true;
    try{
      await post('password',Object.fromEntries(new FormData(form)));
      // The server revoked the session even if the form has since closed.
      if(!sessionResponses.isCurrent(s))return;
      if(owns()){resetPassword();dialog.close()}
      clearWorkspace();message('Password changed. Sign in again on each device.');
    }catch(e){if(owns())byId('device-feedback').textContent=e.message}
    finally{if(owns())resetPassword()}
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
      const heading = text => {
        const h = document.createElement('h3');
        h.textContent=text;
        panel.append(h);
      };
      heading('Service health');
      line(panel,'Negev '+d.version+' · '+(d.revision??'Unknown build')+' · Database '+d.database);
      const art = log.artworkSinceStart;
      if (art?.queues) {
        line(panel, `Poster traffic since startup: ${art.unavailable503} HTTP 503, ${art.throttled429} HTTP 429, ${art.probes} probes, ${art.repeatedGets} repeat reads (last 2,048 posters)`);
        for (const [name,q] of Object.entries(art.queues)) {
          line(panel, `${name} posters: ${q.active} active, ${q.waiting} waiting, ${q.highWater} peak waiting, ${q.rejected} refused, ${q.started} lookups`);
        }
      }
      if (art) line(panel, `Artwork since startup · ${art.reads} reads · ${art.transientFailures} temporary failures · ${art.missing} missing`);
      const button=(parent,label,fn)=>{
        const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;parent.append(b);
      };
      const history=filter=>{byId('event-category').value=filter;pages=[null];void overview().then(()=>events.scrollIntoView({block:'start'}))};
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
      heading('Actions and holds');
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
