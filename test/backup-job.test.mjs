import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

test('daily backup retains verified, owned successes only',{skip:process.platform!=='linux'},()=>{
  const run=spawnSync('bash',['test/backup-job.sh'],{encoding:'utf8',timeout:30000});
  assert.equal(run.status,0,run.stderr+run.stdout);
  assert.match(run.stdout,/failure controls passed/);
});
