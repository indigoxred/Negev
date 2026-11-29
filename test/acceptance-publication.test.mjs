import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const repo=fileURLToPath(new URL('../',import.meta.url));
async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'negev-acceptance-publication-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const preload=path.join(root,'failure.mjs');
 await writeFile(preload,`import child from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
 child.spawnSync=()=>({status:1,stdout:'Controlled new run failure\\n',stderr:''});syncBuiltinESMExports();`);
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const run=(output,fail=false)=>spawnSync(process.execPath,[...(fail?['--import',pathToFileURL(preload).href]:[]),
  'tools/qualify-reconstructed-acceptance.mjs',output],{cwd:repo,env,encoding:'utf8',windowsHide:true,maxBuffer:10000000});
 return {root,run};
}
test('a failed rerun cannot overwrite evidence alongside a prior success manifest',async t=>{
 const {root,run}=await fixture(t),output=path.join(root,'published');await mkdir(output);
 const evidence='Original successful TAP\n';
 const manifest=JSON.stringify({groups:[{name:'S01-S12_S16',logSha256:createHash('sha256').update(evidence).digest('hex')}]});
 await writeFile(path.join(output,'manifest.json'),manifest);await writeFile(path.join(output,'S01-S12_S16.tap'),evidence);
 const result=run(output,true);assert.notEqual(result.status,0);
 assert.equal(await readFile(path.join(output,'S01-S12_S16.tap'),'utf8'),evidence,'published evidence must be immutable');
 assert.equal(await readFile(path.join(output,'manifest.json'),'utf8'),manifest);
 assert.match(result.stderr,/fresh output directory/i);
});
test('a failing fresh run retains diagnostics without publishing success',async t=>{
 const {root,run}=await fixture(t),output=path.join(root,'failed');const result=run(output,true);
 assert.notEqual(result.status,0);
 assert.match(await readFile(path.join(output,'S01-S12_S16.tap'),'utf8'),/Controlled new run failure/);
 assert.equal((await readdir(output)).includes('manifest.json'),false);
});
test('real reconstructed and pinned historical checks publish a matching manifest only into a fresh directory',async t=>{
 const {root,run}=await fixture(t),output=path.join(root,'success');const result=run(output);
 assert.equal(result.status,0,result.stdout+result.stderr);
 const manifest=JSON.parse(await readFile(path.join(output,'manifest.json'),'utf8'));
 assert.equal(manifest.reconstructed27,27);assert.ok(manifest.upgrades.length>0);
 assert.match(manifest.kind,/original archive unavailable/);
 for(const row of manifest.groups){const log=await readFile(path.join(output,row.name+'.tap'));assert.equal(createHash('sha256').update(log).digest('hex'),row.logSha256);}
 assert.equal((await readdir(output)).includes('manifest.json.tmp'),false);
 const rerun=run(output,true);assert.notEqual(rerun.status,0);assert.match(rerun.stderr,/fresh output directory/i);
});
