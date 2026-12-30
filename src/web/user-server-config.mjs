import { nativeDeliveryRoot } from '../acquisition/staging-save-path.mjs';
import path from 'node:path';
import {createPublicKey, verify} from 'node:crypto';
import {constants, closeSync, fstatSync, lstatSync, openSync, readSync} from 'node:fs';
import { validStagingSaveRoot } from '../acquisition/staging-save-path.mjs';
import { parsePlexWebUrl } from './public/plex-web-url.mjs';

function baseUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError(`Invalid ${label}`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/' || value !== url.origin) {
    throw new TypeError(`Invalid ${label}`);
  }
  return url;
}

const validId = (value) => Number.isSafeInteger(value) && value > 0;
// An optional host pin for one original delivery and one episode. Neither
// signing key belongs to the service. No HTTP parameter can set these pins.
export function nativeRecoverySource(dataDir, raw, libraries) {
  const invalid = () => { throw new TypeError('Invalid NEGEV_NATIVE_RECOVERY'); };
  let pin, admin, witness;
  try {
    if (!Array.isArray(libraries) || !libraries.length || typeof raw!=='string' || raw.length>1024) invalid();
    pin=JSON.parse(raw);
    const key=x=>{
      if(typeof x!=='string'|| Buffer.from(x,'base64url').length!==32 ||
          Buffer.from(x,'base64url').toString('base64url')!==x) invalid();
      return createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x}});
    };
    admin=key(pin.approvalKey);
    witness=key(pin.witnessKey);
    if (admin.equals(witness) || Object.keys(pin).length!==8 ||
        typeof pin.instance!=='string' || !/^[a-f0-9]{32}$/.test(pin.instance) ||
        typeof pin.originalHash!=='string' || !/^[a-f0-9]{40}$/.test(pin.originalHash) ||
        ![pin.actorId,pin.requestId,pin.attemptId,pin.episodeId].every(validId)) invalid();
  } catch { invalid(); }
  const dir=path.join(dataDir,'secrets'), file=path.join(dir,'native-recovery.json');
  const privateMode=s=>process.platform==='win32'||(s.mode & 0o077)===0;
  const signed=(key,body,signature)=>typeof signature==='string' && signature.length===86 &&
    Buffer.from(signature,'base64url').toString('base64url')===signature &&
    verify(null,Buffer.from(JSON.stringify(body)),key,Buffer.from(signature,'base64url'));
  return {readSnapshot({requestId,attemptId,episodeId}){
    if(requestId!==pin.requestId || attemptId!==pin.attemptId || episodeId!==pin.episodeId) return null;
    // Reopen each time, including at the dispatch and first Start fences.
    // Read a single bounded regular file, never a pipe or an arbitrary path.
    let fd;
    try {
      for(const base of [dataDir,dir]){
        const s=lstatSync(base);
        if(!s.isDirectory() || !privateMode(s))return null;
      }
      const prior=lstatSync(file,{bigint:true});
      if(!prior.isFile() || prior.size<1n || prior.size>131072n || prior.nlink!==1n ||
         (process.platform!=='win32' && (prior.mode&0o077n)!==0n))return null;
      fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
      const same=s=>s.dev===prior.dev && s.ino===prior.ino && s.ctimeNs===prior.ctimeNs && s.size===prior.size;
      if(!same(fstatSync(fd,{bigint:true})))return null;
      const bytes=Buffer.alloc(Number(prior.size));
      if(readSync(fd,bytes,0,bytes.length,0)!==bytes.length)return null;
      const {grant,archive,disposition,approval,witness:signature}=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
      if(grant.actorId!==pin.actorId || grant.originalHash!==pin.originalHash ||
         !libraries.includes(grant.publicLibraryId) || !archive || !disposition)return null;
      const body=['negev-native-v1',pin.instance,grant,archive];
      if(!signed(admin,body,approval) || !signed(witness,[...body,disposition],signature) ||
         !same(lstatSync(file,{bigint:true})))return null;
      return {grant,archive,disposition};
    } catch {return null;}
    finally {if(fd!==undefined)closeSync(fd);}
  }};
}

