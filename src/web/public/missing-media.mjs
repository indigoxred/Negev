import {titleRoute,requestRoute} from './consumer-route.mjs';
const categories={
 watch:'Watches without episodes',partial:'Incomplete episode coverage',conflict:'Overlapping coverage',roster:'Roster unavailable',
 action:'Needs attention',provisional:'Shoko update pending',gap:'No verified match',withdrawn:'Reviewed source missing',
 identity:'Identity needs review',registered:'Linked without proof',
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
    controls.category.value='action';
    field('scope','Collection',{attention:'Library + requests + exceptions',library:'In Library',outside:'Outside Library',all:'Entire index'});
    field('kind','Type',{'':'All types',series:'Series',movie:'Films'});
    field('status','Requests',{'':'All states',requested:'Requested',unrequested:'No active request',watching:'Monitoring',paused:'Paused'});
    field('sort','Sort',{gaps:'Closest to complete',least:'Least complete',count:'Most matches',small:'Fewest matches',recent:'Last verified',title:'Title'});
    const button=(label,fn)=>{const b=element('button',label,'quiet');b.type='button';b.onclick=fn;return b;};
    const link=(label,href)=>{const a=element('a',label,'text-link');a.href=href;return a;};
    const go=element('button','Apply filters');go.type='submit';
    const actions=element('div',undefined,'missing-actions');
    actions.append(go,button('Clear',()=>{
      form.reset();controls.category.value='action';page=1;expand=offset=0;load();
    }),button('Refresh',()=>load()));
    form.append(actions);
    form.onsubmit=e=>{e.preventDefault();page=1;expand=offset=0;load();};
    root.replaceChildren(element('p','Indexed evidence, refreshed at most every 30 seconds. A missing match does not prove that a file is gone. Opening this report starts no downloads or scans.','muted'),form,status,list);
    async function load(focus,entries=false){
      const previousFocus=document.activeElement;
      const mayMove=()=>panel.open&&previousFocus===document.activeElement&&!panel.closest('[hidden]');
      let destination;
      const seq=++version,current=currentAdminSession();
      const params=new URLSearchParams({page,expand,offset});
      for(const [name,input] of Object.entries(controls))params.set(name,input.value);
      status.textContent='Reading the library index…';
      try{
        const result=await api('/api/admin/missing-media?'+params);
        if(seq!==version||!current())return;
        const move=mayMove();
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
        if(result.warning||result.counts?.identity)list.append(button('Review identity exceptions',()=>{
          form.reset();controls.scope.value='all';controls.category.value='identity';page=1;offset=expand=0;load();
        }));
        if(result.unknownNumbers)list.append(element('p',result.unknownNumbers+' entries lack a confirmed episode number. Clear the episode filter to review them.'));
        if(!result.total)list.append(element('p','No entries match these filters.'));
        for(const item of result.items){
          const row=element('section',undefined,'missing-item');
          const toggle=button(item.details?'Hide details':'Details',()=>{expand=item.details?0:item.id;offset=0;load(item.id);});
          toggle.setAttribute('aria-expanded',String(!!item.details));
          const head=element('div',undefined,'section-head');
          head.append(link(item.title,titleRoute(item.id)),toggle);
          row.append(head,element('p',(item.total?item.verified+'/'+item.total+' regular entries verified in roster':'Full roster unavailable')+
            (item.incomplete?' · Some entries have only saved coordinates':'')+(item.library?'':' · Outside Library')+' · '+item.count+' matching'+(item.range?' · '+item.range:'')+
            (item.paused?' · Paused':'')+(item.watching?' · Monitoring':''),'muted'));
          if(item.details){
            offset=item.offset??0;
            const range=element('h4','Entries '+(offset+1)+'–'+(offset+item.details.length)+' of '+item.count,'missing-range');
            range.tabIndex=-1;
            row.append(range);
            if(focus===item.id&&entries)destination=range;
          }
          for(const e of item.details??[]){
            const detail=element('div',undefined,'missing-entry');
            detail.append(element('strong',(e.number?(item.kind==='movie'?'Film ':e.category==='special'?'Special ':'Episode ')+e.number:e.watchOnly?'Season watch':'Catalogue entry')+(e.id?' · AniDB '+e.id:'')+(e.name?' · '+e.name:'')),
              element('p',categories[e.category]+(e.combined?' · Multiple physical parts':'')+(e.present?' · Verified in Negev':'')),
              element('small',e.present?e.files+' supporting Shoko file'+(e.files===1?'':'s')+' · '+e.priorParts+' verified Plex part'+(e.priorParts===1?'':'s'):
                (e.reviewed?'Reviewed sources need verification':e.linked+' registered file link'+(e.linked===1?'':'s'))));
            if(e.coverage){
              const intervals=xs=>xs.map(([a,b])=>a+'–'+b+'%').join(', ');
              detail.append(element('small','Recorded coverage '+intervals(e.coverage.ranges)+
                (e.coverage.partial?' · Uncovered intervals '+intervals(e.coverage.gaps):'')+
                (e.coverage.overlap?' · Overlapping components':'')+' · Complete story unverified'));
            }
            if(e.watchOnly)detail.append(element('small',item.paused&&!item.watching?'Monitoring paused':'Monitoring for new episodes'));
            else if(e.unlisted)detail.append(element('small','Catalogue information unavailable for this entry.'));
            const more=element('details');
            more.append(element('summary','Evidence and checks'));
            for(const s of e.sources??[])more.append(element('small','AniDB '+s.anime+' / '+s.registered+' · Shoko '+s.file+' · Plex '+s.rating+' / part '+s.part));
            if(e.reviewed)more.append(element('small','Original coordinate links: '+e.linked+' · Counted separately from reviewed support.'));
            more.append(element('small','Last proof '+when(e.last)+' · Index observation '+when(e.observed)));
            if(e.shokoAt)more.append(element('small','Original Shoko observation '+when(e.shokoAt)));
            if(e.alternates)more.append(element('small',e.alternates+' verified alternate entries for this title.'));
            if(e.reviewed)detail.append(element('small','Reviewed mapping · '+({
              review_document_unavailable:'Expected revision missing or invalid',roster_changed:'Episode ID or number changed',
              physical_change:'Physical file changed',location_change:'Path missing, moved or ambiguous',absent:'Source withdrawn',
              available:'Current source verified',unknown:'Insufficient current evidence'
            }[e.reviewed]??'Check evidence')));
            if(e.state&&!e.present)more.append(element('small','Recorded check · '+(e.state==='unknown'?'Inconclusive':e.state)+(e.due?' · Scheduled '+when(e.due):'')));
            if(e.category==='identity')more.append(element('p','Compare the approved story, file, catalogue and Plex destination before revising the mapping.'));
            for(const r of e.requests??[]){
              more.append(link('Request #'+r.request,requestRoute(r.request)),element('small',
                r.nativeWait?'Download recorded · Awaiting library confirmation':
                r.scanning?'Request check pending · Next schedule available after the check finishes':(r.reason?.replaceAll('_',' ')??'No recorded outcome')+' · Last check '+when(r.checked)+' · Next '+when(r.retry)));
              if(r.unverifiedTitles)more.append(element('small','Recent listings could not be matched to this exact title or instalment. Numbering alone cannot confirm a release. Automatic checks continue.'));
              if(r.attempt)more.append(element('small','Attempt #'+r.attempt+(r.identification?' · Identification check '+when(r.identification):'')));
            }
            detail.append(more);
            if(prepareCheck&&state.titleChecks&&e.action&&!e.reviewed&&!e.unlisted)detail.append(button('Review episode check',()=>prepareCheck(item.id,e.id,item.kind)));
            row.append(detail);
          }
          if(item.details){
            if(offset>0)row.append(button('Earlier entries',()=>{offset=item.offset-25;load(item.id,true);}));
            if(offset+25<item.count)row.append(button('More entries',()=>{offset=item.offset+25;load(item.id,true);}));
          }
          list.append(row);
          if(focus===item.id&&!entries)destination=toggle;
        }
        const navigate=step=>{page=result.page+step;expand=offset=0;load(true);};
        if(page>1)list.append(button('Previous titles',()=>navigate(-1)));
        list.append(element('span',' Title page '+page+' of '+result.pages+' '));
        if(page<result.pages)list.append(button('Next titles',()=>navigate(1)));
        if(move&&focus){
          const target=destination??status;
          if(target===status)status.tabIndex=-1;
          target.focus({preventScroll:true});
          if(entries||target===status)target.scrollIntoView({block:'start',behavior:'instant'});
        }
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
