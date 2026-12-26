import { opendir } from 'node:fs/promises';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';

const held = reason => ({state:'held',reason});
const key = name => name.normalize('NFKC').toLowerCase();

// Reserve the whole first path component, including unselected members.
// Never traverse a directory or inspect media contents in shared Import.
export async function importVacant(hostPath, hash, files) {
  if (!Array.isArray(files) || !files.length || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash)) return false;
  const occupied = new Set(['.'+hash+'.parts','.'+hash.slice(0,40)+'.parts']);
  for (const {name} of files) {
    if (typeof name !== 'string' || /[\\\0\r\n]/.test(name) ||
        name.split('/').some(s=>!s || s==='.' || s==='..' || Buffer.byteLength(s)>251)) return false;
    const top = key(name.split('/')[0]);
    if (top.startsWith('.') || top.endsWith('.!qb')) return false;
    occupied.add(top);
    occupied.add(top+'.!qb');
  }
  let count=0;
  for await (const entry of await opendir(hostPath)) {
    if (++count>10000 || occupied.has(key(entry.name))) return false;
  }
  return true;
}

export async function checkImportDestination({expected,hostPath,files,base,headers,fetchImpl,
  timeoutMs,own,starting=false}) {
  const deadline=AbortSignal.timeout(timeoutMs);
  const read = async (route,limit) => {
    const response = await fetchImpl(new URL('/api/v2/'+route,base),{method:'GET',headers,
      redirect:'manual',signal:deadline});
    if (response.status!==200) {
      await cancelResponseBody(response);
      throw Error('Downloader state unavailable');
    }
    return readBoundedJson(response,limit);
  };
  try {
    if (starting && (own?.hash!==expected.hash || own.savePath!==expected.savePath ||
        own.downloadPath!=='')) return held('delivery_not_recorded');
    const prefs=await read('app/preferences',200000);
    if (prefs.incomplete_files_ext!==true || prefs.temp_path_enabled!==false)
      return held('incomplete_files_unprotected');
    const rows=await read('torrents/info?limit=4097',12000000);
    if (!Array.isArray(rows) || rows.length>4096) return held('destination_unverified');
    let mine=0;
    const ambiguous=new Set();
    const prefix=expected.savePath+'/';
    const selected=new Set(files.flatMap(f=>{const top=key(f.name.split('/')[0]);return [top,top+'.!qb'];}));
    for (const row of rows) {
      if (typeof row.save_path!=='string' || typeof row.hash!=='string') return held('destination_unverified');
      if (row.hash.toLowerCase()===expected.hash) {
        if (!starting || ++mine!==1 || row.save_path!==expected.savePath || row.category!=='negev' ||
            row.auto_tmm!==false || row.force_start!==false || row.state!=='stoppedDL' ||
            row.seeding_time_limit!==0 || row.progress!==0 || row.downloaded!==0 || row.completion_on>0 || row.download_path!=='')
          return held('torrent_ownership_changed');
        continue;
      }
      for (const root of new Set([row.save_path,row.download_path,row.content_path].filter(Boolean))) {
        if (root.startsWith(prefix) && selected.has(key(root.slice(prefix.length).split('/')[0])))
          return held('destination_in_use');
        if (root!==expected.savePath) continue;
        // qBittorrent's content_path is the file or common content root.
        // A distinct, contained root rules out overlap even after relocation.
        // Flat packs and unknown roots still need the bounded file listing.
        if (typeof row.content_path==='string' && row.content_path.startsWith(prefix)) {
          const parts=row.content_path.slice(prefix.length).split('/');
          if (parts.every(p=>p && key(p)!=='.' && key(p)!=='..' && !/[\\/\0]/.test(key(p)))) {
            if (selected.has(key(parts[0]))) return held('destination_in_use');
            if (row.save_path===expected.savePath && !row.download_path) continue;
          }
        }
        if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(row.hash)) return held('destination_unverified');
        ambiguous.add(row.hash);
      }
    }
    // Only flat or ambiguous roots need manifests. Bound concurrency, aggregate
    // bytes and wall time across the inventory. Never accept a partial pass.
    let budget=16_000_000;
    const jobs=[...ambiguous];
    for (let i=0;i<jobs.length;i+=3) {
      if (deadline.aborted || budget<=0) return held('destination_unverified');
      const batch=await Promise.allSettled(jobs.slice(i,i+3).map(hash=>
        read('torrents/files?hash='+hash,Math.min(budget,2_000_000))));
      for (const {value:other} of batch) {
        if (!Array.isArray(other) || !other.length) return held('destination_unverified');
        budget-=Buffer.byteLength(JSON.stringify(other));
        if (budget<0) return held('destination_unverified');
        for (const file of other) {
          if (typeof file?.name!=='string' || file.name.split('/').some(p=>!p || p==='.' || p==='..' || p.includes('\\')))
            return held('destination_unverified');
          if (selected.has(key(file.name.split('/')[0]))) return held('destination_in_use');
        }
      }
    }
    if (starting && mine!==1) return held('torrent_unavailable');
    if (!await importVacant(hostPath,expected.hash,files)) return held('destination_in_use');
    return null;
  } catch { return held('destination_unverified'); }
}
