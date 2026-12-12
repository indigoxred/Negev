import {titleRoute} from './consumer-route.mjs';

// Keep focus on a stable landmark during title hydration, then return to the
// result that opened it. No listeners are installed by construction.
export function createRouteFocus({document=globalThis.document,location=globalThis.location,byId}={}) {
  let lastHash=null,lastPage=null,origin=null,pending=false,trackedLink=null;
  const resultFor=(node,id)=>node?.getAttribute?.('href')===titleRoute(id)||
    node?.matches?.('button.result,button.poster-card')&&Number(node.closest('[data-anidb-id]')?.dataset.anidbId)===id;
  const visible=node=>node?.isConnected&&!node.closest('[hidden]')&&
    (!node.getClientRects||node.getClientRects().length>0);
  return {
    rememberTrackedLink(link) {
      if (lastPage === 'airing' && link?.closest?.('#tracked-titles[open]')) trackedLink = link;
    },
    navigate({hash,page,anidbId}){
      if(hash===lastHash)return;
      if(page==='title'){
        if(['discover','library','airing','requests'].includes(lastPage)){
          const link=resultFor(trackedLink,anidbId)?trackedLink:
            document.activeElement?.closest?.('a[href],button.result,button.poster-card');
          origin=resultFor(link,anidbId)?{hash:lastHash,id:anidbId,link,
            containerId:link.closest('[id]')?.id??null,
            trackedPanel:lastPage==='airing'?link.closest('#tracked-titles[open]'):null}:null;
        }
        pending=false;byId('main-content')?.focus({preventScroll:true});
      }else{
        pending=lastPage==='title'&&origin?.hash===hash;
        if(origin?.hash!==hash)origin=null;
      }
      trackedLink=null;
      lastHash=hash;lastPage=page;
    },
    restore(){
      if(!pending||!origin||location.hash!==origin.hash)return;
      const container=origin.containerId?byId(origin.containerId):document;
      if(!container)return;
      const active=document.activeElement;
      // The hidden title Back link can still hold focus during this render.
      const leavingBack=active?.id==='back-to-discover'&&active.closest('[hidden]');
      const results=()=>[...container.querySelectorAll('a[href],button.result,button.poster-card')];
      const panel=origin.trackedPanel;
      if (panel?.isConnected && !panel.open && !panel.closest('[hidden]') &&
          (!active || leavingBack || active===document.body || active===byId('main-content') || active===origin.link) &&
          results().some(node=>node.isConnected&&!node.closest('[hidden]')&&resultFor(node,origin.id))) {
        panel.open=true;
      }
      const candidate=visible(origin.link)?origin.link:
        results().find(node=>visible(node)&&resultFor(node,origin.id));
      if(active&&!leavingBack&&active!==document.body&&active!==byId('main-content')&&active!==origin.link&&active!==candidate)return;
      if(!candidate){byId('main-content')?.focus({preventScroll:true});return;}
      candidate.focus({preventScroll:true});origin.link=candidate;
      // Keep the target through a pending result refresh. User intent cancels
      // this, so a late render cannot steal focus from a new control.
    },
    cancel(){pending=false;},
    reset(){lastHash=lastPage=origin=trackedLink=null;pending=false;},
  };
}
