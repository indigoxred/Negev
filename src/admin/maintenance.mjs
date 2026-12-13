import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Host job markers are independent of the HMAC-verified restore receipt.
export function mark(root,action){
  const outcomes={backup_attempt:'started',backup_integrity:'verified',backup_success:'completed',
    backup_failed:'failed',restore_failed:'failed'};
  if(!Object.hasOwn(outcomes,action))throw Error('Unsupported operation');
  const db=new DatabaseSync(join(root,'negev.sqlite'),{timeout:5000});
  try{
    db.prepare("INSERT INTO operational_events(at,category,action,outcome) VALUES(?,'configuration',?,?)")
      .run(Date.now(),action,outcomes[action]);
  }finally{db.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)mark(process.argv[2],process.argv[3]);
