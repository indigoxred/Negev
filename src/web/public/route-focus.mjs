import {titleRoute} from './consumer-route.mjs';

// Keep focus on a stable landmark during title hydration, then return to the
// result that opened it. No listeners are installed by construction.
export function createRouteFocus({document=globalThis.document,location=globalThis.location,byId}={}) {
  let lastHash=null,lastPage=null,origin=null,pending=false;
  const resultFor=(node,id)=>node?.getAttribute?.('href')===titleRoute(id)||
    node?.matches?.('button.result,button.poster-card')&&Number(node.closest('[data-anidb-id]')?.dataset.anidbId)===id;
  const visible=node=>node?.isConnected&&!node.closest('[hidden]')&&
    (!node.getClientRects||node.getClientRects().length>0);
  return {
    navigate({hash,page,anidbId}){
      if(hash===lastHash)return;
      if(page==='title'){
        if(['discover','library','airing'].includes(lastPage)){
          const link=document.activeElement?.closest?.('a[href],button.result,button.poster-card');
          origin=resultFor(link,anidbId)?{hash:lastHash,id:anidbId,link,
            containerId:link.closest('[id]')?.id??null}:null;
        }
        pending=false;byId('main-content')?.focus({preventScroll:true});
      }else{
        pending=lastPage==='title'&&origin?.hash===hash;
        if(origin?.hash!==hash)origin=null;
      }
      lastHash=hash;lastPage=page;
    },
    restore(){
      if(!pending||!origin||location.hash!==origin.hash)return;
      const container=origin.containerId?byId(origin.containerId):document;
      if(!container)return;
      const candidate=visible(origin.link)?origin.link:
        [...container.querySelectorAll('a[href],button.result,button.poster-card')]
          .find(node=>visible(node)&&resultFor(node,origin.id));
      const active=document.activeElement;
      // The hidden title Back link can still hold focus during this render.
      const leavingBack=active?.id==='back-to-discover'&&active.closest('[hidden]');
      if(active&&!leavingBack&&active!==document.body&&active!==byId('main-content')&&active!==origin.link&&active!==candidate)return;
      if(!candidate){byId('main-content')?.focus({preventScroll:true});return;}
      candidate.focus({preventScroll:true});origin.link=candidate;
      // Keep the target through a pending result refresh. User intent cancels
      // this, so a late render cannot steal focus from a new control.
    },
    cancel(){pending=false;},
    reset(){lastHash=lastPage=origin=null;pending=false;},
  };
}
