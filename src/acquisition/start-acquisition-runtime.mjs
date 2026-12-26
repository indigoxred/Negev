import { realpath } from 'node:fs/promises';
import { verifyLocalStagingRoot } from './local-staging-root.mjs';
import { verifyShokoSourceFolder } from './shoko-source-folder.mjs';

// Account-server startup boundary. Configuration parsing rejects incomplete
// opt-ins; this function reviews durable journals before scheduling workers.
// Unresolved claims stay excluded while independent work can continue.
// Disabled startup never touches the acquisition filesystem.
export async function startAcquisitionRuntime({ config, service, sessionGate,
  shokoApiKey, ownershipGate = null,
  verifyRoot = verifyLocalStagingRoot,
  verifySource = verifyShokoSourceFolder,
  realpathImpl = realpath } = {}) {
  if (config?.acquisitionRuntime !== true) return null;
  const a = config.acquisition;
  if (!a || typeof service?.openAcquisitionWorkers !== 'function' ||
      typeof verifyRoot !== 'function' ||
      typeof verifySource !== 'function' ||
      typeof realpathImpl !== 'function') {
    throw new TypeError('Acquisition startup unavailable');
  }
  const verifyShokoSource = () => verifySource({ baseUrl: config.shokoBaseUrl,
    apiKey: shokoApiKey, folderId: a.shokoSourceFolderId,
    shokoPath: a.shokoSourcePath });
  const runtime = service.openAcquisitionWorkers({
    qbBaseUrl: config.qbitSidecar?.baseUrl, sessionGate,
    stagingHostPath: a.stagingHostPath, qbitStagingRoot: a.qbitStagingRoot,
    shokoSourcePath: a.shokoSourcePath,
    verifyShokoSource,
    verifyStagingRoot: async () => {
      const source = await verifyShokoSource();
      if (source?.state !== 'verified_shoko_source') {
        return { state: 'held', reason: 'shoko_source_unverified' };
      }
      return verifyRoot({ stagingRoot: a.stagingHostPath });
    },
    realpathImpl, shokoProviderId: a.shokoProviderId,
    ...(ownershipGate ? { ownershipGate } : {}),
    ...(a.allowedAnidbIds === undefined ? {} :
      { allowedAnidbIds: a.allowedAnidbIds }),
  });
  try {
    const result = await runtime.start();
    // A held scheduler keeps acquisition idle and retries reconciliation.
    // The request site can still serve catalogue and existing request history.
    if (!['reconciled', 'held'].includes(result?.state)) {
      throw new Error('Acquisition journal reconciliation incomplete');
    }
  } catch (error) {
    try { await runtime.stop?.(); } catch { /* Preserve startup failure. */ }
    throw error;
  }
  return runtime;
}
