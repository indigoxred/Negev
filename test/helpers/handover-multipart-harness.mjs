import assert from 'node:assert/strict';
import {multipartServiceFixture} from './handover-multipart-fixture.mjs';
import {createUserService} from './scoped-user-service.mjs';
import {openAccountLedger} from '../../src/auth/account-ledger.mjs';
import {randomBytes} from 'node:crypto';
import {rm} from 'node:fs/promises';
async function setup({inventory=true,guidProbe=true}={}) {
 const x=await multipartServiceFixture();const a=openAccountLedger(x.config.dbPath);await a.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});a.close();let clock=500;
 const sessionKey=randomBytes(32);const make=(fetchImpl=(...args)=>x.config.fetchImpl(...args))=>createUserService({dbPath:x.config.dbPath,shokoBaseUrl:x.config.shokoBaseUrl,shokoApiKey:'synthetic',sessionKey,publicOrigin:'http://localhost:3000',secureCookies:false,shokoInventoryHints:inventory,titleCheck:true,fileBackfill:inventory,fileProofLifetimeMs:1800000,now:()=>clock,plex:{guidProbe,plexBaseUrl:x.config.plexBaseUrl,plexToken:'synthetic',publicSections:x.config.publicSections,shokoMount:x.config.shokoMount,plexMounts:[x.config.plexMount]},fetchImpl});
 let s=await make();const login=await s.app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Owner',password:'long-owner-passphrase'}});assert.equal(login.statusCode,200,login.body);const headers={cookie:login.headers['set-cookie'].split(';')[0]};await s.app.inject({url:'/api/catalogue/search?q=Example',headers});
 return {x,headers,get s(){return s;},openPeer:make,clock:v=>clock=v,reopen:async()=>{await s.close();s=await make();await s.app.inject({url:'/api/catalogue/search?q=Example',headers});},finish:async()=>{await s.close();await rm(x.root,{recursive:true,force:true});},api:async()=>{await s.app.inject({url:'/api/catalogue/search?q=Example',headers});const r=await s.app.inject({url:'/api/catalogue/42/episodes/1001/availability?kind=series',headers});assert.equal(r.statusCode,200,r.body);return r.json();},counts:async()=>{const d=(await s.app.inject({url:'/api/catalogue/42',headers})).json();const l=(await s.app.inject({url:'/api/library',headers})).json();return{detail:d.regularSeason?.verified,library:l.items?.find(i=>i.anidbId===42)?.verifiedEpisodeCount??0};}};
}

export {setup};