// An on/off setting: unset or "0" is off, "1" is on, anything else is refused.
function flag(env, name, message = `${name} must be 0 or 1`) {
  const value = env[name];
  if (value != null && value !== '0' && value !== '1') throw new TypeError(message);
  return value === '1';
}
// Private keys always live at <data>/secrets/<fileName>. The matching *_FILE
// setting is optional; when it is set it must name exactly that file.
function secretFile(env, name, dataDir, fileName, message) {
  const expected = path.join(dataDir, 'secrets', fileName);
  if (env[name] !== undefined && env[name] !== expected) {
    throw new TypeError(`${message}: put it at ${expected} and leave ${name} unset or equal to that path`);
  }
  return expected;
}
const mount = (value) => value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') ===
    'appRoot,localRoot' &&
  typeof value.appRoot === 'string' && value.appRoot !== '/' &&
  path.posix.isAbsolute(value.appRoot) &&
  path.posix.normalize(value.appRoot) === value.appRoot &&
  !/[\0\r\n\\]/.test(value.appRoot) &&
  typeof value.localRoot === 'string' && path.isAbsolute(value.localRoot) &&
  path.normalize(value.localRoot) === value.localRoot &&
  !/[\0\r\n]/.test(value.localRoot);
const within = (root, candidate) => candidate === root ||
  candidate.startsWith(`${root}/`);
const validRuntimePath = (value) => typeof value === 'string' &&
  path.isAbsolute(value) && path.parse(value).root !== value &&
  path.normalize(value) === value && !/[\0\r\n]/.test(value);
