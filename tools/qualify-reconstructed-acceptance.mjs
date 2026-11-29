import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,writeFile,readFile,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const repo=fileURLToPath(new URL('../',import.meta.url));
const output=path.resolve(process.argv[2]??path.join(repo,'../../outputs/Negev-Reconstructed-Acceptance-20261129'));
// Evidence is immutable per run. Exclusive creation also prevents concurrent
// runs from mixing their logs with each other or an older success manifest.
await mkdir(path.dirname(output),{recursive:true});
try { await mkdir(output); }
catch(error) {
 if(error.code==='EEXIST')throw Error('Choose a fresh output directory; existing acceptance evidence will not be overwritten.');
 throw error;
}
const groups=[
 ['S01-S12_S16',13,'ownership gained after submission|ownership gained after stopped add|revised selection recovers a failed priority|two first-time provider outages',['season-ownership-reconciliation']],
 ['S13-S15_S17-S18',5,'reconstructed absolute suffix|reconstructed changed absolute context|reconstructed combined physical|reconstructed cold full',['reconstructed-pack-acceptance']],
 ['P01-P06',6,'stopped season survives two',['first-time-source-outage-recovery']],
 ['O01-O03',3,'active singleton: (same_request|disjoint_release|public_first)$',['active-pack-progress']],
 ['ordinary12',12,'reconstructed ordinary',['reconstructed-pack-acceptance']],
 ['airing3',3,null,['reconstructed-airing-acceptance']],
 ['double_ownership',1,'two nonadjacent ownership changes',['season-ownership-reconciliation']],
 ['cancellation4',4,null,['reconstructed-preparation-cancellation']],
 ['preview_quota3',3,'reconstructed preview quota',['release-previews']],
 ['H01',1,'untouched Auto v324 completion survives',['auto-completion-upgrade']],
 ['H02-H04',3,'legacy subset after changed choice rechecks exact scope: v(309|310|324), none$',['legacy-subset-choice-upgrade']],
 ['H05-H07',3,null,['reconstructed-closed-history']],
 ['H08-H09',2,'legacy exact completion becomes unsettled|disabled acquisition preserves exact v322 completion',['request-completion-upgrade']],
 ['H10',1,'interrupted dispatch stays held.*legacy=true$',['interrupted-dispatch-hold']],
 ['H11',1,'disabled recovery warning uses existing reconciliation evidence: released$',['resolved-recovery-disabled']],
];
const results=[];
for(const [name,expected,pattern,files] of groups){
 const args=['--test','--test-reporter=tap',...(pattern?['--test-name-pattern='+pattern]:[]),...files.map(file=>'test/'+file+'.test.mjs')];
 const run=spawnSync(process.execPath,args,{cwd:repo,encoding:'utf8',windowsHide:true,maxBuffer:10000000});
 const log=run.stdout+run.stderr;await writeFile(path.join(output,name+'.tap'),log);
 assert.equal(run.status,0,name+' failed; inspect its TAP log');
 const passed=Number(/^# pass (\d+)$/m.exec(log)?.[1]);
 assert.equal(passed,expected,name+' scenario count changed; inspect names rather than silently accepting a different matrix');
 const names=[...log.matchAll(/^ok \d+ - (.+)$/gm)].map(match=>match[1].trim());
 results.push({name,passed,names,logSha256:createHash('sha256').update(log).digest('hex')});
 console.log(name+': '+passed+' passed');
}
const historical=spawnSync(process.execPath,['tools/qualify-historical-upgrades.mjs',output],{cwd:repo,encoding:'utf8',windowsHide:true,maxBuffer:10000000});
await writeFile(path.join(output,'historical-upgrades.log'),historical.stdout+historical.stderr);
assert.equal(historical.status,0,'Historical upgrade qualification failed');
const upgrades=JSON.parse(await readFile(path.join(output,'historical-upgrades.json'),'utf8'));
const git=args=>spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true}).stdout.trim();
const manifest={kind:'equivalent reconstruction; original archive unavailable',revision:git(['rev-parse','HEAD']),
 dirty:!!git(['status','--porcelain']),node:process.version,platform:process.platform,
 evidenceBoundary:'Controlled provider/downloader responses; real SQLite, metainfo, planning, submission/start and physical observer where named. No installed automatic-rescan claim.',
 reconstructed27:results.slice(0,4).reduce((sum,row)=>sum+row.passed,0),groups:results,upgrades:upgrades.results,
 historicalModelBoundary:'H01-H11 replay legacy SQL models; H05-H07 explicitly close open seeds. Only the separate v336/v326 module runs created databases through historical APIs.'};
assert.equal(manifest.reconstructed27,27);
const manifestPath=path.join(output,'manifest.json');
await writeFile(manifestPath+'.tmp',JSON.stringify(manifest,null,2),{flag:'wx'});
await rename(manifestPath+'.tmp',manifestPath);
console.log('27 reconstructed scenarios and all separate groups passed; '+upgrades.results.length+' historical API checks passed.');
