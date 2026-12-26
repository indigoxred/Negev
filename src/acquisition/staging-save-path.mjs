import path from 'node:path';

const HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const DEFAULT_SAVE_ROOT = '/Downloads/negev';
export const validStagingSaveRoot = (value) => typeof value === 'string' &&
  value.startsWith('/') && value !== '/' &&
  !/[\\\0\r\n]/.test(value) &&
  path.posix.normalize(value) === value &&
  !value.split('/').includes('..') &&
  !value.split('/').includes('.') &&
  !value.endsWith('/');

// The watched Import is shared. qBittorrent appends .!qB to each incomplete file.
export function nativeDeliveryRoot(importPath) {
  if (!validStagingSaveRoot(importPath)) throw new TypeError('Invalid Import root');
  return Object.freeze({importPath});
}

export function deliveryPaths(hash, {saveRoot = DEFAULT_SAVE_ROOT} = {}) {
  if (typeof hash !== 'string' || !HASH.test(hash)) throw new TypeError('Invalid staging hash');
  if (validStagingSaveRoot(saveRoot)) return {savePath:saveRoot + '/' + hash};
  return {savePath:nativeDeliveryRoot(saveRoot?.importPath).importPath, downloadPath:''};
}

export function stagingSavePath(hash, options) {
  return deliveryPaths(hash, options).savePath;
}

export function matchesStagingSavePath(expected, options) {
  try {
    const paths = deliveryPaths(expected.hash, options);
    return expected.savePath === paths.savePath && expected.downloadPath === paths.downloadPath;
  } catch { return false; }
}

export function storageMatches(expected, properties) {
  return properties?.save_path === expected.savePath &&
    (expected.downloadPath !== undefined ? properties.download_path === expected.downloadPath :
      properties.download_path === '' || properties.download_path === expected.savePath);
}
