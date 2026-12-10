import {spawnSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const pinned={
  'v0.0.336':'7712c94a23657e7d40c65e32b733fd7b511a5ddd',
  'v0.0.338':'c4f188c7c44ae19513753d861e4f5231201218ef',
  'v0.0.347':'61c182e93580164e8d7aa6474dbc77823b3274d7',
  'v0.0.356':'28f60b3066c67b8097caff183ba1d3c5cb8df14b',
  'v0.0.358':'6d4b46665c1c23997c564de7f97a67ed74ce591b',
  'v0.0.326':'5cec4c638f635bcd7377cde9309751141027ca0a',
  'v0.0.331':'3ad077556959e29811ae2cc76def21e336726ec5',
  'v0.0.350':'dad699317cfadc5c1d7cb9a7e2302bc24bdd9db8',
  'v0.0.399':'d454574bef19542e8094041ddc2283d279cf9403',
};
// Reconstruct old APIs without switching a checkout or mutating old source.
// Callers must close those APIs before opening the resulting DB with new code.
export async function materializeHistoricalCode({repo,output,tag,roots}) {
  if(!pinned[tag]||!Array.isArray(roots)||!roots.length)throw Error('Unsupported historical qualification');
  const git=args=>{
    const result=spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,maxBuffer:4000000});
    if(result.error?.code==='ENOENT')throw Error('Git executable unavailable; install Git and ensure it is on PATH',{cause:result.error});
    if(result.error)throw Error('Git could not be run; check its installation and executable permissions',{cause:result.error});
    if(result.status!==0)throw Error('Historical Git object unavailable; fetch the pinned '+tag+' tag first');
    return result.stdout;
  };
  const commit=git(['rev-parse',tag+'^{commit}']).trim();
  if(commit!==pinned[tag])throw Error('Historical tag does not match its reviewed commit');
  const files=new Map();
  async function extract(file){
    if(files.has(file))return;
    if(!/^src\/[a-zA-Z0-9_./-]+\.(?:mjs|js)$/.test(file)||file.split('/').includes('..'))throw Error('Invalid historical module path');
    const source=git(['show',commit+':'+file]);
    files.set(file,createHash('sha256').update(source).digest('hex'));
    const destination=path.join(output,...file.split('/'));
    await mkdir(path.dirname(destination),{recursive:true});await writeFile(destination,source);
    for(const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"]+)['"]/g)){
      await extract(path.posix.normalize(path.posix.join(path.posix.dirname(file),match[1])));
    }
  }
  for(const root of roots)await extract(root);
  const manifest={tag,commit,modules:Object.fromEntries(files)};
  await writeFile(path.join(output,'provenance.json'),JSON.stringify(manifest,null,2));
  return manifest;
}
