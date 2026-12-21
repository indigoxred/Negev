import path from 'node:path';
import { fileURLToPath } from 'node:url';
export function parseRetirementArgs() {
  throw new TypeError('Stalled torrent deletion has been retired');
}

export function retirementStagingOptions(acquisition) {
  return { stagingRoot: acquisition.stagingHostPath,
    holdingRoot: acquisition.holdingRoot,
    importRoot: acquisition.importRoot,
    writablePureMove: acquisition.pureMode === true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error('Stalled torrent deletion has been retired.');
  process.exitCode = 1;
}
