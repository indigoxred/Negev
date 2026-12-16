// Offline operator command. No server route or media modifications.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {loadIdentityInstallation} from '../src/availability/identity-installation.mjs';
import {readIdentityReviews} from '../src/availability/reviewed-identities.mjs';
const [path,previous,next,flag,...rest]=process.argv.slice(2);
if(!path||!lstatSync(path).isFile()||![previous,next].every(v=>/^[0-9a-f]{64}$/.test(v))||
    rest.length||flag&&!['--retire','--retire-all'].includes(flag))throw Error('Expected existing database, previous digest, approved digest and optional retirement flag');
const db=new DatabaseSync(path,{readOnly:true});
try{
 if(db.prepare('SELECT revision FROM identity_manifest WHERE singleton=1').get()?.revision!==previous)throw Error('Unknown prior installation');
}finally{db.close();}
const editions=readIdentityReviews(path);
if((editions.length===0)!==(flag==='--retire-all')||
 createHash('sha256').update(JSON.stringify(editions)).digest('hex')!==next)throw Error('Review the exact new document first');
loadIdentityInstallation(path,{}, {replace:previous,expected:next,retire:!!flag});
console.log(JSON.stringify({revision:next,editions:editions.length}));
