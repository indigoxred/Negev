import path from 'node:path';
import { MAX_TORRENT_METAINFO_BYTES } from './torrent-metainfo-limits.mjs';
import { validStagingSaveRoot, matchesStagingSavePath } from './staging-save-path.mjs';

// Build only. No network call or torrent start is made here. A later caller
// must reserve the attempt durably and reconcile an uncertain add response.
export function buildStoppedTorrentAddForm({ torrentBytes, savePath,
  saveRoot, category }) {
  if (!(torrentBytes instanceof Uint8Array) ||
      torrentBytes.byteLength < 1 || torrentBytes.byteLength > MAX_TORRENT_METAINFO_BYTES ||
      !(saveRoot?.importPath
        ? savePath === saveRoot.importPath && validStagingSaveRoot(savePath)
        : matchesStagingSavePath({hash:typeof savePath === 'string' ? path.posix.basename(savePath) : null,savePath},{saveRoot})) ||
      category !== 'negev') {
    throw new TypeError('Invalid isolated torrent-add input');
  }
  const form = new FormData();
  form.set('torrents', new Blob([torrentBytes], { type: 'application/x-bittorrent' }), 'candidate.torrent');
  form.set('savepath', savePath);
  if (saveRoot?.importPath) {
    form.set('seedingTimeLimit','0');
    form.set('useDownloadPath','false');
  }
  form.set('category', category);
  form.set('stopped', 'true');
  form.set('autoTMM', 'false');
  form.set('skip_checking', 'false');
  form.set('contentLayout', 'NoSubfolder');
  return form;
}