const runtimePathsOverlap = (a, b) => {
  const relative = path.relative(a, b);
  return relative === '' || (relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
const validSourceText = (value) => typeof value === 'string' &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const validSourceRoot = (value) => typeof value === 'string' &&
  value !== '/' && value.length <= 4_096 &&
  path.posix.isAbsolute(value) && path.posix.normalize(value) === value &&
  !/[\\\x00-\x1f\x7f]/.test(value);

function plexSourcePolicy(raw, sections) {
  if (raw === undefined) return null;
  let policy;
  try { policy = JSON.parse(raw); }
  catch { throw new TypeError('Invalid Plex source policy'); }
  const count = sections.episode.length + sections.movie.length;
  if (!Array.isArray(policy) || policy.length !== count || count > 4 ||
      policy.some((entry) => !entry || typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.keys(entry).sort().join(',') !==
          'agent,libraryId,roots,scanner,type' ||
        !validId(entry.libraryId) ||
        entry.type !== (sections.episode.includes(entry.libraryId)
          ? 'show' : sections.movie.includes(entry.libraryId)
            ? 'movie' : null) ||
        !validSourceText(entry.agent) || !validSourceText(entry.scanner) ||
        !Array.isArray(entry.roots) || entry.roots.length < 1 ||
        entry.roots.length > 16 ||
        entry.roots.some((root) => !validSourceRoot(root)) ||
        new Set(entry.roots).size !== entry.roots.length) ||
      new Set(policy.map((entry) => entry.libraryId)).size !== count) {
    throw new TypeError('Invalid Plex source policy');
  }
  return policy;
}

function plexConfig(env, dataDir) {
  const names = ['NEGEV_PLEX_URL', 'NEGEV_PLEX_TOKEN_FILE',
    'NEGEV_PLEX_SECTIONS', 'NEGEV_SHOKO_MEDIA_MOUNT',
    'NEGEV_PLEX_MEDIA_MOUNTS', 'NEGEV_PLEX_TOKEN',
    'NEGEV_PLEX_GUID_PROBE', 'NEGEV_PLEX_SOURCE_POLICY'];
  if (!flag(env, 'NEGEV_PLEX_OBSERVER', 'Invalid Plex observer flag')) {
    if (names.some((name) => Object.hasOwn(env, name))) {
      throw new TypeError('Plex observer is disabled');
    }
    return null;
  }
  const guidProbe = flag(env, 'NEGEV_PLEX_GUID_PROBE', 'Invalid Plex GUID probe flag');
  if (Object.hasOwn(env, 'NEGEV_PLEX_TOKEN')) {
    throw new TypeError('Plex token must use a private file');
  }
  baseUrl(env.NEGEV_PLEX_URL, 'Plex URL');
  const plexTokenPath = secretFile(env, 'NEGEV_PLEX_TOKEN_FILE', dataDir,
    'plex.token', 'Private Plex token file required');
  let sections, shokoMount, plexMounts;
  try {
    sections = JSON.parse(env.NEGEV_PLEX_SECTIONS);
    shokoMount = JSON.parse(env.NEGEV_SHOKO_MEDIA_MOUNT);
    plexMounts = JSON.parse(env.NEGEV_PLEX_MEDIA_MOUNTS);
  } catch { throw new TypeError('Invalid Plex observer JSON'); }
  if (!sections || typeof sections !== 'object' || Array.isArray(sections) ||
      Object.keys(sections).sort().join(',') !== 'episode,movie' ||
      !['episode', 'movie'].every((kind) =>
        Array.isArray(sections[kind]) && sections[kind].length <= 20 &&
        sections[kind].every(validId) &&
        new Set(sections[kind]).size === sections[kind].length) ||
      sections.episode.length + sections.movie.length === 0 ||
      sections.episode.length + sections.movie.length > 20 ||
      (guidProbe && sections.episode.length + sections.movie.length > 4) ||
      new Set([...sections.episode, ...sections.movie]).size !==
        sections.episode.length + sections.movie.length ||
      !mount(shokoMount) || !Array.isArray(plexMounts) ||
      plexMounts.length < 1 || plexMounts.length > 8 ||
      plexMounts.some((entry) => !mount(entry)) ||
      plexMounts.some((entry, index) => plexMounts.some((other, otherIndex) =>
        index !== otherIndex && within(entry.appRoot, other.appRoot)))) {
    throw new TypeError('Invalid scoped Plex observer');
  }
  const sourcePolicy = plexSourcePolicy(env.NEGEV_PLEX_SOURCE_POLICY, sections);
  return { plexBaseUrl: env.NEGEV_PLEX_URL, plexTokenPath,
    publicSections: sections, shokoMount, plexMounts,
    guidProbe, sourcePolicy };
}

function prowlarrConfig(env, dataDir) {
  const names = ['NEGEV_PROWLARR_URL', 'NEGEV_PROWLARR_KEY_FILE',
    'NEGEV_PROWLARR_INDEXERS', 'NEGEV_PROWLARR_TRUSTED_INDEXERS',
    'NEGEV_PROWLARR_API_KEY'];
  if (!flag(env, 'NEGEV_PROWLARR_DISCOVERY', 'Invalid Prowlarr discovery flag')) {
    if (names.some((name) => Object.hasOwn(env, name))) {
      throw new TypeError('Prowlarr discovery is disabled');
    }
    return null;
  }
  if (Object.hasOwn(env, 'NEGEV_PROWLARR_API_KEY')) {
    throw new TypeError('Prowlarr key must use a private file');
  }
  baseUrl(env.NEGEV_PROWLARR_URL, 'Prowlarr URL');
  const keyPath = secretFile(env, 'NEGEV_PROWLARR_KEY_FILE', dataDir,
    'prowlarr.token', 'Private Prowlarr key file required');
  let indexerIds;
  try { indexerIds = JSON.parse(env.NEGEV_PROWLARR_INDEXERS); }
  catch { throw new TypeError('Invalid Prowlarr indexers'); }
  if (!Array.isArray(indexerIds) || indexerIds.length < 1 ||
      indexerIds.length > 20 || indexerIds.some((id) => !validId(id)) ||
      new Set(indexerIds).size !== indexerIds.length) {
    throw new TypeError('Invalid Prowlarr indexers');
  }
  let trustedIndexerIds = [];
  if (env.NEGEV_PROWLARR_TRUSTED_INDEXERS !== undefined) {
    try { trustedIndexerIds = JSON.parse(env.NEGEV_PROWLARR_TRUSTED_INDEXERS); }
    catch { throw new TypeError('Invalid trusted Prowlarr indexers'); }
    if (!Array.isArray(trustedIndexerIds) ||
        trustedIndexerIds.length > indexerIds.length ||
        trustedIndexerIds.some((id) => !validId(id) || !indexerIds.includes(id)) ||
        new Set(trustedIndexerIds).size !== trustedIndexerIds.length) {
      throw new TypeError('Invalid trusted Prowlarr indexers');
    }
  }
  return { baseUrl: env.NEGEV_PROWLARR_URL, keyPath, indexerIds,
    trustedIndexerIds };
}

function qbitSidecarConfig(env, dataDir, shokoImportFolderId) {
  const names = ['NEGEV_QBITTORRENT_URL', 'NEGEV_QBITTORRENT_USERNAME',
    'NEGEV_QBITTORRENT_PASSWORD_FILE', 'NEGEV_QBITTORRENT_IMPORT_SAVE_PATH'];
  if (!flag(env, 'NEGEV_QBITTORRENT_SIDECAR_READ', 'Invalid qBittorrent sidecar flag')) {
    if (names.some((name) => Object.hasOwn(env, name))) {
      throw new TypeError('qBittorrent sidecar observation is disabled');
    }
    return null;
  }
  if (shokoImportFolderId === null) {
    throw new TypeError('qBittorrent sidecar observation needs a scoped Import folder');
  }
  baseUrl(env.NEGEV_QBITTORRENT_URL, 'qBittorrent URL');
  const username = env.NEGEV_QBITTORRENT_USERNAME;
  const passwordPath = secretFile(env, 'NEGEV_QBITTORRENT_PASSWORD_FILE', dataDir,
    'qbittorrent.password', 'Invalid qBittorrent sidecar configuration');
  const importSavePath = env.NEGEV_QBITTORRENT_IMPORT_SAVE_PATH;
  if (typeof username !== 'string' || !username || username.length > 256 ||
      /[\x00-\x1f\x7f]/.test(username) ||
      typeof importSavePath !== 'string' || importSavePath === '/' ||
      !path.posix.isAbsolute(importSavePath) ||
      path.posix.normalize(importSavePath) !== importSavePath ||
      /[\0\r\n\\]/.test(importSavePath)) {
    throw new TypeError('Invalid qBittorrent sidecar configuration');
  }
  return { baseUrl: env.NEGEV_QBITTORRENT_URL, username, passwordPath,
    importSavePath };
}

export function dateInZone(timeZone, instant = new Date()) {
  if (typeof timeZone !== 'string' || !timeZone ||
      !(instant instanceof Date) || !Number.isFinite(instant.getTime())) {
    throw new TypeError('Invalid local date configuration');
  }
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
  } catch { throw new TypeError('Invalid local time zone'); }
}

// Explicit, inert-by-default account-backed listener. Acquisition requires
// a separate guarded opt-in and does not replace the private diagnostic.
export function parseUserServerConfig(env) {
  if (env?.NEGEV_USER_SERVER !== '1') throw new TypeError('User server mode required');
  const plexWebUrl = parsePlexWebUrl(env.NEGEV_PLEX_WEB_URL);
  if (env.NEGEV_PLEX_WEB_URL && !plexWebUrl) throw new TypeError('Invalid NEGEV_PLEX_WEB_URL');
  if (Object.hasOwn(env, 'NEGEV_QBITTORRENT_PASSWORD') ||
      Object.hasOwn(env, 'NEGEV_QBITTORRENT_SID')) {
    throw new TypeError('qBittorrent credentials cannot use environment variables');
  }
  const acquisitionRuntime = flag(env, 'NEGEV_ACQUISITION_RUNTIME',
    'Invalid acquisition runtime flag');
  const logLevel = env.NEGEV_LOG_LEVEL ?? 'warn';
  if (!['silent', 'error', 'warn', 'info', 'debug'].includes(logLevel)) {
    throw new TypeError('NEGEV_LOG_LEVEL must be silent, error, warn, info or debug');
  }
  const dataDir = env.NEGEV_DATA_DIR;
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) ||
      path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) {
    throw new TypeError('Absolute data directory required');
  }
  const shokoBaseUrl = env.NEGEV_SHOKO_URL;
  baseUrl(shokoBaseUrl, 'Shoko URL');
  const shokoImportRoot = env.NEGEV_SHOKO_IMPORT_ROOT ?? null;
  if (shokoImportRoot !== null &&
      (typeof shokoImportRoot !== 'string' ||
       !path.isAbsolute(shokoImportRoot) ||
       path.parse(shokoImportRoot).root === shokoImportRoot ||
       path.normalize(shokoImportRoot) !== shokoImportRoot ||
       /[\0\r\n]/.test(shokoImportRoot))) {
    throw new TypeError('Invalid Shoko Import root');
  }
  const rawImportFolderId = env.NEGEV_SHOKO_IMPORT_FOLDER_ID;
  const shokoImportFolderId = rawImportFolderId === undefined ? null :
    Number(rawImportFolderId);
  if (rawImportFolderId !== undefined &&
      (shokoImportRoot === null || typeof rawImportFolderId !== 'string' ||
       !/^[1-9]\d*$/.test(rawImportFolderId) ||
       !validId(shokoImportFolderId))) {
    throw new TypeError('Invalid Shoko Import folder ID');
  }
  for (const name of ['NEGEV_SHOKO_EVENTS', 'NEGEV_SHOKO_INVENTORY',
    'NEGEV_SHOKO_INVENTORY_HINTS', 'NEGEV_SHOKO_RECENT', 'NEGEV_AIRING_WATCH',
    'NEGEV_PLEX_INDEX', 'NEGEV_FILE_BACKFILL', 'NEGEV_DIRECT_AVAILABILITY',
    'NEGEV_TITLE_CHECK', 'NEGEV_SHOKO_HYDRATION', 'NEGEV_ANIDB_TITLE_DUMP']) {
    flag(env, name, `Invalid observer flag: ${name} must be 0 or 1`);
  }
  if (env.NEGEV_PLEX_INDEX === '1' && env.NEGEV_PLEX_OBSERVER !== '1') {
    throw new TypeError('Plex index needs observer configuration');
  }
  const rawPlexIndexInterval = env.NEGEV_PLEX_INDEX_INTERVAL_MS;
  if (rawPlexIndexInterval !== undefined &&
      (env.NEGEV_PLEX_INDEX !== '1' ||
       typeof rawPlexIndexInterval !== 'string' ||
       !/^[1-9]\d*$/.test(rawPlexIndexInterval) ||
       !Number.isSafeInteger(Number(rawPlexIndexInterval)) ||
       Number(rawPlexIndexInterval) < 15_000 ||
       Number(rawPlexIndexInterval) > 300_000)) {
    throw new TypeError('Invalid Plex index interval');
  }
  if (env.NEGEV_SHOKO_INVENTORY_HINTS === '1' &&
      env.NEGEV_SHOKO_INVENTORY !== '1') {
    throw new TypeError('Shoko path hints need inventory');
  }
  const fileBackfill = env.NEGEV_FILE_BACKFILL === '1';
  const fileProofRead = flag(env, 'NEGEV_FILE_PROOF_READ', 'Invalid file proof reader flag');
  const rawFileInterval = env.NEGEV_FILE_BACKFILL_INTERVAL_MS;
  const rawProofLifetime = env.NEGEV_FILE_PROOF_LIFETIME_MS;
  const rawFilesPerTick = env.NEGEV_FILE_BACKFILL_FILES_PER_TICK;
  const validPositiveMs = (raw, minimum, maximum) =>
    typeof raw === 'string' && /^[1-9]\d*$/.test(raw) &&
    Number.isSafeInteger(Number(raw)) && Number(raw) >= minimum &&
    Number(raw) <= maximum;
  if (fileBackfill ?
      (env.NEGEV_SHOKO_INVENTORY_HINTS !== '1' ||
       env.NEGEV_PLEX_INDEX !== '1' ||
       env.NEGEV_PLEX_OBSERVER !== '1' ||
       !validPositiveMs(rawFileInterval, 10_000, 300_000) ||
       (rawFilesPerTick !== undefined &&
         !validPositiveMs(rawFilesPerTick, 1, 10)) ||
       !validPositiveMs(rawProofLifetime, 30 * 60_000,
         7 * 24 * 60 * 60_000)) :
      rawFileInterval !== undefined || rawFilesPerTick !== undefined ||
      (fileProofRead ?
        (env.NEGEV_PLEX_OBSERVER !== '1' ||
          !validPositiveMs(rawProofLifetime, 30 * 60_000,
            7 * 24 * 60 * 60_000)) : rawProofLifetime !== undefined)) {
    throw new TypeError('File backfill needs measured Shoko/Plex inventory and proof policy');
  }
  if (env.NEGEV_DIRECT_AVAILABILITY === '1' &&
      ((env.NEGEV_PLEX_INDEX !== '1' &&
        env.NEGEV_PLEX_GUID_PROBE !== '1') ||
       env.NEGEV_SHOKO_INVENTORY !== '1' &&
       env.NEGEV_SHOKO_RECENT !== '1')) {
    throw new TypeError('Direct availability needs a Shoko observer and Plex discovery');
  }
  const rawDirectDelay = env.NEGEV_DIRECT_ACTIVE_DELAY_MS;
  if (rawDirectDelay !== undefined &&
      (env.NEGEV_DIRECT_AVAILABILITY !== '1' &&
        env.NEGEV_TITLE_CHECK !== '1' ||
       typeof rawDirectDelay !== 'string' ||
       !/^[1-9]\d*$/.test(rawDirectDelay) ||
       Number(rawDirectDelay) < 10_000 || Number(rawDirectDelay) > 300_000)) {
    throw new TypeError('Invalid direct availability active delay');
  }
  if (env.NEGEV_TITLE_CHECK === '1' &&
      ((env.NEGEV_PLEX_INDEX !== '1' &&
        env.NEGEV_PLEX_GUID_PROBE !== '1') ||
       env.NEGEV_PLEX_OBSERVER !== '1')) {
    throw new TypeError('Title check needs scoped public Plex discovery');
  }
  const airingWatch = env.NEGEV_AIRING_WATCH === '1';
  const parentWatch = flag(env, 'NEGEV_PARENT_WATCH', 'Invalid parent watch flag');
  if (parentWatch && !airingWatch) {
    throw new TypeError('Parent watch needs Airing watch');
  }
  if (airingWatch && !env.NEGEV_TIME_ZONE) {
    throw new TypeError('Airing watch time zone required');
  }
  const timeZone = env.NEGEV_TIME_ZONE ?? 'UTC';
  dateInZone(timeZone);
  if (Object.hasOwn(env, 'NEGEV_SHOKO_API_KEY')) {
    throw new TypeError('Private Shoko key file required: NEGEV_SHOKO_API_KEY is not supported');
  }
  const shokoApiKeyPath = secretFile(env, 'NEGEV_SHOKO_API_KEY_FILE', dataDir,
    'shoko.token', 'Private Shoko key file required');
  const publicOrigin = env.NEGEV_PUBLIC_ORIGIN;
  const origin = baseUrl(publicOrigin, 'public origin');
  const host = env.NEGEV_LISTEN_HOST ?? '127.0.0.1';
  const exposed = flag(env, 'NEGEV_EXPOSE_USERS', 'Invalid user exposure flag');
  // A tunnel running in the same network namespace can reach loopback. Keep
  // the HTTPS origin and secure cookie without opening a second LAN listener.
  if (host !== '127.0.0.1' && !(host === '0.0.0.0' && exposed)) {
    throw new TypeError('User listener bind not allowed');
  }
  if (exposed ? origin.protocol !== 'https:' :
      origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname)) {
    throw new TypeError('Public origin does not match listener safety');
  }
  const rawPort = env.NEGEV_PORT ?? '3000';
  if (typeof rawPort !== 'string' || !/^[1-9]\d{0,4}$/.test(rawPort)) {
    throw new TypeError('Invalid user server port');
  }
  const port = Number(rawPort);
  if (port > 65_535) throw new TypeError('Invalid user server port');
  const localOrigin = env.NEGEV_LOCAL_ORIGIN ?? null;
  if (localOrigin !== null) {
    const local = baseUrl(localOrigin, 'local origin');
    const octets = local.hostname.split('.');
    const privateLan = octets.length === 4 && octets.every((part) =>
      /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) &&
      (Number(octets[0]) === 10 ||
        (Number(octets[0]) === 172 && Number(octets[1]) >= 16 &&
          Number(octets[1]) <= 31) ||
        (Number(octets[0]) === 192 && Number(octets[1]) === 168));
    if (!exposed || host !== '0.0.0.0' || local.protocol !== 'http:' ||
        !privateLan || local.port !== String(port)) {
      throw new TypeError('Local origin needs the exposed private LAN listener');
    }
  }
  const plex = plexConfig(env, dataDir);
  const prowlarr = prowlarrConfig(env, dataDir);
  const qbitSidecar = qbitSidecarConfig(env, dataDir, shokoImportFolderId);
  const acquisitionNames = ['NEGEV_SHOKO_RELEASE_PROVIDER_ID',
    'NEGEV_ACQUISITION_IMPORT_PARENT', 'NEGEV_ACQUISITION_IMPORT_FOLDER_ID',
    'NEGEV_ACQUISITION_SHOKO_SOURCE_PATH',
    'NEGEV_ACQUISITION_ALLOWED_ANIDB_IDS', 'NEGEV_SONARR_OWNERSHIP_URL',
    'NEGEV_SONARR_API_KEY_FILE', 'NEGEV_SONARR_API_KEY',
    'NEGEV_ANIME_SOLE_OWNER'];
  let acquisition = null;
  let sonarrOwnership = null;
  let animeSoleOwner = false;
  let acquisitionImportParent = null;
  let acquisitionImportFolderId = null;
  if (acquisitionRuntime) {
    animeSoleOwner = flag(env, 'NEGEV_ANIME_SOLE_OWNER', 'Invalid sole anime owner flag');
    if (Object.hasOwn(env, 'NEGEV_SONARR_API_KEY')) {
      throw new TypeError('Sonarr credential must be a private file');
    }
    if (env.NEGEV_SONARR_OWNERSHIP_URL !== undefined ||
        env.NEGEV_SONARR_API_KEY_FILE !== undefined) {
      const keyPath = secretFile(env, 'NEGEV_SONARR_API_KEY_FILE', dataDir,
        'sonarr.token', 'Invalid private Sonarr ownership configuration');
      let url;
      try { url = baseUrl(env.NEGEV_SONARR_OWNERSHIP_URL,
        'Sonarr ownership URL'); } catch { throw new TypeError('Invalid Sonarr ownership URL'); }
      if (url.protocol !== 'http:') {
        throw new TypeError('Invalid private Sonarr ownership configuration: the Sonarr URL must use http');
      }
      sonarrOwnership = { baseUrl: url.origin, keyPath };
    }
    const stagingHostPath = shokoImportRoot;
    acquisitionImportParent = env.NEGEV_ACQUISITION_IMPORT_PARENT;
    const rawAcquisitionFolderId = env.NEGEV_ACQUISITION_IMPORT_FOLDER_ID;
    acquisitionImportFolderId = Number(rawAcquisitionFolderId);
    const shokoSourcePath = env.NEGEV_ACQUISITION_SHOKO_SOURCE_PATH;

    const shokoProviderId = env.NEGEV_SHOKO_RELEASE_PROVIDER_ID;
    const rawAllowedIds = env.NEGEV_ACQUISITION_ALLOWED_ANIDB_IDS;
    let allowedAnidbIds = null;
    if (rawAllowedIds !== undefined) {
      if (typeof rawAllowedIds !== 'string' ||
          !/^[1-9]\d*(,[1-9]\d*){0,99}$/.test(rawAllowedIds)) {
        throw new TypeError('Invalid acquisition title cohort');
      }
      allowedAnidbIds = rawAllowedIds.split(',').map(Number);
      if (allowedAnidbIds.some((id) => !validId(id)) ||
          new Set(allowedAnidbIds).size !== allowedAnidbIds.length) {
        throw new TypeError('Invalid acquisition title cohort');
      }
    }
    if (animeSoleOwner && sonarrOwnership !== null) {
      throw new TypeError('Sole anime owner conflicts with Sonarr ownership guard');
    }
    if (allowedAnidbIds === null && sonarrOwnership === null && !animeSoleOwner) {
      throw new TypeError('Unrestricted acquisition needs an ownership guard');
    }
    // Each requirement fails with its own message so an operator can see
    // which setting to fix. The checks run in order; the first failure wins.
    const prefix = 'Acquisition runtime is unavailable: ';
    const requireAcquisition = (ok, reason) => {
      if (!ok) throw new TypeError(prefix + reason);
    };
    const overlaps = (a, b) => runtimePathsOverlap(a, b) || runtimePathsOverlap(b, a);
    requireAcquisition(prowlarr, 'NEGEV_PROWLARR_DISCOVERY=1 and its Prowlarr settings are required');
    requireAcquisition(plex?.sourcePolicy, 'NEGEV_PLEX_OBSERVER=1 with NEGEV_PLEX_SOURCE_POLICY is required');
    requireAcquisition(plex.guidProbe, 'NEGEV_PLEX_GUID_PROBE=1 is required');
    requireAcquisition(qbitSidecar, 'NEGEV_QBITTORRENT_SIDECAR_READ=1 and its qBittorrent settings are required');
    requireAcquisition(shokoImportRoot !== null && shokoImportFolderId !== null,
      'NEGEV_SHOKO_IMPORT_ROOT and NEGEV_SHOKO_IMPORT_FOLDER_ID are required');
    requireAcquisition(env.NEGEV_SHOKO_EVENTS === '1', 'NEGEV_SHOKO_EVENTS=1 is required');
    requireAcquisition(env.NEGEV_SHOKO_RECENT === '1', 'NEGEV_SHOKO_RECENT=1 is required');
    requireAcquisition(env.NEGEV_DIRECT_AVAILABILITY === '1', 'NEGEV_DIRECT_AVAILABILITY=1 is required');
    requireAcquisition(validRuntimePath(stagingHostPath),
      'NEGEV_SHOKO_IMPORT_ROOT must be a normalized absolute path below the filesystem root');
    requireAcquisition(validRuntimePath(acquisitionImportParent),
      'NEGEV_ACQUISITION_IMPORT_PARENT must be a normalized absolute path below the filesystem root');
    requireAcquisition(typeof rawAcquisitionFolderId === 'string' &&
      /^[1-9]\d*$/.test(rawAcquisitionFolderId) && validId(acquisitionImportFolderId),
    'NEGEV_ACQUISITION_IMPORT_FOLDER_ID must be a positive integer');
    requireAcquisition(acquisitionImportFolderId !== shokoImportFolderId,
      'NEGEV_ACQUISITION_IMPORT_FOLDER_ID must differ from NEGEV_SHOKO_IMPORT_FOLDER_ID');
    requireAcquisition(validSourceRoot(shokoSourcePath),
      'NEGEV_ACQUISITION_SHOKO_SOURCE_PATH must be a normalized absolute POSIX path');
    requireAcquisition(!Object.hasOwn(env, 'NEGEV_MOUNT_WITNESS_SOCKET'),
      'NEGEV_MOUNT_WITNESS_SOCKET is no longer supported; remove it');
    requireAcquisition(!overlaps(shokoImportRoot, acquisitionImportParent),
      'NEGEV_ACQUISITION_IMPORT_PARENT cannot overlap NEGEV_SHOKO_IMPORT_ROOT');
    requireAcquisition(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(shokoProviderId ?? ''),
      'NEGEV_SHOKO_RELEASE_PROVIDER_ID must be a UUID');
    acquisition = { stagingHostPath, qbitStagingRoot: nativeDeliveryRoot(qbitSidecar.importSavePath),
      shokoSourcePath, shokoSourceFolderId: shokoImportFolderId,
      shokoProviderId, allowedAnidbIds };
  } else if (acquisitionNames.some((name) => Object.hasOwn(env, name))) {
    throw new TypeError('Acquisition runtime is disabled');
  }
  const recovery=env.NEGEV_NATIVE_RECOVERY;
  if(recovery!==undefined && !acquisitionRuntime)throw new TypeError('Recovery requires acquisition runtime');
  return { ...(recovery===undefined?{}:{nativeRecovery:nativeRecoverySource(dataDir,recovery,plex?.publicSections?.episode)}),
    dataDir, dbPath: path.join(dataDir, 'negev.sqlite'), logLevel,
    acquisitionRuntime, acquisition, sonarrOwnership, animeSoleOwner,
    sessionKeyPath: path.join(dataDir, 'session.key'),
    shokoBaseUrl, shokoApiKeyPath, shokoImportRoot, shokoImportFolderId,
    acquisitionImportParent, acquisitionImportFolderId,
    shokoEvents: env.NEGEV_SHOKO_EVENTS === '1',
    shokoInventory: env.NEGEV_SHOKO_INVENTORY === '1',
    shokoInventoryHints: env.NEGEV_SHOKO_INVENTORY_HINTS === '1',
    fileBackfill,
    fileBackfillIntervalMs: fileBackfill ? Number(rawFileInterval) : null,
    fileBackfillFilesPerTick: fileBackfill ? Number(rawFilesPerTick ?? 1) : 1,
    fileProofLifetimeMs: fileBackfill || fileProofRead ?
      Number(rawProofLifetime) : null,
    shokoRecent: env.NEGEV_SHOKO_RECENT === '1',
    directAvailability: env.NEGEV_DIRECT_AVAILABILITY === '1',
    directActiveDelayMs: rawDirectDelay === undefined ? 60_000 :
      Number(rawDirectDelay),
    titleCheck: env.NEGEV_TITLE_CHECK === '1',
    shokoHydration: env.NEGEV_SHOKO_HYDRATION === '1',
    anidbTitleDump: env.NEGEV_ANIDB_TITLE_DUMP === '1',
    airingWatch, parentWatch: false, timeZone, plex,
    ...(plexWebUrl ? { plexWebUrl } : {}),
    prowlarr, qbitSidecar,
    plexIndex: env.NEGEV_PLEX_INDEX === '1',
    plexIndexIntervalMs: Number(rawPlexIndexInterval ?? 60_000), publicOrigin,
    localOrigin,
    secureCookies: exposed, host, port };
}
