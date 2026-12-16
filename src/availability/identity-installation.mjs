import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readIdentityReviews,reviewedIdentities} from './reviewed-identities.mjs';

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const coordinates = editions => editions.map(e=>[e.anidbId,e.episodes.map(t=>t.episodeId)]);
const locked = pairs => {
  const titles = new Map(pairs.map(([id,ids])=>[id,new Map(ids.map(n=>[n,null]))]));
  const pending={state:'unknown',reason:'review_document_unavailable'};
  return {titles,warning:true,
    resolve:({anidbId,episodeId})=>titles.get(anidbId)?.has(episodeId)?pending:null,
    project(id,ids,entries,results){
      for(const n of titles.get(id)?.keys()??[]){ids.delete(n);entries?.delete(n);results?.set(n,pending);}
      return ids;
    }};
};

// The document alone cannot replace its own trust anchor. Persist only its
// expected revision and protected coordinates, never paths or story labels.
export function loadIdentityInstallation(dbPath,options,{replace,expected,retire=false}={}) {
  const db=new DatabaseSync(dbPath,{timeout:5000});
  try {
    db.exec('CREATE TABLE IF NOT EXISTS identity_manifest(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL, coordinates TEXT NOT NULL) STRICT');
    const saved=db.prepare('SELECT revision,coordinates FROM identity_manifest WHERE singleton=1').get();
    const previous=JSON.parse(saved?.coordinates??'[]');
    const update=replace!==undefined;
    if(update && (replace!==saved?.revision || !/^[a-f0-9]{64}$/.test(replace)))throw Error('Stale identity revision');
    let editions,review;
    try {
      editions=readIdentityReviews(dbPath);
      if(editions.length)review=reviewedIdentities({...options,editions});
    } catch(error) {
      if(!saved||update)throw error;
      return locked(previous);
    }
    const revision=fingerprint(editions),pairs=coordinates(editions);
    if(!saved&&!review)return;
    if(saved&&!update&&saved.revision!==revision)return locked(previous);
    if(update){
      if(expected!==undefined && revision!==expected)throw Error('Document changed during approval');
      if(!retire&&previous.some(([id,ids])=>ids.some(n=>!review?.titles.get(id)?.has(n))))throw Error('Explicit retirement required');
      if(db.prepare('UPDATE identity_manifest SET revision=?, coordinates=? WHERE singleton=1 AND revision=?')
          .run(revision,JSON.stringify(pairs),replace).changes!==1)throw Error('Concurrent identity update');
    }else if(!saved){
      db.prepare('INSERT INTO identity_manifest VALUES(1,?,?)').run(revision,JSON.stringify(pairs));
    }
    return review;
  }finally{db.close();}
}
