import {spawn} from 'node:child_process';
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
const lang = stream => stream.tags?.language?.toLowerCase().split('-')[0] || 'und';
function contradicts(tracks, allowed) {
  return tracks.length > 0 && tracks.every(t => !['und','mul','mis','zxx',...allowed].includes(lang(t)));
}

// No decode or packet walk. Only the already selected inode is passed to
// ffprobe, never a URL or a playlist. External MOV references stay disabled.
export async function inspectTracks(pathname, stat, signal) {
  const fd = await open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await fd.stat({bigint:true});
    if (!current.isFile() || ['dev','ino','size','mtimeNs','ctimeNs'].some(k=>stat[k]!==current[k])) return null;
    const proc = spawn('/usr/bin/ffprobe',[
      '-v','error','-protocol_whitelist','file','-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts',
      '-probesize','2097152','-analyzeduration','2000000','-max_alloc','33554432',
      '-show_entries','stream=codec_type,codec_name,width,height:stream_disposition=attached_pic:stream_tags=language:format=duration',
      '-of','json','/proc/self/fd/3'
    ],{timeout:12000,signal,killSignal:'SIGKILL',stdio:['ignore','pipe','ignore',fd.fd],env:{LANG:'C'}});
    const stdout=await new Promise((resolve,reject)=>{
      let data='';
      proc.once('error',reject);
      proc.stdout.setEncoding('utf8').on('data',s=>{
        if(data.length+s.length>131072) proc.kill('SIGKILL');
        else data+=s;
      });
      proc.once('close',code=>code===0?resolve(data):reject(new Error('media_probe_failed')));
    });
    return JSON.parse(stdout);
  } finally { await fd.close(); }
}

export function trackVerdict(info,{english=false,dual=false,allowUhd=false}={}) {
  const streams=info?.streams;
  if(!Array.isArray(streams) || !streams.length || streams.length>256) return 'media_probe_unavailable';
  const video=streams.find(t=>t.codec_type==='video' && !t.disposition?.attached_pic && t.codec_name && t.width>0 && t.height>0);
  const audio=streams.filter(t=>t.codec_type==='audio' && t.codec_name);
  const subs=streams.filter(t=>t.codec_type==='subtitle');
  if(!video || !audio.length || (info.format?.duration!==undefined && !(Number(info.format.duration)>0))) return 'invalid_media_tracks';
  if(!allowUhd && video.height>=2160) return 'quality_conflict';
  if((!english || dual) && contradicts(audio,['ja','jpn'])) return 'audio_conflict';
  if((english || dual) && contradicts(audio,['en','eng'])) return 'audio_conflict';
  if(!english && contradicts(subs,['en','eng'])) return 'subtitle_conflict';
  return null;
}
