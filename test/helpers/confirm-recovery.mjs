import {createApiClient} from '../../src/web/public/api-client.mjs';
import assert from 'node:assert/strict';
import { createAdminController } from '../../src/web/public/admin-controller.mjs';

import { createResponseEpoch } from '../../src/web/public/response-epoch.mjs';



function node(tag, text = '', className='') {
  return { tag, className, textContent: text, dataset: {}, children: [], hidden: false,
    listeners: {}, classList: { add() {} }, setAttribute() {}, focus() {}, select() {}, reset() {},
    addEventListener(event, listener) { this.listeners[event] = listener; },
    querySelector(selector){return this.querySelectorAll(selector)[0]??null},
    querySelectorAll(selector) { return this.children.flatMap(child =>
      [...((selector === child.tag || selector.startsWith('.')&&child.className.split(' ').includes(selector.slice(1))) ? [child] : []), ...child.querySelectorAll(selector)]); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; } };
}

const button = (item, label) => item.tag === 'button' && item.textContent === label ? item :
  item.children.map(child => button(child, label)).find(Boolean);

import {buildUserApp} from '../../src/web/user-app.mjs';
import {randomBytes} from 'node:crypto';
const origin='http://localhost:3000';

import {createPrivateReview} from '../../src/acquisition/private-review.mjs';
export async function confirmAdminRecovery({x,attemptId,preview,nowMs,file,hash}) {
 const review=createPrivateReview({ledger:x.ledger,authorize:()=>true,now:()=>nowMs,
   discover:()=>({state:'candidates',requestId:x.requestId,anidbId:preview.anidbId,
     items:[{title:'[SubsPlease] Fixture - 01 (1080p)',seeders:3,indexerId:5,guid:'no-disclosure'}]}),
   inspect:()=>({state:'preflight',requestId:x.requestId,anidbId:preview.anidbId,
     episodeIds:file.episodeIds,files:[file],torrentHash:hash}),
   registered:()=> 'D'.repeat(32),verifyScope:()=>true});
    let user = { id: 1, username: 'Owner', role: 'admin',
    sessionVersion: 1, adultAllowed: true };
  const accounts = { authenticate: async () => user,
    getSessionUser: () => user, registerInvite: async () => null,
    createInvite: () => null, revokeSessions: () => false };
  const calls = [];
  const app = await buildUserApp({ accounts, sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false,
    submitRequest: async () => null, readRequest: () => null,
    reviewOperationalItem: async (input) => {

   assert.ok(input.authorizeAction());
   calls.push(input);return review(input);
 },listOperationalReview:()=>({state:'review',nextAfterAttemptId:null,items:[{stage:'import_hold',requestId:x.requestId,attemptId,anidbId:42,reason:'manifest_changed',observedMs:nowMs,diagnostics:preview}]})});
  try {
    const login = await app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const session = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    const headers = { cookie, origin, 'x-negev-csrf': session.json().csrfToken };

 const map={},byId=id=>map[id]??=node('div');let yes=false;const msgs=[];
 const controller=createAdminController({byId,element:node,state:{user},titleLabel:()=>node('span','Example'),window:{confirm:prompt=>{if(!preview.manual)assert.ok(prompt.includes(hash));return yes}},message:m=>msgs.push(m),reviewResponses:createResponseEpoch(),sessionResponses:createResponseEpoch(),api:createApiClient({state:{user,csrf:session.json().csrfToken},sessionResponses:createResponseEpoch(),
   fetch:async(url,init)=>{
     const resp=await app.inject({method:init.method??'GET',headers:{...init.headers,cookie,origin},url,payload:init.body});
     return new Response(resp.body,{status:resp.statusCode,headers:{'content-type':'application/json'}});
   }}).api});
 await controller.loadOperationalReview();
 const ctl=button(byId('review-list'),'Review replacement');assert.ok(ctl,JSON.stringify(map));
 await ctl.listeners.click();assert.equal(calls.length,preview.manual?0:1);
 yes=true;await ctl.listeners.click();assert.equal(calls.length,preview.manual?1:3,JSON.stringify(msgs));assert.match(msgs[0],/Manual Pick reopened|Replacement search scheduled/);
 }finally{await app.close()}
}
