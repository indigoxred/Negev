import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedBytes, cancelResponseBody } from '../http/bounded-response.mjs';
import { MAX_TORRENT_METAINFO_BYTES } from './torrent-metainfo-limits.mjs';
import { inspectTorrentMetainfo } from './inspect-torrent-metainfo.mjs';
import { publishedFileName } from './published-file-name.mjs';
import { qbittorrentSessionCookie } from './qbittorrent-session-cookie.mjs';
import { stagingSavePath } from './staging-save-path.mjs';
import { readQbittorrentSidecarTorrent } from './qbittorrent-sidecar.mjs';

// Consume the exact buffers already being hashed for publication. Never infer
// byte identity from size, mtime, a filename or an indexer's reported hash.
export function pieceVerifier(bytes, hash, file) {
  const meta=inspectTorrentMetainfo({bytes, includeSinglePieces:true});
  if (!meta.pieces || meta.hash!==hash || meta.files.length!==1 ||
      meta.files[0].name!==file.name || meta.files[0].size!==file.size) throw Error('descriptor mismatch');
  let offset=0, index=0, digest=createHash('sha1');
  return {
    accept(input) {
      for(let at=0;at<input.length;){
        const n=Math.min(input.length-at,meta.pieceLength-offset%meta.pieceLength);
        if(offset+n>file.size) throw Error('long payload');
        digest.update(input.subarray(at,at+n));
        at+=n;offset+=n;
        if(offset===file.size || offset%meta.pieceLength===0){
          if(!digest.digest().equals(meta.pieces.subarray(index*20,index*20+20)))throw Error('piece mismatch');
          index++;digest=createHash('sha1');
        }
      }
    },
    complete(){
      if(offset!==file.size || index*20!==meta.pieces.length)throw Error('short payload');
      return index;
    },
  };
}

export async function beginRelocation({manifest,ledger,providers,fetchImpl}) {
  const {attemptId,torrentHash:hash,holdingPath,files}=manifest;
  if(files.length!==1 || files[0].scope || files[0].episodeIds?.length!==1)return null;
  const snapshot=ledger.relocationSnapshot(attemptId);
  if(!snapshot || snapshot.episodeId!==files[0].episodeIds[0])return null;
  const file=files[0];
  const name=publishedFileName(file);
  if(path.basename(name)!==name || path.resolve(holdingPath,name)!==path.join(holdingPath,name))return null;
  const pathname=path.join(holdingPath,name);
  if(await realpath(pathname)!==pathname)return null;
  const stat=await lstat(pathname,{bigint:true});
  if(!stat.isFile()||stat.nlink!==1n||String(stat.dev)!==file.dev||String(stat.ino)===file.ino||
      String(stat.mtimeNs)!==file.mtimeNs||stat.size!==BigInt(file.size))return null;
  const baseUrl=providers.qbBaseUrl;
  const stopped=async()=>{
    const session=await providers.sessionGate.get();
    if(session.state!=='authenticated')throw Error('downloader unavailable');
    const t=await readQbittorrentSidecarTorrent({baseUrl,sessionId:session.sessionId,hash,fetchImpl});
    if(!t||t.category!=='negev'||t.progress!==1||!['pausedUP','stoppedUP'].includes(t.state)||
      t.auto_tmm!==false||t.force_start!==false||t.save_path!==stagingSavePath(hash,{saveRoot:providers.qbitStagingRoot}))
      throw Error('transfer changed');
    return session;
  };
  const session=await stopped();
  const url=new URL('/api/v2/torrents/export',baseUrl);
  url.searchParams.set('hash',hash);
  const response=await fetchImpl(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(10000),
    headers:{Cookie:qbittorrentSessionCookie(session.sessionId)}});
  if(response.status!==200){await cancelResponseBody(response);return null}
  const pieces=pieceVerifier(await readBoundedBytes(response,MAX_TORRENT_METAINFO_BYTES),hash,file);
  return {snapshot,stat,pieces,stopped,file:{...file,ino:String(stat.ino)}};
}
