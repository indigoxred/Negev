import {titleRoute,requestRoute} from './consumer-route.mjs';
const categories={
 action:'Needs attention',provisional:'Shoko update pending',gap:'No verified match',withdrawn:'Reviewed source missing',
 identity:'Identity needs review',registered:'Shoko link without playback proof',
 unverified:'Previous Plex evidence',registration:'Waiting for identification',
 processing:'Awaiting library processing',checking:'Verification pending',search:'Waiting for a release',
 stale:'Older evidence',edition:'Other edition available',future:'Upcoming',undated:'Date unknown',
 recap:'Recaps',unaired:'Unaired',special:'Specials',supplement:'Credits and previews',alternate:'Alternate entries',reviewed:'Reviewed mappings',combined:'Multipart evidence',verified:'Verified regular entries',all:'All indexed entries'
};
const when=n=>n?new Date(n).toLocaleString():'Not recorded';
export function createMissingMedia({api,byId,element,currentAdminSession,state,prepareCheck}){
  let built=false,version=0;
  const panel=byId('admin-missing'),root=byId('missing-content');
  function mount(){
    if(!panel||!root)return;
    if(state.user?.role!=='admin'||!state.user.adultAllowed){reset();return;}
    panel.hidden=false;
    panel.ontoggle=()=>{if(panel.open&&!built)build();};
  }
  function reset(){
    version++;built=false;
    if(panel&&root){panel.ontoggle=null;panel.open=false;panel.hidden=true;root.replaceChildren();}
  }
  function build(){
    built=true;
    let page=1,expand=0,offset=0;
    const form=element('form',undefined,'missing-filters'),controls={},status=element('p','','muted'),list=element('div');
    status.setAttribute('role','status');
    const field=(name,label,choices)=>{
      const wrapper=element('label',label),input=element(choices?'select':'input');
      if(choices)for(const [value,text] of Object.entries(choices)){
        const option=element('option',text);option.value=value;input.append(option);
      }
      else{input.type=name==='q'?'search':'number';input.maxLength=128;if(input.type==='number')input.min='1';}
      controls[name]=input;wrapper.append(input);form.append(wrapper);
    };
    field('q','Title or AniDB ID');field('episode','Episode number');
    field('category','Evidence',categories);
    field('scope','Collection',{library:'In Library',outside:'Outside Library',all:'Entire index'});
    field('kind','Type',{'':'All types',series:'Series',movie:'Films'});
    field('status','Requests',{'':'All states',requested:'Requested',unrequested:'No active request',watching:'Monitoring',paused:'Paused'});
    field('sort','Sort',{gaps:'Closest to complete',least:'Least complete',count:'Most matches',small:'Fewest matches',recent:'Last verified',title:'Title'});
    const button=(label,fn)=>{const b=element('button',label,'quiet');b.type='button';b.onclick=fn;return b;};
    const link=(label,href)=>{const a=element('a',label,'text-link');a.href=href;return a;};
    const go=element('button','Apply filters');go.type='submit';
    form.append(go,button('Refresh',()=>load()));
    form.onsubmit=e=>{e.preventDefault();page=1;expand=offset=0;load();};
    root.replaceChildren(element('p','Indexed evidence, refreshed at most every 30 seconds. A missing match does not prove that a file is gone. Opening this report starts no downloads or scans.','muted'),form,status,list);
    async function load(focus){
      const seq=++version,current=currentAdminSession();
      const params=new URLSearchParams({page,expand,offset});
      for(const [name,input] of Object.entries(controls))params.set(name,input.value);
      status.textContent='Reading the library index…';
      try{
        const result=await api('/api/admin/missing-media?'+params);
        if(seq!==version||!current())return;
        page=result.page;
        status.textContent=result.total+(result.total===1?' title':' titles')+' · '+result.episodes+
          (result.episodes===1?' matching entry':' matching entries')+' · Updated '+when(result.at);
        list.replaceChildren();
        const summary=element('details');
        summary.append(element('summary','Evidence counts across matching titles'));
        for(const [key,count] of Object.entries(result.counts??{})){
          summary.append(button(categories[key]+' · '+count,()=>{controls.category.value=key;page=1;offset=expand=0;load();}));
        }
        list.append(summary);
        if(result.warning)list.append(element('p','Reviewed episode data needs attention. Restore the expected reviewed revision before relying on affected links.','error'));
        if(!result.total)list.append(element('p','No entries match these filters.'));
        for(const item of result.items){
          const row=element('section',undefined,'missing-item');
          const toggle=button(item.details?'Hide details':'Details',()=>{expand=item.details?0:item.id;offset=0;load(item.id);});
          toggle.setAttribute('aria-expanded',String(!!item.details));
          const head=element('div',undefined,'section-head');
          head.append(link(item.title,titleRoute(item.id)),toggle);
          row.append(head,element('p',item.verified+'/'+item.total+' regular entries verified in roster · '+item.count+' matching · '+item.range+
            (item.paused?' · Paused':item.watching?' · Monitoring':''),'muted'));
          for(const e of item.details??[]){
            const detail=element('div',undefined,'missing-entry');
            detail.append(element('strong',(e.number?(item.kind==='movie'?'Film ':e.category==='special'?'Special ':'Episode ')+e.number:'Catalogue entry')+' · AniDB '+e.id+(e.name?' · '+e.name:'')),
              element('p',categories[e.category]+(e.combined?' · Multiple physical parts':'')+(e.present?' · Verified in Negev':'')),
              element('small',e.files+' Shoko file links · '+e.priorParts+' indexed Plex parts · Last proof '+when(e.last)+' · Index observation '+when(e.observed)));
            if(e.shokoAt)detail.append(element('small','Shoko observation '+when(e.shokoAt)));
            if(e.alternates)detail.append(element('small',e.alternates+' alternate entries verified for this title. Compare editions before requesting.'));
            if(e.files>1)detail.append(element('small','Multiple files linked. Check for split parts or competing versions.'));
            if(e.requestCheck)detail.append(element('small','Last request check '+when(e.requestCheck)));
            if(e.state==='unknown')detail.append(element('small','Last episode check was inconclusive. No exact failure reason retained.'));
            if(e.reviewed)detail.append(element('small','Reviewed mapping · '+({
              review_document_unavailable:'Expected revision missing or invalid',roster_changed:'Episode ID or number changed',
              physical_change:'Physical file changed',location_change:'Path missing, moved or ambiguous',absent:'Source withdrawn',
              available:'Current source verified',unknown:'Insufficient current evidence'
            }[e.reviewed]??'Check evidence')));
            if(e.state)detail.append(element('small','Last recorded check · '+e.state+(e.due?' · Scheduled '+when(e.due):'')));
            if(e.category==='identity')detail.append(element('p','Compare the approved story with the current file, catalogue and Plex destination. Restore matching evidence or submit a validated revision.'));
            if(e.retry)detail.append(element('small','Next scheduled request check '+when(e.retry)));
            if(prepareCheck&&state.titleChecks&&e.action&&!e.reviewed)detail.append(button('Review episode check',()=>prepareCheck(item.id,e.id,item.kind)));
            if(e.request)detail.append(link('Open request',requestRoute(e.request)));
            row.append(detail);
          }
          if(item.details){
            if(offset>0)row.append(button('Earlier entries',()=>{offset-=25;load(item.id);}));
            if(offset+25<item.count)row.append(button('More entries',()=>{offset+=25;load(item.id);}));
          }
          list.append(row);
          if(focus===item.id)toggle.focus({preventScroll:true});
        }
        const navigate=step=>{page+=step;expand=offset=0;load();go.focus();};
        if(page>1)list.append(button('Previous page',()=>navigate(-1)));
        list.append(element('span',' Page '+page+' of '+result.pages+' '));
        if(page<result.pages)list.append(button('Next page',()=>navigate(1)));
        const q=result.queue;
        list.append(element('p','Due checks · '+q.priority+' priority · '+q.expiry+' proofs expiring within a day · '+q.unknown+' without current file evidence · '+q.routine+' routine renewals with valid evidence','muted'));
      }catch{
        if(seq===version&&current()){list.replaceChildren();status.textContent='Library evidence unavailable. Try Refresh shortly.';}
      }
    }
    load();
  }
  return {mount,reset};
}
