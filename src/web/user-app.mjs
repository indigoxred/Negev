import {matchesRequest} from './public/request-match.mjs';
import { STATUS_CODES } from 'node:http';
import { registerAdminRoutes } from './routes/admin-routes.mjs';
import { registerRequestGroupRoutes } from './routes/request-group-routes.mjs';
import { validRegularCoverage } from './public/card-availability.mjs';
import { catalogueRetryAt } from '../catalogue/catalogue-retry.mjs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { airingScheduleProblem, seasonPageProblem, ShapeError } from './route-shapes.mjs';
import { createStaticAsset } from './static-asset.mjs';
import { createClassificationGate } from './classification-gate.mjs';
import rateLimit, { normalizeIP } from '@fastify/rate-limit';
import secureSession from '@fastify/secure-session';
import { invitedAccountValidation, SESSION_IDLE_MS, SESSION_TOUCH_MS } from '../auth/account-ledger.mjs';
import { publicRelease, correspondenceLevel } from '../acquisition/release-selection.mjs';
import { restrictedReleaseView, restrictedHistoryReleaseView } from './restricted-release-view.mjs';
import { validReleaseFilters, DEFAULT_RELEASE_FILTERS } from './public/release-choice-fields.mjs';
import { parsePlexWebUrl } from './public/plex-web-url.mjs';

const FILTERED_LIBRARY_SAFETY_MAX_AGE_MS = 60_000;
const FILTERED_LIBRARY_SAFETY_MAX_ENTRIES = 2048;

const safeImportReasons = new Set(['incomplete_import_baseline',
  'invalid_sidecar_evidence', 'invalid_import_file',
  'active_or_unknown_sidecar', 'unrecognized_import_file',
  'unmatched_sidecar_evidence', 'unrecognized_shoko_file',
  'missing_shoko_location', 'shoko_location_mismatch',
  'unrecognized_import_video']);
const allowedBody = (body, keys) => body && typeof body === 'object' &&
  !Array.isArray(body) && Object.keys(body).every((key) => keys.includes(key));
const constantEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const selectionExtraCoverage = value => Array.isArray(value?.coveredKeys) &&
  Array.isArray(value?.missingKeys) ? { selectedExtraCoverage: {
    covered: value.coveredKeys.length, total: value.coveredKeys.length + value.missingKeys.length,
  } } : {};
const publicInspection = result => {
  if (!result?.extraCoverage) return result;
  const { extraCoverage, ...inspection } = result;
  return { ...inspection, ...selectionExtraCoverage(extraCoverage) };
};
const privateLanHost = (hostname) => {
  const octets = hostname.split('.');
  if (octets.length !== 4 || octets.some((part) =>
    !/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return false;
  const [first, second] = octets.map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
};

// Account-backed HTTP boundary. Acquisition and availability are injected
// separately; no browser can supply a requester ID or torrent URL.
export async function buildUserApp({ operations, accounts, sessionKey, publicOrigin,
  localOrigin = null, secureCookies = true, plexWebUrl = null,
  now = Date.now, submitRequest, findSubmission, queuePendingTitle,
  cancelRequest, reviewHeldRequest, readRequest, listRequests, setMonitoring,
  findActiveWatch = () => null,
  findOtherActiveWatch = () => false,
  memberRequests,
  allManuallyPaused = () => false,
  findOtherPausedWatch = () => false,
  listPendingTitles, readPendingTitle, readPendingTitleByKey,
  readActivePendingTitle,
  storyExtras,
  cancelPendingTitle, listLibraryTitles,
  listAiringSchedule, listSeasonalTitles, searchTitles, playbackEntries,
  readPoster, readPosterTitle, readCataloguePoster, artworkPressure, readDisplayMetadata, readTitleClassification, titleRegistry,
  confirmKnownTitle = (input) => titleRegistry?.isKnownTitle(input) ?? false,
  loadDetail, loadRelatedTitles, hydrateTitle, observePublicTarget, readRequestKind,
  startTitleCheck, getTitleCheck, mediaReport, listTitleChecks, readCachedPublicTarget, readCataloguePresence, readVisiblePresence,
  probeRequestTargets, releaseSelection, releasePreviews,
  readImportActivity,
  listOperationalReview, reviewOperationalItem, deleteAccount,
  getAcquisitionStatus = () => ({ state: 'disabled' }),
  acquisitionAllowedAnidbIds = null,
  ownershipGate = null,
  publicAvailabilityConfigured = false,
  classificationTimeoutMs = 4000,
  logger = false } = {}) {
  let origin, local;
  const playbackUrl = parsePlexWebUrl(plexWebUrl);
  try { origin = new URL(publicOrigin); } catch { throw new TypeError('Invalid public origin'); }
  if (localOrigin !== null) {
    try { local = new URL(localOrigin); }
    catch { throw new TypeError('Invalid local origin'); }
  }
  if (typeof accounts?.authenticate !== 'function' ||
      typeof accounts?.registerInvite !== 'function' ||
      typeof accounts?.getSessionUser !== 'function' ||
      typeof accounts?.createInvite !== 'function' ||
      typeof accounts?.revokeSessions !== 'function' ||
      !Buffer.isBuffer(sessionKey) || sessionKey.length !== 32 ||
      !['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/' ||
      origin.search || origin.hash || origin.username || origin.password ||
      publicOrigin !== origin.origin ||
      typeof secureCookies !== 'boolean' ||
      (!secureCookies && !(origin.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(origin.hostname))) ||
      (secureCookies && origin.protocol !== 'https:') ||
      (localOrigin !== null && (!secureCookies ||
        localOrigin !== local.origin || local.protocol !== 'http:' ||
        !privateLanHost(local.hostname) || local.pathname !== '/' ||
        local.search || local.hash || local.username || local.password)) ||
      typeof now !== 'function' || typeof submitRequest !== 'function' ||
      typeof readRequest !== 'function' ||
      typeof confirmKnownTitle !== 'function' ||
      typeof getAcquisitionStatus !== 'function' ||
      (acquisitionAllowedAnidbIds !== null &&
        (!Array.isArray(acquisitionAllowedAnidbIds) ||
          acquisitionAllowedAnidbIds.length < 1 ||
          acquisitionAllowedAnidbIds.length > 100 ||
          acquisitionAllowedAnidbIds.some((id) =>
            !Number.isSafeInteger(id) || id < 1) ||
          new Set(acquisitionAllowedAnidbIds).size !== acquisitionAllowedAnidbIds.length)) ||
      (ownershipGate !== null &&
        (typeof ownershipGate?.status !== 'function' ||
          typeof ownershipGate?.refresh !== 'function')) ||
      typeof publicAvailabilityConfigured !== 'boolean' ||
      !Number.isSafeInteger(classificationTimeoutMs) || classificationTimeoutMs<1 || classificationTimeoutMs>10000) {
    throw new TypeError('Invalid user app configuration');
  }

  // Per-request lines are off; failures are logged by the onResponse hook.
  const app = Fastify({ logger,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    bodyLimit: 16 * 1024, trustProxy: false });
  app.setErrorHandler((error,request,reply)=>{
    request.negevError=error;
    const status=Number.isInteger(error.statusCode) && error.statusCode>=400 && error.statusCode<500
      ? error.statusCode : 503;
    reply.code(status).header('Cache-Control','no-store').send({
      error:status===503?'Service unavailable':STATUS_CODES[status]??'Request failed',
    });
  });
  // Every 5xx is logged once, with the underlying error when a handler
  // caught one (request.negevError). Route guards and shape checks that answer
  // "unavailable" without throwing are still visible this way.
  app.addHook('onResponse', async (request, reply) => {
    if (reply.statusCode < 500) return;
    request.log.warn({ method: request.method,
      route: request.routeOptions?.url ?? request.url,
      status: reply.statusCode,
      ...(request.negevError ? { err: request.negevError } : {}) },
    'Negev request failed');
  });
  // The cookie lives for the idle window and is re-issued while the device is
  // used. Accounts that keep per-device sessions also enforce the absolute
  // limit server-side (SESSION_MAX_MS).
  const sessionSeconds = Math.floor(SESSION_IDLE_MS / 1000);
  const perDeviceSessions = typeof accounts?.createSession === 'function' &&
    typeof accounts?.endSession === 'function';
  // Neither cookie names nor browser Secure attributes bind captured bytes to
  // a channel. Derive separate keys; never accept legacy shared-key ciphertext.
  const channelKey = (channel, site) => createHmac('sha256', sessionKey)
    .update(JSON.stringify(['negev/session/v1', channel, site])).digest();
  const primarySession = { key: channelKey('public', publicOrigin),
    ...(local ? { sessionName: 'session' } : {}),
    cookieName: secureCookies ? '__Host-negev' : 'negev-local-session',
    expiry: sessionSeconds,
    cookie: { path: '/', httpOnly: true, sameSite: 'strict', secure: secureCookies,
      maxAge: sessionSeconds } };
  await app.register(secureSession, local ? [primarySession,
    { key: channelKey('lan', localOrigin), sessionName: 'lanSession',
      cookieName: 'negev-lan-session', expiry: sessionSeconds,
      cookie: { path: '/', httpOnly: true, sameSite: 'strict',
        secure: false, maxAge: sessionSeconds } }] : primarySession);
  const isLocalChannel = request => local && request.headers.host === local.host;
  const sessionFor = (request) => isLocalChannel(request)
    ? request.lanSession : request.session;
  const peerRateKey = (request) => normalizeIP(request.ip, 64);
  const accountRateKey = (request) => {
    let userId;
    try { userId = sessionFor(request)?.get('userId'); }
    catch { /* An invalid session keeps the peer-level limit. */ }
    return Number.isSafeInteger(userId) && userId > 0
      ? `account:${userId}` : `peer:${peerRateKey(request)}`;
  };
  // A tunnel presents one peer IP for many users. Signed-in accounts get
  // separate route budgets. Login also uses account and bounded peer budgets.
  // Reject surplus automatic work before it consumes the ordinary route
  // allowance. Keep the existing account and peer limits for all admitted reads.
  const refreshStarts=new Map();
  app.addHook('onRequest',async(request,reply)=>{
    if(request.method!=='GET')return;
    const route=request.routeOptions.url;
    if(!['/api/catalogue/search','/api/catalogue/visible','/api/library',
        '/api/catalogue/:id','/api/catalogue/:id/extras'].includes(route))return;
    const account=accountRateKey(request);
    if(!account.startsWith('account:'))return;
    const automatic=request.headers['x-negev-refresh']==='1'||
      (route==='/api/library'||route==='/api/catalogue/search')&&request.query.live==='1';
    const key=account+route, time=now();
    const starts=(refreshStarts.get(key)??[]).filter(entry=>entry.time>time-60000);
    const background=starts.filter(entry=>entry.automatic);
    const limit=route==='/api/catalogue/:id'?60:20;
    if(automatic&&(background.length>=6||starts.length>=limit-4)){
      const oldest=background.length>=6?background[0]:starts[0];
      return reply.code(429).header('Cache-Control','no-store').header('X-Negev-Refresh','deferred')
        .header('Retry-After',String(Math.max(1,Math.ceil((oldest.time+60000-time)/1000))))
        .send({error:'Automatic refresh deferred'});
    }
    starts.push({time,automatic});
    if(refreshStarts.size>=4096&&!refreshStarts.has(key))refreshStarts.delete(refreshStarts.keys().next().value);
    refreshStarts.set(key,starts.slice(-limit));
  });
  await app.register(rateLimit, { global: false, keyGenerator: accountRateKey });
  // Every page, script and stylesheet in public/ is served; a new module needs
  // no registration here. index.html is read first so it anchors the revision.
  const publicDir = new URL('./public/', import.meta.url);
  const assetNames = (await readdir(publicDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(?:html|m?js|css)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  if (assetNames[0] !== 'index.html') throw new Error('public/index.html is missing');
  const pages = await Promise.all(assetNames.map((name) =>
    readFile(new URL(`./public/${name}`, import.meta.url), 'utf8')));
  const assets = new Map(assetNames.map((name, index) => [name, pages[index]]));
  const clientRevision = createHash('sha256')
    .update(pages.join('\0')).digest('hex');
  const assetBase = `/assets/${clientRevision}/`;
  // HTML parsing normalizes line endings before CSP hashing, including on
  // Windows checkouts. Hash and embed those same normalized bytes.
  const startupRecovery = assets.get('startup-recovery.js').replace(/\r\n?/g, '\n');
  const startupHash = createHash('sha256').update(startupRecovery).digest('base64');
  let entryPage = assets.get('index.html').replace('<meta charset="utf-8">',
    `<meta charset="utf-8">\n  <meta name="negev-client-revision" content="${clientRevision}">\n<script id="startup-recovery">${startupRecovery}</script>`);
  // Some proxies replace no-cache with a browser TTL. A new release must get
  // new URLs, including relative imports beneath the module entry point.
  for (const name of assetNames.filter(name => name !== 'index.html')) {
    entryPage = entryPage.replaceAll(`href="/${name}"`, `href="${assetBase}${name}"`)
      .replaceAll(`src="/${name}"`, `src="${assetBase}${name}"`);
  }
  assets.set('index.html', entryPage);
  const pageHeaders = { 'Content-Security-Policy': `default-src 'none'; script-src 'self' 'sha256-${startupHash}'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  // Static files hold no account data. Pages and scripts are revalidated on
  // every load (a 304 when unchanged); fonts are reused for a week.
  for (const name of assetNames) {
    const url = name === 'index.html' ? '/' : `/${name}`;
    const contentType = name === 'index.html' ? 'text/html; charset=utf-8'
      : name.endsWith('.css') ? 'text/css; charset=utf-8'
        : 'text/javascript; charset=utf-8';
    const asset=createStaticAsset(assets.get(name),{contentType,cacheControl:'no-cache',headers:pageHeaders});
    app.get(url,asset);
    if(name!=='index.html')app.get(assetBase+name,asset.withCacheControl('public, max-age=31536000, immutable'));
  }
  // The original README artwork is not needed by the page. Load/share it only on demand.
  let originalArt;
  app.get('/negev.png',async(request,reply)=>{
    originalArt??=readFile(new URL('./public/negev.png',import.meta.url))
      .then(body=>createStaticAsset(body,{contentType:'image/png',cacheControl:'no-cache',headers:pageHeaders}))
      .catch(error=>{originalArt=null;throw error;});
    return (await originalArt)(request,reply);
  });
  for (const name of ['favicon-32.png','apple-touch-icon.png','icon-192.png','icon-512.png']) {
    const icon = await readFile(new URL('./public/'+name, import.meta.url));
    app.get('/'+name, createStaticAsset(icon, {
      contentType:'image/png',cacheControl:'no-cache',headers:pageHeaders }));
  }
  const fontNames = (await readdir(new URL('./fonts/', publicDir), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(?:ttf|txt)$/.test(entry.name))
    .map((entry) => entry.name).sort();
  for (const name of fontNames) {
    const font = await readFile(new URL('./public/fonts/' + name, import.meta.url));
    app.get('/fonts/' + name, createStaticAsset(font, {
      contentType: name.endsWith('.ttf') ? 'font/ttf' : 'text/plain; charset=utf-8',
      cacheControl: 'public, max-age=604800', headers: pageHeaders }));
  }
  const requireOrigin = async (request, reply) => {
    if (!(request.headers.origin === publicOrigin && !isLocalChannel(request)) &&
        !(local && request.headers.origin === localOrigin &&
          request.headers.host === local.host)) {
      return reply.code(403).send({ error: 'Origin rejected' });
    }
  };
  const requireUser = async (request, reply) => {
    const session = sessionFor(request);
    const sessionId = session.get('sid');
    const user = accounts.getSessionUser({
      userId: session.get('userId'),
      version: session.get('version'),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    if (!user) return reply.code(401).send({ error: 'Sign in required' });
    const { sessionTouched: _touched, ...negevUser } = user;
    request.negevUser = negevUser;
  };
  // The UID route carries no title ID. Bind it only to identities observed in
  // server search results; the bound prevents unbounded process memory growth.
  const posterTitles = new Map();
  const currentUser = (request) => {
    const session = sessionFor(request);
    const sessionId = session.get('sid');
    return accounts.getSessionUser({ userId: session.get('userId'),
      version: session.get('version'),
      ...(sessionId === undefined ? {} : { sessionId }) });
  };
  const classifyTitleSafety = async (anidbId, {signal} = {}) => {
    if (!Number.isSafeInteger(anidbId) || anidbId < 1) return null;
    try {
      const dedicated=typeof readTitleClassification==='function';
      const classify=dedicated?readTitleClassification:readDisplayMetadata;
      signal?.throwIfAborted();
      let value = typeof classify === 'function'
        ? await classify({ anidbId, ...(signal?{signal}:{}) })
        : await loadDetail?.({ anidbId, page: 1, ...(signal?{signal}:{}) });
      signal?.throwIfAborted();
      if (!dedicated && typeof value?.restricted !== 'boolean' && typeof classify === 'function') {
        value = await loadDetail?.({ anidbId, page: 1, ...(signal?{signal}:{}) });
      }
      return typeof value?.restricted === 'boolean' ? !value.restricted : null;
    } catch { return null; }
  };
  const listingClassification = createClassificationGate({read:classifyTitleSafety,timeoutMs:classificationTimeoutMs});
  app.addHook('onClose',async()=>listingClassification.close());
  const filteredLibrarySafety = new Map();
  let filteredLibraryRead = 0;
  function filteredLibraryKey(request, user) {
    // Only voluntary filtering can reuse a recent classification. Account
    // restrictions always require a current positive answer from the classifier.
    const sessionToken = sessionFor(request).get('csrfToken');
    return user?.adultAllowed === true && typeof sessionToken === 'string'
      ? createHash('sha256').update(JSON.stringify([sessionToken, user.id, user.role])).digest('base64url')
      : null;
  }
  function useFilteredLibrarySafety(key, anidbId, safe, sequence, checkedMs) {
    const entryKey = `${key}:${anidbId}`;
    const prior = filteredLibrarySafety.get(entryKey);
    if (safe !== null && (!prior || prior.sequence < sequence)) {
      filteredLibrarySafety.delete(entryKey);
      filteredLibrarySafety.set(entryKey, { safe, sequence, checkedMs });
      if (filteredLibrarySafety.size > FILTERED_LIBRARY_SAFETY_MAX_ENTRIES) {
        filteredLibrarySafety.delete(filteredLibrarySafety.keys().next().value);
      }
      return safe;
    }
    // A late response must not overwrite or supersede a more recent result.
    return safe !== false && prior?.safe === true && checkedMs >= prior.checkedMs &&
      checkedMs - prior.checkedMs < FILTERED_LIBRARY_SAFETY_MAX_AGE_MS;
  }
  const titleAccess = async (request, anidbId, ownerId = null) => {
    let user = currentUser(request);
    if (!user) return 401;
    const owner = () => ownerId === null || ownerId === user.id ? user
      : accounts.getActiveUser?.({ userId: ownerId });
    const inactiveOwner = () => ownerId !== null && ownerId !== user.id &&
      typeof accounts.getActiveUser === 'function' && !owner();
    if (inactiveOwner()) return 403;
    let safe;
    if (user.adultAllowed !== true || owner()?.adultAllowed !== true) {
      safe = await classifyTitleSafety(anidbId);
    }
    user = currentUser(request);
    if (!user) return 401;
    if (inactiveOwner()) return 403;
    if (user.adultAllowed !== true || owner()?.adultAllowed !== true) {
      if (safe === undefined) safe = await classifyTitleSafety(anidbId);
      if (!currentUser(request)) return 401;
      if (!safe) return 403;
    }
    request.negevUser = user;
    request.negevAccessOwnerAllowed = owner()?.adultAllowed === true;
    return null;
  };
  const deniedPayload = (reply, status, error = null) => {
    const user = currentUser(reply.request);
    if (user) reply.header('X-Negev-Adult-Allowed', String(user.adultAllowed === true));
    else reply.removeHeader('X-Negev-Adult-Allowed');
    reply.code(status).header('Cache-Control', 'no-store')
      .type('application/json; charset=utf-8');
    return JSON.stringify({ error: error ?? (status === 401 ? 'Sign in required'
      : '18+ access is disabled or unverified') });
  };
  // Authorize again after provider awaits. History keeps cancellation identity
  // and pagination even when a title's metadata becomes inaccessible.
  app.addHook('onSend', async (request, reply, payload) => {
    if (!request.negevUser || request.routeOptions.url === '/api/logout' || request.routeOptions.url==='/api/account/password'&&reply.statusCode===204) return payload;
    let user = currentUser(request);
    if (!user) return reply.statusCode < 400 ? deniedPayload(reply, 401) : payload;
    reply.header('X-Negev-Adult-Allowed', String(user.adultAllowed === true));
    const route = request.routeOptions.url;
    // Router-normalized request targets must receive the matched route's policy.
    if (reply.statusCode >= 400 || !route?.startsWith('/api/')) return payload;
    if (route === '/api/session') {
      const data = JSON.parse(payload);
      return JSON.stringify({ ...data, user: { id: user.id, username: user.username,
        role: user.role, adultAllowed: user.adultAllowed } });
    }
    const deniedScope = () => {
      if (user.role !== 'admin' && (route.startsWith('/api/admin/') ||
          route === '/api/requests' && request.query.scope === 'all')) {
        return deniedPayload(reply, 403, 'Admin required');
      }
      if (route.startsWith('/api/requests/:id') && user.role !== 'admin') {
        const saved = readRequest(Number(request.params.id));
        if (!saved || saved.requesterId !== user.id) return deniedPayload(reply, 404, 'Request not found');
      }
      return null;
    };
    const initialScopeError = deniedScope();
    if (initialScopeError) return initialScopeError;
    if (!/^\/api\/(?:catalogue|library|airing|seasons|requests|request-groups|request-preparations|release-previews|admin\/review)/.test(route)) return payload;
    reply.header('Cache-Control', 'no-store');
    const releaseRoute = /\/(?:releases|release-choice|release-inspection)$/.test(route);
    let requiresAdultAccess = user.adultAllowed === true;
    let target = null, ownerId = null;
    if (releaseRoute) {
      target = request.adultReleaseRequest?.anidbId;
      ownerId = request.adultReleaseRequest?.requesterId;
    } else if (route.startsWith('/api/catalogue/posters/anidb/')) {
      target = Number(request.params.id);
    } else if (route === '/api/catalogue/posters/:uid') {
      let resolved;
      try { resolved = typeof readPosterTitle === 'function'
        ? await readPosterTitle({ uid: request.params.uid })
        : posterTitles.get(request.params.uid.toLowerCase()); } catch { /* Withhold unverified image. */ }
      target = typeof resolved === 'number' ? resolved : resolved?.anidbId;
    } else if (route.startsWith('/api/catalogue/:id')) {
      target = Number(request.params.id);
    } else if (/^\/api\/requests\/:id\/episodes\/.*$/.test(route)) {
      target = readRequest(Number(request.params.id))?.anidbId;
    }
    if (target !== null || releaseRoute) {
      const denied = await titleAccess(request, target, ownerId);
      if (denied) return deniedPayload(reply, denied);
      requiresAdultAccess = request.negevUser.adultAllowed === true;
    }
    const finalAccessError = () => {
      if (request.negevExtrasReadWithAdult === true && user.adultAllowed !== true) {
        return deniedPayload(reply, 403);
      }
      if (user.adultAllowed !== true && requiresAdultAccess) return deniedPayload(reply, 403);
      if (releaseRoute && ownerId !== null && ownerId !== user.id && typeof accounts.getActiveUser === 'function') {
        const currentOwner = accounts.getActiveUser({ userId: ownerId });
        if (!currentOwner || request.negevAccessOwnerAllowed && currentOwner.adultAllowed !== true)
          return deniedPayload(reply, 403);
      }
      return null;
    };
    let data;
    try { data = JSON.parse(payload); } catch {
      user = currentUser(request);
      if (!user) return deniedPayload(reply, 401);
      const scopeError = deniedScope();
      if (scopeError) return scopeError;
      const accessError = finalAccessError();
      if (accessError) return accessError;
      reply.header('X-Negev-Adult-Allowed', String(user.adultAllowed === true));
      return payload;
    }
    const safeHistory = (item) => {
      const keys = ['id', 'requesterId', 'requesterName', 'ownershipUncertain', 'state',
        'status', 'canCancel', 'monitorFuture', 'watchClosed', 'kind',
        'reason', 'createdMs', 'nowMs', 'updatedMs', 'scope',
        'attemptId', 'requestId', 'stage', 'observedMs'];
      return { ...Object.fromEntries(keys.filter(key => key in item)
        .map(key => [key, item[key]])),
      title: 'Title hidden by account permissions', englishTitle: null,
      metadataHidden: true,
      targetCount: item.episodeIds?.length ?? item.progress?.targetCount ?? 0,
      ...(item.progress ? { progress: { state: item.progress.state,
        targetCount: item.episodeIds?.length ?? item.progress?.targetCount ?? 0,
        publicAvailability: 'unverified',
        oneTimeAcquisitionComplete:item.progress.oneTimeAcquisitionComplete===true } } : {}) };
    };
    if (releaseRoute && currentUser(request)?.adultAllowed !== true) {
      data = restrictedReleaseView(data, request.adultReleaseRequest);
    }
    if (route === '/api/requests/:id' && request.method === 'GET') {
      const denied = await titleAccess(request, data.anidbId);
      if (denied === 401) return deniedPayload(reply, 401);
      if (denied) data = safeHistory(data);
      else if (currentUser(request)?.adultAllowed !== true) data = restrictedHistoryReleaseView(data);
      requiresAdultAccess = !denied && request.negevUser.adultAllowed === true;
    }
    const history = route === '/api/requests' || route === '/api/request-preparations' ||
      route === '/api/admin/review';
    const library = route === '/api/library';
    const listing = history || library || route === '/api/catalogue/visible' || route === '/api/airing' ||
      route === '/api/seasons' || route === '/api/catalogue/:id/related';
    const hideLibraryAdult = library && request.query.hideAdult === 'true';
    const listingUser = listing ? currentUser(request) : null;
    let classified = null, safetyKey = null, sequence = 0;
    if (listing && Array.isArray(data?.items) &&
        (hideLibraryAdult || listingUser?.adultAllowed !== true)) {
      // Complete every restricted projection even if permission briefly changes.
      // Queue and deadline are shared across list responses; unknown stays hidden.
      safetyKey = hideLibraryAdult ? filteredLibraryKey(request, listingUser) : null;
      sequence = safetyKey ? ++filteredLibraryRead : 0;
      classified = await Promise.all(data.items.map(async item=>({item,
        safe:await listingClassification.classify(item.anidbId,()=>Boolean(currentUser(request)))})));
      if (!currentUser(request)) return deniedPayload(reply, 401);
    }
    if (route === '/api/catalogue/search' && Array.isArray(data?.items)) {
      user = currentUser(request);
      if (!user) return deniedPayload(reply, 401);
      if (user.adultAllowed !== true) {
        const items = data.items.filter(item => item.adult !== true)
          .map(item => item.adult === false ? item : { anidbId: item.anidbId });
        data = { ...data, items, hidden: (data.hidden ?? 0) + data.items.length - items.length };
        requiresAdultAccess = false;
      } else {
        requiresAdultAccess = true;
      }
    }
    user = currentUser(request);
    if (!user) return deniedPayload(reply, 401);
    const scopeError = deniedScope();
    if (scopeError) return scopeError;
    if (classified && (hideLibraryAdult || user.adultAllowed !== true)) {
      const canReuse = safetyKey && safetyKey === filteredLibraryKey(request, user);
      const checkedMs = now();
      const items = classified.flatMap(({ item, safe }) => {
        const visible = canReuse
          ? useFilteredLibrarySafety(safetyKey, item.anidbId, safe, sequence, checkedMs)
          : safe === true;
        if (!visible) return history ? [safeHistory(item)] : [];
        return [history ? restrictedHistoryReleaseView(item) :
          library ? { ...item, adult: false } : item];
      });
      data = { ...data, items,
        ...(library && classified.some(({ safe }) => safe === null)
          ? { classificationStatus: 'partial' } : {}) };
      requiresAdultAccess = false;
    }
    // Filtering hidden titles earlier would disclose their names through matching.
    if (route === '/api/requests' && request.historyFilter && Array.isArray(data?.items)) {
      const match = row => matchesRequest(row, request.historyFilter);
      const items = data.items.filter(match);
      const limit = Number(request.query.limit ?? 20);
      const restricted = user.adultAllowed !== true;
      let before = data.nextBeforeId;
      // One bounded scan across scoped ledger pages. Only project visible
      // fields before matching, including for all subsequent pages.
      for (let page = 1; page < 8 && before && items.length < limit; page++) {
        const next = await listRequests({requesterId:user.id, beforeId:before, limit:50,
          view:request.query.view ?? 'all', scope:request.query.scope ?? 'mine'});
        const rows = restricted ? await Promise.all(next.items.map(async row =>
          await listingClassification.classify(row.anidbId,()=>Boolean(currentUser(request))) === true
            ? restrictedHistoryReleaseView(row) : safeHistory(row))) : next.items;
        user = currentUser(request);
        if (!user) return deniedPayload(reply,401);
        if (deniedScope() || restricted !== (user.adultAllowed !== true)) return deniedPayload(reply,403);
        if (next.nextBeforeId && next.nextBeforeId >= before) return deniedPayload(reply,503);
        before = next.nextBeforeId;
        for (const row of rows) {
          if (!match(row)) continue;
          items.push(row);
          if (items.length === limit) {
            if (row !== rows.at(-1)) before = row.id;
            break;
          }
        }
      }
      data = {...data, items, nextBeforeId: before};
    }
    const accessError = finalAccessError();
    if (accessError) return accessError;
    // A successfully opened detail establishes the same server-observed ID as
    // a search hit. Its neighboring routes can work after search memory expires.
    if (route === '/api/catalogue/:id' && data?.page === 1 && data.state === 'details' &&
        data.anidbId === Number(request.params.id) && typeof data.restricted === 'boolean' &&
        (data.restricted === false || user.adultAllowed === true)) {
      titleRegistry?.observe?.({ state: 'results', total: 1,
        items: [{ anidbId: data.anidbId, title: data.title }] });
    }
    reply.header('X-Negev-Adult-Allowed', String(user.adultAllowed === true));
    return JSON.stringify(data);
  });
  const requireCsrf = async (request, reply) => {
    if (!constantEqual(request.headers['x-negev-csrf'],
      sessionFor(request).get('csrfToken'))) {
      return reply.code(403).send({ error: 'Request token rejected' });
    }
  };
  const writeGuards = [requireOrigin, requireUser, requireCsrf];
  registerRequestGroupRoutes(app, {
    storyExtras, requireUser, writeGuards, currentUser, titleAccess, listingClassification,
  });
  const authRate = { max: 5, timeWindow: '1 minute', keyGenerator: peerRateKey };
  app.get('/health/live', async () => ({ status: 'ok' }));
  app.get('/api/client-revision', async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ revision: clientRevision }));
  if(operations){
    const artwork = { reads: 0, transientFailures: 0, missing: 0, probes: 0,
      unavailable503: 0, throttled429: 0, repeatedGets: 0 };
    // Bounded process-local sample. No per-user tracking or URLs in the admin response.
    const recentPosters = new Set();
    app.addHook('onResponse',async(req,reply)=>{
      const route=req.routeOptions.url;
      if (route?.startsWith('/api/catalogue/posters/') && ['GET','HEAD'].includes(req.method)) {
        artwork.reads++;
        if (reply.statusCode === 503) artwork.unavailable503++;
        if (reply.statusCode === 429) artwork.throttled429++;
        if (req.method === 'HEAD') artwork.probes++;
        else {
          const key = req.params.uid ?? req.params.id;
          if (typeof key === 'string' && key.length <= 36) {
            if (recentPosters.delete(key)) artwork.repeatedGets++;
            recentPosters.add(key);
            if (recentPosters.size > 2048) recentPosters.delete(recentPosters.values().next().value);
          }
        }
        if (reply.statusCode === 404) artwork.missing++;
        if (reply.statusCode >= 500 || reply.statusCode === 429) artwork.transientFailures++;
      }
      if (['GET','HEAD','OPTIONS'].includes(req.method) || !route?.startsWith('/api/')) return;
      const category=route.startsWith('/api/admin/')?'administration':route.includes('request')?'request':'account';
      const target=Number(req.params?.id??req.params?.attemptId??req.params?.userId);
      operations.record(category,route.slice(5),req.negevUser?.id??null,
        Number.isSafeInteger(target)?target:null,String(reply.statusCode));
    });
    app.get('/api/admin/events',{preHandler:requireUser},async(req,reply)=>{
      reply.header('Cache-Control','no-store');
      if(req.negevUser.role!=='admin')return reply.code(403).send({error:'Admin required'});
      const c=req.query.category;
      if(c!==undefined&&!['account','request','administration','acquisition','configuration','storage'].includes(c))
        return reply.code(400).send({error:'Invalid category'});
      const cursor=req.query.before;
      if(cursor!==undefined&&(typeof cursor!=='string'||!/^\d+$/.test(cursor)||!Number.isSafeInteger(+cursor)||+cursor<1))
        return reply.code(400).send({error:'Invalid event page'});
      const events=operations.events(c,cursor?+cursor:null);
      const end=events.at(-1)?.id;
      return {events, artworkSinceStart: {...artwork, queues: artworkPressure?.()}, next:events.length===100&&operations.events(c,end).length?end:null};
    });
  }
  registerAdminRoutes(app, { requireUser, currentUser, writeGuards, allowedBody,
    safeImportReasons, accounts, readImportActivity, listOperationalReview,
    reviewOperationalItem, reviewHeldRequest, deleteAccount, now });
  // Public: sets a new password from an admin's one-time reset link.
  app.post('/api/password-reset', { preHandler: requireOrigin,
    config: { rateLimit: authRate } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    if (!allowedBody(body, ['code', 'password']) ||
        !['code', 'password'].every((key) => Object.hasOwn(body, key))) {
      return reply.code(400).send({ error: 'Use the password reset form.' });
    }
    const code = typeof body.code === 'string' ? body.code.trim().toLowerCase() : body.code;
    const invalid = invitedAccountValidation({ code, username: 'placeholder', password: body.password });
    if (invalid) {
      return reply.code(400).send(invalid.field === 'code'
        ? { field: 'code', error: 'This reset link is incomplete. Open the full link from the owner.' }
        : invalid);
    }
    if (typeof accounts.resetPassword !== 'function') {
      return reply.code(503).send({ error: 'Password resets unavailable' });
    }
    const result = await accounts.resetPassword({ code, password: body.password });
    if (result.state === 'held' && result.reason === 'authentication_busy') {
      return reply.header('Retry-After', '1').code(503)
        .send({ error: 'Authentication busy; retry shortly' });
    }
    if (result.state !== 'reset') {
      return reply.code(409).send({ field: 'code',
        error: 'This reset link is invalid, expired or already used. Ask the owner for a new one.' });
    }
    return { state: 'reset', username: result.username };
  });
  app.post('/api/register', { preHandler: requireOrigin,
    config: { rateLimit: authRate } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    if (!allowedBody(body, ['code', 'username', 'password']) ||
        !['code', 'username', 'password'].every((key) => Object.hasOwn(body, key))) {
      return reply.code(400).send({ error: 'Enter an invitation code, username and password using the registration form.' });
    }
    const normalized = { ...body,
      code: typeof body.code === 'string' ? body.code.trim().toLowerCase() : body.code,
      username: typeof body.username === 'string' ? body.username.trim() : body.username };
    const invalid = invitedAccountValidation(normalized);
    if (invalid) return reply.code(400).send(invalid);
    let user;
    try { user = await accounts.registerInvite(normalized); }
    catch (error) { if (error instanceof TypeError) return reply.code(400).send({ error: 'Registration could not be completed. Check the fields and retry.' }); throw error; }
    if (user.state === 'held' && user.reason === 'authentication_busy') {
      return reply.header('Retry-After', '1').code(503)
        .send({ error: 'Authentication busy; retry shortly' });
    }
    if (user.state === 'held') return reply.code(409).send(user.reason === 'username_unavailable'
      ? { field: 'username', error: 'That username is unavailable. Choose another; your invitation has not been used.' }
      : { field: 'code', error: 'This invitation is invalid, expired or already used. Ask the owner for a new invitation.' });
    return reply.code(201).send({ user: { id: user.id, username: user.username, role: user.role } });
  });
  // Use the supplied username only as an abuse bucket, never as identity.
  // The socket peer remains bounded; forwarded headers are not trusted.
  const loginAccountLimit = app.createRateLimit({max:5,timeWindow:'1 minute',
    keyGenerator: request => {
      const name=request.body?.username;
      return 'login:'+createHash('sha256').update(typeof name==='string' && /^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(name) ? name.toLowerCase() : 'invalid').digest('hex');
    }});
  const limitLoginAccount = async (request,reply) => {
    const limit=await loginAccountLimit(request);
    if(limit.isExceeded)return reply.header('Cache-Control','no-store').header('Retry-After',String(limit.ttlInSeconds)).code(429).send({error:'Too many login attempts. Try again shortly.'});
  };
  app.post('/api/login', { preHandler: [requireOrigin,limitLoginAccount],
    config: { rateLimit: {...authRate,max:100} } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    if (!allowedBody(body, ['username', 'password']) ||
        typeof body.username !== 'string' || typeof body.password !== 'string') {
      return reply.code(400).send({ error: 'Invalid login' });
    }
    const user = await accounts.authenticate(body);
    if (user?.state === 'busy') {
      return reply.header('Retry-After', '1').code(503)
        .send({ error: 'Authentication busy; retry shortly' });
    }
    if (!user) return reply.code(401).send({ error: 'Invalid login' });
    const session = sessionFor(request);
    const previousSessionId = session.get('sid');
    if (perDeviceSessions && previousSessionId !== undefined) {
      accounts.endSession({ sessionId: previousSessionId });
    }
    session.regenerate();
    session.set('userId', user.id);
    session.set('version', user.sessionVersion);
    if (perDeviceSessions) {
      session.set('sid', accounts.createSession({ userId: user.id }).sessionId);
      session.set('renewedMs', now());
    }
    session.set('csrfToken', randomBytes(32).toString('hex'));
    return { user: { id: user.id, username: user.username, role: user.role,
      adultAllowed: user.adultAllowed } };
  });
  app.get('/api/session', { preHandler: requireUser }, (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = currentUser(request);
    if (!user) return reply.code(401).send({ error: 'Sign in required' });
    const { id, username, role, adultAllowed } = user;
    const reportedState = getAcquisitionStatus()?.state;
    const acquisitionState = ['disabled', 'setup_required', 'waiting', 'waiting_with_review',
      'running', 'reconciling', 'reconciliation_held',
      'reconciliation_failed', 'stopping', 'stopped']
      .includes(reportedState) ? reportedState : 'unknown';
    // Renew only on this synchronous read. A slow provider response must
    // never send a cookie for a device that has since signed back in.
    const session = sessionFor(request);
    const renewedMs = session.get('renewedMs');
    const at = now();
    if (session.get('sid') !== undefined &&
        (!Number.isSafeInteger(renewedMs) || at - renewedMs >= SESSION_TOUCH_MS)) {
      session.set('renewedMs', at);
    }
    return { user: { id, username, role, adultAllowed },
      csrfToken: session.get('csrfToken'),
      capabilities: { releaseSearch: Boolean(releaseSelection),
      detailLoad: typeof hydrateTitle === 'function',
      availabilityChecks: publicAvailabilityConfigured,
      acquisitionState,
      ...(playbackUrl ? { plexWebUrl: playbackUrl } : {}),
      ...(typeof startTitleCheck === 'function' &&
        typeof getTitleCheck === 'function' ? { titleChecks: true } : {}) } };
  });
  app.get('/api/library', { preHandler: requireUser,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const raw = request.query.afterAnidbId;
    const {sort='id', filter='all'}=request.query;
    if (!['id','alpha','recent'].includes(sort) || !['all','complete','partial','airing','film','series','ova','ona'].includes(filter) ||
        Object.keys(request.query).some(key=>!['afterAnidbId','hideAdult','sort','filter','live'].includes(key)) ||
        request.query.live !== undefined && request.query.live !== '1' ||
        request.query.hideAdult !== undefined && request.query.hideAdult !== 'true' ||
        raw !== undefined && (typeof raw !== 'string' ||
          !/^(0|[1-9]\d*)$/.test(raw))) {
      return reply.code(400).send({ error: 'Invalid library page' });
    }
    const afterAnidbId = raw === undefined ? 0 : Number(raw);
    if (!Number.isSafeInteger(afterAnidbId) || afterAnidbId < 0) {
      return reply.code(400).send({ error: 'Invalid library page' });
    }
    if (typeof listLibraryTitles !== 'function') {
      return reply.code(503).send({ error: 'Library browse unavailable' });
    }
    let page;
    try { page = await listLibraryTitles({ afterAnidbId, limit: 20, ...(request.query.live ? {live:true} : {}), ...(sort!=='id'||filter!=='all'?{sort,filter}:{}) }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Library browse unavailable' }); }
    if (page?.state !== 'current_proofs' || !Array.isArray(page.items) ||
        page.items.length > 20 ||
        page.items.some((item, index) =>
          !Number.isSafeInteger(item?.anidbId) ||
          item.anidbId<1 || item.anidbId===afterAnidbId ||
          page.items.slice(0,index).some(row=>row.anidbId===item.anidbId) ||
          sort==='id' && item.anidbId <= (index ? page.items[index - 1].anidbId : afterAnidbId) ||
          typeof item.title !== 'string' || !item.title.trim() ||
          item.title.length > 500 ||
          item.englishTitle != null &&
            (typeof item.englishTitle !== 'string' ||
              item.englishTitle.length > 500) ||
          !Number.isSafeInteger(item.verifiedEpisodeCount) ||
          item.verifiedEpisodeCount < 1 || item.verifiedEpisodeCount > 10_000 ||
          item.chineseProduction !== undefined &&
            typeof item.chineseProduction !== 'boolean' ||
          !Number.isSafeInteger(item.lastVerifiedMs) ||
          item.lastVerifiedMs < 0 || item.lastVerifiedMs > now()) ||
        page.nextAfterAnidbId !== null &&
          (!Number.isSafeInteger(page.nextAfterAnidbId) ||
            page.nextAfterAnidbId !== page.items.at(-1)?.anidbId)) {
      return reply.code(503).send({ error: 'Library browse unavailable' });
    }
    return { state: 'current_proofs', items: page.items.map((item) => ({
      anidbId: item.anidbId, title: item.title,
      englishTitle: item.englishTitle ?? null,
      verifiedEpisodeCount: item.verifiedEpisodeCount,
      ...(validRegularCoverage(item.regularCoverage)?{regularCoverage:item.regularCoverage}:{}),
      ...(Number.isSafeInteger(item.addedMs)?{addedMs:item.addedMs}:{}),
      lastVerifiedMs: item.lastVerifiedMs,
      chineseProduction: item.chineseProduction === true,
    })), nextAfterAnidbId: page.nextAfterAnidbId };
  });
  app.get('/api/airing', { preHandler: requireUser,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (Object.keys(request.query).length ||
        typeof listAiringSchedule !== 'function') {
      return reply.code(503).send({ error: 'Airing schedule unavailable' });
    }
    let airingPreference;
    try {
      airingPreference = await accounts.getAiringPreferences?.({ userId: request.negevUser.id });
    } catch (error) {
      request.log.warn({ err: error }, 'Airing preferences unavailable while reading weekly schedule');
    }
    let schedule;
    try { schedule = await listAiringSchedule({ requesterId:request.negevUser.id,airingPreference:
      airingPreference ?? { mode: 'all', trackedAnidbIds: [] } }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Airing schedule unavailable' }); }
    const scheduleProblem = airingScheduleProblem(schedule, now());
    if (scheduleProblem) {
      request.negevError = new ShapeError('listAiringSchedule', scheduleProblem);
      return reply.code(503).send({ error: 'Airing schedule unavailable' });
    }
    return { state: schedule.state, week: schedule.week,
      ...(!airingPreference ? { preferencesUnavailable: true } : {}),
      checkedMs: schedule.checkedMs,
      items: schedule.items.filter((item) =>
        request.negevUser.adultAllowed || !item.adult).map((item) => ({ anidbId: item.anidbId,
        title: item.title, ...(item.englishTitle ? { englishTitle: item.englishTitle } : {}), scheduledDate: item.scheduledDate,
        episodeNumber: item.episodeNumber, adult: item.adult,
        ...(item.requested?{requested:true}:{}),...(item.playable?{playable:true}:{}),
        chineseProduction: item.chineseProduction === true,
        libraryPresence: item.libraryPresence })) };
  });
  app.get('/api/airing/preferences', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (Object.keys(request.query).length ||
        typeof accounts.getAiringPreferences !== 'function') {
      return reply.code(503).send({ error: 'Airing preferences unavailable' });
    }
    return accounts.getAiringPreferences({ userId: request.negevUser.id }) ??
      reply.code(404).send({ error: 'Account unavailable' });
  });
  // Older full-list clients cannot safely express an independent intent.
  app.put('/api/airing/preferences', { preHandler: writeGuards }, async (request, reply) =>
    reply.header('Cache-Control', 'no-store').code(409).send({
      error: 'Refresh this page before changing Airing preferences.' }));
  app.patch('/api/airing/preferences', { preHandler: writeGuards,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    const modeAction = body?.action === 'mode';
    if (Object.keys(request.query).length ||
        !allowedBody(body, modeAction ? ['action', 'mode'] : ['action', 'anidbId']) ||
        !['mode', 'track', 'untrack'].includes(body.action) ||
        (modeAction ? !['library', 'all', 'custom'].includes(body.mode) :
          !Number.isSafeInteger(body.anidbId) || body.anidbId < 1 ||
          body.anidbId > 2_147_483_647) ||
        typeof accounts.changeAiringPreferences !== 'function') {
      return reply.code(400).send({ error: 'Invalid Airing preference change' });
    }
    if (body.action === 'track' &&
        !(await confirmKnownTitle({ anidbId: body.anidbId }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    const user = currentUser(request);
    if (!user) return reply.code(401).send({ error: 'Sign in again to change tracking.' });
    const result = accounts.changeAiringPreferences({ userId: user.id,
      sessionVersion: user.sessionVersion, ...body });
    if (!result) return reply.code(401).send({ error: 'Sign in again to change tracking.' });
    if (result.state === 'held') return reply.code(400).send({
      error: 'You can track up to 200 titles. Stop tracking a title before adding another.' });
    return result;
  });
  app.get('/api/seasons', { preHandler: requireUser,
    config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = request.query;
    if (Object.keys(query).some((key) => !['year', 'season', 'after', 'kind', 'tag', 'status', 'sort', 'revision'].includes(key)) ||
        query.revision !== undefined && (typeof query.revision !== 'string' || !/^[0-9a-f]{64}$/.test(query.revision)) ||
        typeof query.year !== 'string' || !/^(0|\d{4})$/.test(query.year) ||
        typeof query.season !== 'string' ||
        !['ALL', 'WINTER', 'SPRING', 'SUMMER', 'FALL'].includes(query.season) ||
        !['all', 'series', 'movies'].includes(query.kind ?? 'all') ||
        !['all', 'ongoing', 'released'].includes(query.status ?? 'all') ||
        !['newest', 'oldest', 'title_asc', 'title_desc', 'next_episode',
          'score_desc', 'popular_desc'].includes(query.sort ?? 'newest') ||
        (query.tag !== undefined && (typeof query.tag !== 'string' ||
          query.tag.length > 200 || query.tag.split(',').length > 5 ||
          query.tag.split(',').some((tag) =>
            !/^[a-z0-9][a-z0-9 -]{0,39}$/i.test(tag)))) ||
        query.after !== undefined && (typeof query.after !== 'string' ||
          !/^(0|[1-9]\d*)$/.test(query.after))) {
      return reply.code(400).send({ error: 'Invalid season page' });
    }
    const year = Number(query.year);
    const after = Number(query.after ?? '0');
    if (year !== 0 && (year < 1900 || year > 2100) || !Number.isSafeInteger(after) ||
        after > 100_000) return reply.code(400).send({ error: 'Invalid season page' });
    if (typeof listSeasonalTitles !== 'function') {
      return reply.code(503).send({ error: 'Seasonal browse unavailable' });
    }
    const pageLimit = query.status === 'ongoing' ? 12 : 18;
    let page, airingPreference;
    try {
      if (query.status === 'ongoing') airingPreference = accounts.getAiringPreferences({ userId: request.negevUser.id });
      page = await listSeasonalTitles({ year, season: query.season,
      after, limit: pageLimit, kind: query.kind ?? 'all', tag: query.tag ?? '',
      status: query.status ?? 'all', sort: query.sort ?? 'newest',
      ...(query.revision ? {revision:query.revision} : {}),
      ...(airingPreference ? { airingPreference } : {}) }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Seasonal browse unavailable' }); }
    if (page?.state === 'unavailable') return { state: 'unavailable' };
    if (page?.state === 'changed') return { state: 'changed' };
    const pageProblem = seasonPageProblem(page,
      { year, season: query.season, after, pageLimit });
    if (pageProblem) {
      request.negevError = new ShapeError('listSeasonalTitles', pageProblem);
      return reply.code(503).send({ error: 'Seasonal browse unavailable' });
    }
    return { state: page.state, year, season: query.season,
      ...(airingPreference ? { airingMode: airingPreference.mode } : {}),
      sourceDate: page.sourceDate, availableTags: page.availableTags,
      total: page.total,
      ...(page.catalogueRevision ? {catalogueRevision:page.catalogueRevision} : {}),
      ...(page.availableYears ? {availableYears:page.availableYears} : {}),
      ...(page.orderState ? { orderState: page.orderState } : {}),
      ...(page.scorePending ? { scorePending: true } : {}),
      items: page.items.filter((item) =>
        request.negevUser.adultAllowed || !item.adult).map((item) => ({
        anidbId: item.anidbId, title: item.title, type: item.type,
        ...(item.englishTitle ? { englishTitle: item.englishTitle } : {}),
        releaseStatus: item.releaseStatus, adult: item.adult,
        ...(item.year===undefined?{}:{year:item.year}),...(item.season===undefined?{}:{season:item.season}),
        chineseProduction: item.chineseProduction === true,
        ...(item.rating === undefined ? {} : { rating: item.rating }),
        ...(item.libraryPresence === undefined ? {} :
          { libraryPresence: item.libraryPresence }) })),
      nextAfter: page.nextAfter };
  });
  app.get('/api/catalogue/:id/play/:episode',{preHandler:requireUser},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const anidbId=Number(req.params.id),episodeId=Number(req.params.episode);
    if(![anidbId,episodeId].every(n=>Number.isSafeInteger(n)&&n>0))return reply.code(400).send({error:'Invalid episode'});
    const denied=await titleAccess(req,anidbId);
    if(denied)return reply.code(denied).send({error:'Title unavailable'});
    const data=await playbackEntries?.({anidbId,episodeId});
    if(!data)return reply.code(404).send({error:'No current direct Plex link. Refresh this title.'});
    for (const id of new Set(data.sourceTitles ?? [])) {
      const status = await titleAccess(req,id);
      if (status) return reply.code(status).send({error:'Title unavailable'});
    }
    return {...(data.labels ? {labels:data.labels,grouped:data.grouped} : {}),destinations:data.entries.map(keys=>keys.map(key=>
      (playbackUrl??'https://app.plex.tv/desktop/')+'#!/server/'+data.server+'/details?key=%2Flibrary%2Fmetadata%2F'+key))};
  });
  app.get('/api/catalogue/search', { preHandler: requireUser,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (typeof searchTitles !== 'function' || typeof titleRegistry?.observe !== 'function') {
      return reply.code(503).send({ error: 'Catalogue unavailable' });
    }
    const { q, page: rawPage } = request.query;
    const page = rawPage === undefined ? 1 : Number(rawPage);
    if (Object.keys(request.query).some((key) => !['q', 'page','library','live'].includes(key)) ||
        request.query.live!==undefined && (request.query.live!=='1'||request.query.library!=='1') ||
        (request.query.library!==undefined&&request.query.library!=='1') ||
        typeof q !== 'string' || q.trim().length < 1 || q.trim().length > 120 || /[\x00-\x1f\x7f]/.test(q) ||
        !Number.isSafeInteger(page) || page < 1 || page > 1000) {
      return reply.code(400).send({ error: 'Invalid search' });
    }
    const result = await searchTitles({ query: q.trim(), page,...(request.query.live?{live:true}:{}),...(request.query.library?{libraryOnly:true}:{}) });
    if (result.state !== 'results' || !titleRegistry.observe(result)) {
      return reply.code(503).send({ error: 'Catalogue unavailable' });
    }
    for (const item of result.items ?? []) {
      if (!Number.isSafeInteger(item.anidbId) || item.anidbId < 1 ||
          typeof item.posterUid !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.posterUid)) continue;
      const uid = item.posterUid.toLowerCase();
      // A reused UID with contradictory title evidence is no longer proof.
      if (posterTitles.has(uid) && posterTitles.get(uid) !== item.anidbId) posterTitles.set(uid, null);
      else posterTitles.set(uid, item.anidbId);
      if (posterTitles.size > 10_000) posterTitles.delete(posterTitles.keys().next().value);
    }
    // Unknown titles expose only IDs until the display route verifies access.
    // `hidden` keeps the page count honest: shown plus hidden still adds up
    // to `total`, so the browser pager can finish (search-pages.mjs).
    if (!request.negevUser.adultAllowed && Array.isArray(result.items)) {
      const items = result.items.filter((item) => item?.adult !== true)
        .map((item) => item?.adult === false ? item : { anidbId: item.anidbId });
      return { ...result, items, hidden: result.items.length - items.length };
    }
    return result;
  });
  app.get('/api/catalogue/posters/:uid', { preHandler: requireUser,
    config: { rateLimit: { max: 180, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (typeof readPoster !== 'function' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.params.uid)) {
      return reply.code(404).send();
    }
    const result = await readPoster({ uid: request.params.uid });
    if (result?.state === 'temporary') return reply.header('Retry-After', '3').code(503).send();
    if (result?.state !== 'image' ||
        !['image/jpeg', 'image/png', 'image/webp'].includes(result.type) ||
        !Buffer.isBuffer(result.bytes) || result.bytes.length > 2_000_000) {
      return reply.code(404).send();
    }
    reply.header('Cache-Control', 'private, max-age=3600');
    reply.type(result.type);
    return result.bytes;
  });
  app.get('/api/catalogue/posters/anidb/:id', { preHandler: requireUser,
    config: { rateLimit: { max: 180, timeWindow: '1 minute' } } }, async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647 ||
        typeof readCataloguePoster !== 'function' ||
        !(await confirmKnownTitle({ anidbId: id }))) return reply.code(404).send();
    const result = await readCataloguePoster({ anidbId: id });
    if (result?.state === 'unavailable' && result.retryable === true) {
      reply.header('Cache-Control', 'no-store');
      reply.header('Retry-After', String(Math.max(1, Math.ceil(
        ((catalogueRetryAt(result) ?? now() + 15_000) - now()) / 1000))));
      return reply.code(503).send();
    }
    if (result?.state !== 'image' || result.type !== 'image/jpeg' ||
        !Buffer.isBuffer(result.bytes) || result.bytes.length > 2_000_000) {
      return reply.code(404).send();
    }
    reply.header('Cache-Control', 'private, max-age=3600');
    reply.type('image/jpeg');
    return result.bytes;
  });
  // Card reads use the same final session and restricted listing projection as
  // Discover. They never enqueue a Plex check or open a catalogue provider.
  app.get('/api/catalogue/visible', { preHandler: requireUser,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const { ids, view, weekly } = request.query;
    if (typeof ids !== 'string' || ids.length > 263 ||
        !['discover','airing','title'].includes(view) ||
        (weekly!==undefined && (view!=='airing'||typeof weekly!=='string'||weekly.length>1007)) ||
        Object.keys(request.query).length !== (weekly===undefined?2:3)) {
      return reply.code(400).send({error:'Invalid visible titles'});
    }
    const list = ids.split(',');
    if (list.length > 24 || new Set(list).size !== list.length ||
        list.some(id => !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647)) {
      return reply.code(400).send({error:'Invalid visible titles'});
    }
    if (!readVisiblePresence) return reply.code(503).send({error:'Availability unavailable'});
    const wanted=weekly?.split(',')??[];
    if(wanted.length>48 || wanted.some(pair=>!/^([1-9]\d{0,9})\.[1-9]\d{0,8}$/.test(pair) ||
        !list.includes(pair.split('.')[0])))return reply.code(400).send({error:'Invalid weekly coordinates'});
    return { items: list.map(id => readVisiblePresence(Number(id), view,
      weekly===undefined?undefined:new Set(wanted.filter(pair=>pair.startsWith(id+'.')).map(pair=>Number(pair.split('.')[1]))))) };
  });
  app.get('/api/catalogue/:id/presence', { preHandler: requireUser,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const anidbId = Number(request.params.id);
    if (!Number.isSafeInteger(anidbId) || anidbId < 1 || anidbId > 2_147_483_647 ||
        Object.keys(request.query).length > 0) return reply.code(400).send({ error: 'Invalid AniDB ID' });
    const denied = await titleAccess(request, anidbId);
    if (denied) return deniedPayload(reply, denied);
    if (typeof readCataloguePresence !== 'function') return reply.code(503).send({ error: 'Availability unavailable' });
    return readCataloguePresence(anidbId);
  });
  app.get('/api/catalogue/:id/display', { preHandler: requireUser,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const anidbId = Number(request.params.id);
    if (!Number.isSafeInteger(anidbId) || anidbId < 1 ||
        anidbId > 2_147_483_647 || Object.keys(request.query).length) {
      return reply.code(400).send({ error: 'Invalid AniDB ID' });
    }
    if (!(await confirmKnownTitle({ anidbId }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    if (typeof readDisplayMetadata !== 'function') {
      return reply.code(503).send({ error: 'Display details unavailable' });
    }
    const display = await readDisplayMetadata({ anidbId });
    if (display?.state !== 'display' || display.anidbId !== anidbId ||
        typeof display.restricted !== 'boolean' ||
        typeof display.title !== 'string' || !display.title.trim() ||
        display.title.length > 500 ||
        ![display.englishTitle, display.type, display.description].every((value) =>
          value === null || typeof value === 'string') ||
        display.englishTitle?.length > 500 || display.type?.length > 80 ||
        display.description?.length > 4_000 ||
        display.startYear !== null &&
          (!Number.isSafeInteger(display.startYear) ||
            display.startYear < 1800 || display.startYear > 2200) ||
        ![display.startDate, display.endDate].every((value) =>
          value === null || typeof value === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(value)) ||
        display.episodeCount !== null &&
          (!Number.isSafeInteger(display.episodeCount) ||
            display.episodeCount < 0 || display.episodeCount > 10_000) ||
        [display.season, display.releaseStatus, display.studio].some((value) =>
          value !== undefined && value !== null &&
          (typeof value !== 'string' || value.length > 100)) ||
        display.durationMinutes !== undefined && display.durationMinutes !== null &&
          (!Number.isSafeInteger(display.durationMinutes) ||
            display.durationMinutes < 1 || display.durationMinutes > 1_440) ||
        !Array.isArray(display.tags) || display.tags.length > 8 ||
        display.tags.some((tag) => typeof tag !== 'string' || tag.length > 80)) {
      return reply.code(503).send({ error: 'Display details unavailable' });
    }
    if (!request.negevUser.adultAllowed && display.restricted) {
      return reply.code(403).send({ error: '18+ access is disabled for this account' });
    }
    return display;
  });
  app.get('/api/catalogue/:id', { preHandler: requireUser,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (typeof loadDetail !== 'function') return reply.code(503).send({ error: 'Catalogue unavailable' });
    const id = Number(request.params.id);
    const rawPage = request.query.page;
    const page = rawPage === undefined ? 1 : Number(rawPage);
    if (!Number.isSafeInteger(id) || id <= 0 ||
        Object.keys(request.query).some((key) => key !== 'page') ||
        !Number.isSafeInteger(page) || page < 1 || page > 1000) {
      return reply.code(400).send({ error: 'Invalid AniDB ID or page' });
    }
    const [result] = await Promise.all([
      loadDetail({ anidbId: id, page }),
      ownershipGate ? Promise.resolve().then(() =>
        ownershipGate.refresh({ force: false })).catch(() => null) : null,
    ]);
    const requestsOpen = acquisitionAllowedAnidbIds === null ||
      acquisitionAllowedAnidbIds.includes(id);
    const ownershipOpen = !ownershipGate ||
      ownershipGate.status(id) === 'eligible';
    const activeWatchRequestId = findActiveWatch({
      requesterId: request.negevUser.id, anidbId: id });
    const manualPause = allManuallyPaused(id);
    const futureEpisodesPaused = manualPause || activeWatchRequestId === null && findOtherPausedWatch({requesterId:request.negevUser.id,anidbId:id,restricted:result.restricted});
    const futureEpisodesMonitored = !manualPause && (activeWatchRequestId !== null ||
      findOtherActiveWatch({ requesterId: request.negevUser.id, anidbId: id }));
    if (result.state === 'detail_pending') return { state: 'detail_pending',
      anidbId: id, requestable: false,
      activeWatchRequestId, futureEpisodesMonitored, futureEpisodesPaused, ...(manualPause ? {manualPause:true} : {}),
      requestsOpen: requestsOpen && ownershipOpen };
    if (result.state !== 'details') return reply.code(503).send({ error: 'Catalogue unavailable' });
    if (!request.negevUser.adultAllowed && result.restricted !== false) {
      return reply.code(403).send({ error: '18+ access is disabled for this account' });
    }
    const memberships = Array.isArray(result.episodes) &&
      memberRequests?.(request.negevUser.id, id, result.episodes);
    return { ...result, ...(memberships?.size ? {episodes:result.episodes.map(ep=>
      memberships.has(ep.id) ? {...ep,existingRequest:memberships.get(ep.id)} : ep)} : {}),
      requestable: false, activeWatchRequestId,
      futureEpisodesMonitored, futureEpisodesPaused, ...(manualPause ? {manualPause:true} : {}),
      requestsOpen: requestsOpen && ownershipOpen };
  });
  app.get('/api/catalogue/:id/related', { preHandler: requireUser,
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1 ||
        Object.keys(request.query).length !== 0) {
      return reply.code(400).send({ error: 'Invalid AniDB ID' });
    }
    if (typeof titleRegistry?.observe !== 'function' ||
        !(await confirmKnownTitle({ anidbId: id }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    if (typeof loadRelatedTitles !== 'function') {
      return reply.code(503).send({ error: 'Related titles unavailable' });
    }
    const result = await loadRelatedTitles({ anidbId: id });
    if (result?.state !== 'related_titles' || result.anidbId !== id ||
        result.completeness !== 'unproven' || !Array.isArray(result.items) ||
        result.items.length > 50 || result.items.some((item) =>
          !Number.isSafeInteger(item?.anidbId) || item.anidbId < 1 ||
          typeof item.title !== 'string' || !item.title.trim() ||
          typeof item.relation !== 'string' || !item.relation)) {
      return reply.code(503).send({ error: 'Related titles unavailable' });
    }
    if (!titleRegistry.observe({ state: 'results', total: result.items.length,
          items: result.items.map((item) => ({ anidbId: item.anidbId,
            title: item.title })) })) {
      return reply.code(503).send({ error: 'Related titles unavailable' });
    }
    return result;
  });
  // A searched title can be checked without a Negev request. This is vital
  // for a file imported manually through Shoko; only positive public proof
  // becomes Available and no identifier or path from the observer is exposed.
  const optionalWorkAuthorization = async (request, anidbId) => {
    const initiatingUser = currentUser(request);
    const userId = initiatingUser?.id;
    const adultAllowed = initiatingUser?.adultAllowed === true;
    const denied = initiatingUser ? await titleAccess(request, anidbId) : 401;
    const requiresAdultAccess = adultAllowed || request.negevAccessOwnerAllowed === true;
    let status = denied || (!initiatingUser ? 401 : null);
    const authorizeCommit = () => {
      const user = currentUser(request);
      status = status || (!user || user.id !== userId ? 401
        : requiresAdultAccess && user.adultAllowed !== true ? 403 : null);
      return status ? { state: 'held', reason: 'account_access_changed' } : null;
    };
    return { authorizeCommit, status: () => status };
  };
  const publicAvailability = async (request, reply, target) => {
    const authorization = await optionalWorkAuthorization(request, target.anidbId);
    const { authorizeCommit } = authorization;
    if (authorizeCommit()) return deniedPayload(reply, authorization.status());
    if (typeof observePublicTarget !== 'function') {
      return { state: 'unknown', reason: 'observer_not_configured' };
    }
    let result;
    let reason = 'evidence_incomplete';
    try {
      result = request.negevUser.role === 'admin'
        ? await observePublicTarget(target, { authorizeCommit })
        : readCachedPublicTarget?.(target);
    }
    catch { reason = 'observer_unavailable'; }
    if (authorizeCommit()) return deniedPayload(reply, authorization.status());
    return result?.state === 'available' ? { state: 'available',
      ...(result.presentation === 'alternate_card'
        ? { presentation: 'alternate_card' } : {}) } : { state: 'unknown', reason };
  };
  app.post('/api/catalogue/:id/title-check', { preHandler: writeGuards,
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.negevUser.role !== 'admin') return reply.code(403).send({error:'Admin required'});
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1 ||
        Object.keys(request.query).length !== 0 ||
        !allowedBody(request.body, ['force']) ||
        (request.body.force !== undefined && typeof request.body.force !== 'boolean')) {
      return reply.code(400).send({ error: 'Invalid title check' });
    }
    if (!(await confirmKnownTitle({ anidbId: id }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    if (typeof startTitleCheck !== 'function') {
      return reply.code(503).send({ error: 'Title checks unavailable' });
    }
    const authorization = await optionalWorkAuthorization(request, id);
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    let result;
    try { result = await startTitleCheck({ anidbId: id, force:request.body.force === true,
      authorizeCommit: authorization.authorizeCommit }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Title checks unavailable' }); }
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    if (!['queued', 'shared'].includes(result?.state) ||
        !Number.isSafeInteger(result.generation) || result.generation < 1) {
      return reply.code(503).send({ error: 'Title checks unavailable' });
    }
    return reply.code(202).send({ state: result.state,
      generation: result.generation });
  });
  app.get('/api/catalogue/:id/title-check', { preHandler: requireUser,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.negevUser.role !== 'admin') return reply.code(403).send({error:'Admin required'});
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1 ||
        Object.keys(request.query).length !== 0) {
      return reply.code(400).send({ error: 'Invalid title check' });
    }
    if (!(await confirmKnownTitle({ anidbId: id }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    if (typeof getTitleCheck !== 'function') {
      return reply.code(503).send({ error: 'Title checks unavailable' });
    }
    const authorization = await optionalWorkAuthorization(request, id);
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    let result;
    try { result = await getTitleCheck({ anidbId: id,
      authorizeCommit: authorization.authorizeCommit }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Title checks unavailable' }); }
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    if (result === null) return { state: 'not_started' };
    if (!['loading', 'checking', 'done', 'held'].includes(result?.state) ||
        !Number.isSafeInteger(result.generation) || result.generation < 1 ||
        (result.totalCount !== null &&
          (!Number.isSafeInteger(result.totalCount) ||
            result.totalCount < 0 || result.totalCount > 10_000)) ||
        !Number.isSafeInteger(result.checkedCount) || result.checkedCount < 0 ||
        !Number.isSafeInteger(result.recentAvailableCount) ||
        result.recentAvailableCount < 0 ||
        (result.lastVerifiedAvailableCount !== undefined &&
          (!Number.isSafeInteger(result.lastVerifiedAvailableCount) ||
            result.lastVerifiedAvailableCount < result.recentAvailableCount))) {
      return reply.code(503).send({ error: 'Title checks unavailable' });
    }
    return { state: result.state, generation: result.generation,
      ...(Number.isSafeInteger(result.retryAtMs)?{retryAtMs:result.retryAtMs}:{}),
      totalCount: result.totalCount, checkedCount: result.checkedCount,
      recentAvailableCount: result.recentAvailableCount,
      ...(Number.isSafeInteger(result.runAvailableCount) ? {runAvailableCount:result.runAvailableCount} : {}),
      ...(Number.isSafeInteger(result.reusedCount) ? {reusedCount:result.reusedCount} : {}),
      ...(Number.isSafeInteger(result.unscopedEntries) && result.unscopedEntries > 0
        ? { unscopedEntries: result.unscopedEntries } : {}),
      ...(result.lastVerifiedAvailableCount === undefined ? {} :
        { lastVerifiedAvailableCount: result.lastVerifiedAvailableCount }) };
  });
  app.get('/api/admin/missing-media',{preHandler:requireUser,config:{rateLimit:{max:30,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const allowed=()=>{const user=currentUser(request);return user?.role==='admin'&&user.adultAllowed===true;};
    if(!allowed())return deniedPayload(reply,403,'Full library administrator access required');
    request.negevExtrasReadWithAdult=true;
    if(Object.values(request.query).some(v=>typeof v!=='string'||v.length>128))return reply.code(400).send({error:'Invalid filter'});
    const report=mediaReport?.(request.query);
    if(!allowed())return deniedPayload(reply,403);
    return report??reply.code(503).send({error:'Library scope is being verified. Try again shortly.'});
  });
  app.get('/api/admin/availability', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.negevUser.role !== 'admin') return reply.code(403).send({error:'Admin required'});
    const isAdmin = () => currentUser(request)?.role === 'admin';
    if (typeof listTitleChecks !== 'function') return {items:[]};
    const items = [];
    for (const item of listTitleChecks()) {
      if (!isAdmin()) return deniedPayload(reply, 401);
      const authorization = await optionalWorkAuthorization(request,item.anidbId);
      if (!authorization.authorizeCommit()) items.push(item);
    }
    return isAdmin() ? {items} : deniedPayload(reply, 401);
  });
  app.get('/api/catalogue/:id/episodes/:episodeId/availability', {
    preHandler: requireUser,
    config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const id = Number(request.params.id);
    const episodeId = Number(request.params.episodeId);
    if (!Number.isSafeInteger(id) || id < 1 ||
        !Number.isSafeInteger(episodeId) || episodeId < 1 ||
        Object.keys(request.query).length !== 1 ||
        !['series', 'movie'].includes(request.query.kind)) {
      return reply.code(400).send({ error: 'Invalid availability target' });
    }
    if (!(await confirmKnownTitle({ anidbId: id }))) {
      return reply.code(404).send({ error: 'Title not found' });
    }
    return publicAvailability(request, reply, { anidbId: id, episodeId,
      kind: request.query.kind });
  });
  app.post('/api/catalogue/:id/load-detail', { preHandler: writeGuards,
    // This endpoint records preparation intent. The durable Shoko ledger limits
    // actual refreshes to one per minute and 30 per day, so browsing cold
    // titles must not exhaust the HTTP admission limit first.
    config: { rateLimit: { max: 120, timeWindow: '1 hour' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (typeof hydrateTitle !== 'function') {
      return reply.code(503).send({ error: 'Catalogue hydration unavailable' });
    }
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0 ||
        !allowedBody(request.body ?? {}, []) || Object.keys(request.body ?? {}).length > 0) {
      return reply.code(400).send({ error: 'Invalid AniDB ID' });
    }
    if (!(await confirmKnownTitle({ anidbId: id }))) {
      return reply.code(409).send({ state: 'held', reason: 'unknown_title' });
    }
    const authorization = await optionalWorkAuthorization(request, id);
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    const result = await hydrateTitle({ anidbId: id,
      authorizeCommit: authorization.authorizeCommit });
    if (authorization.authorizeCommit()) return deniedPayload(reply, authorization.status());
    if (result.state === 'busy') return reply.code(503).send({ error: 'Catalogue busy; retry shortly' });
    if (result.state === 'pending') return reply.code(202).send(result);
    if (result.state === 'detail_ready') return result;
    return reply.code(409).send(result);
  });
  // Signing out ends this device's session only. { everywhere: true } also
  // ends every other session for the account. A cookie issued before
  // per-device sessions has no server record, so it can only be ended by
  // revoking all of the account's sessions, as before.
  const identity=req=>({userId:req.negevUser.id,version:sessionFor(req).get('version'),sessionId:sessionFor(req).get('sid')});
  app.get('/api/account/devices',{preHandler:requireUser},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const devices=accounts.devices?.(identity(req));
    return devices?{devices}:reply.code(409).send({error:'Sign in again to manage devices'});
  });
  app.post('/api/account/disconnect',{preHandler:writeGuards},async(req,reply)=>{
    if(!allowedBody(req.body,['key'])||!accounts.disconnect(identity(req),req.body.key))
      return reply.code(409).send({error:'Refresh your device list'});
    return {state:'disconnected'};
  });
  app.post('/api/account/password',{preHandler:writeGuards,config:{rateLimit:authRate}},async(req,reply)=>{
    const result=allowedBody(req.body,['current','password']) &&
      await accounts.changePassword(identity(req),req.body.current,req.body.password);
    if(result?.state==='busy')return reply.header('Retry-After','5').code(503)
      .send({error:'Password service is busy. Try again in a few seconds.'});
    if(result!==true)
      return reply.code(400).send({error:'Check your current password and use a different password of 12–128 bytes.'});
    sessionFor(req).delete();
    return reply.code(204).send();
  });
  if(operations)app.get('/api/admin/status',{preHandler:requireUser},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    if(req.negevUser.role!=='admin')return reply.code(403).send({error:'Admin required'});
    return operations.overview();
  });
  app.post('/api/logout', { preHandler: writeGuards }, async (request, reply) => {
    const body = request.body ?? {};
    if (!allowedBody(body, ['everywhere']) ||
        (body.everywhere !== undefined && typeof body.everywhere !== 'boolean')) {
      return reply.code(400).send({ error: 'Invalid sign-out' });
    }
    const session = sessionFor(request);
    const sessionId = session.get('sid');
    if (body.everywhere === true || !perDeviceSessions || sessionId === undefined) {
      accounts.revokeSessions({ userId: request.negevUser.id });
    } else {
      accounts.endSession({ sessionId });
    }
    session.delete();
    return reply.code(204).send();
  });
  app.post('/api/invitations', { preHandler: writeGuards }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.negevUser.role !== 'admin') return reply.code(403).send({ error: 'Admin required' });
    if (!allowedBody(request.body ?? {}, []) || Object.keys(request.body ?? {}).length > 0) {
      return reply.code(400).send({ error: 'Invalid invitation' });
    }
    const result = accounts.createInvite({ adminUserId: request.negevUser.id,
      expiresMs: now() + 7 * 24 * 60 * 60 * 1000 });
    return result.state === 'created' ? reply.code(201).send(result) :
      reply.code(403).send({ error: 'Admin required' });
  });
  const hasPendingAutoReview = (result, body, requester) => {
    if (typeof releaseSelection?.snapshot !== 'function') return false;
    const saved = Number.isSafeInteger(result.requestId) ? readRequest?.(result.requestId) : null;
    const control = saved?.requesterId === requester.id && saved.anidbId === body.anidbId &&
      saved.status !== 'cancelled' && saved.episodeIds?.length > 0
      ? releaseSelection.snapshot(result.requestId) : null;
    return !['already_monitored', 'watch_already_completed'].includes(result.reason) && control?.mode === 'auto' &&
      ['selecting', 'proposal'].includes(control.phase) && Number.isSafeInteger(control.expiresMs) && control.expiresMs > now();
  };
  const processRequest = async (body, requester, reply, preview = false, httpRequest = reply.request, confirmOnly = false) => {
    if (!allowedBody(body, ['anidbId', 'scope', 'episodeIds', 'requestKey','releaseMode','expectedKind']) ||
        (body.expectedKind !== undefined && (body.expectedKind !== 'series' || body.scope !== 'installment')) ||
        (body.releaseMode!==undefined && (!releaseSelection || !['auto','manual','auto_review'].includes(body.releaseMode)))) {
      return reply.code(400).send({ error: 'Invalid request' });
    }
    if (httpRequest) {
      const denied = await titleAccess(httpRequest, body.anidbId);
      if (denied) return reply.code(denied).send({ error: denied === 401
        ? 'Sign in required' : '18+ requests are disabled or unverified' });
      requester = httpRequest.negevUser;
    } else if (!requester.adultAllowed) {
      if (!Number.isSafeInteger(body.anidbId) || body.anidbId <= 0) {
        return reply.code(400).send({ error: 'Invalid request' });
      }
      const detail = await loadDetail({ anidbId: body.anidbId, page: 1 });
      if (detail?.restricted !== false) {
        return reply.code(403).send({ error: '18+ requests are disabled for this account' });
      }
    }
    if (body.expectedKind === 'series') {
      if (!Number.isSafeInteger(body.anidbId) || body.anidbId < 1) {
        return reply.code(400).send({ error: 'Invalid season selection' });
      }
      if (findSubmission && !preview && body.episodeIds===undefined && typeof body.requestKey==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.requestKey)) {
        // The production submitter verifies kind on the same detail used to
        // form the intent. Replay an authorized receipt before mutable reads.
        const commandKey=JSON.stringify([body.anidbId,'installment',null,'series',body.releaseMode??'auto']);
        const saved=findSubmission({requesterId:requester.id,requestKey:body.requestKey,commandKey});
        if(saved){
          if(!Number.isSafeInteger(saved.requestId))return reply.code(409).send(saved);
          return reply.code(202).send(body.releaseMode==='auto_review' ?
            {...saved,autoReviewPending:hasPendingAutoReview(saved,body,requester)} : saved);
        }
      } else if(!confirmOnly) {
        const kind = await readRequestKind?.({ anidbId: body.anidbId });
        if (kind !== 'series') return reply.code(kind === 'movie' ? 409 : 503)
          .send({ state: 'held', reason: kind === 'movie' ? 'invalid_season_selection' : 'detail_unavailable' });
      }
    }
    if (typeof body.requestKey === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(body.requestKey) &&
        typeof readPendingTitleByKey === 'function') {
      const pending = readPendingTitleByKey({
        requesterId: requester.id, requestKey: body.requestKey });
      if (pending) {
        if (body.scope !== 'installment' ||
            pending.anidbId !== body.anidbId || pending.expectedKind!==body.expectedKind ||
            (pending.releaseMode??'auto')!==(body.releaseMode??'auto') ||
            Array.isArray(body.episodeIds)) {
          return reply.code(409).send({ state: 'held',
            reason: 'idempotency_key_conflict' });
        }
        if (pending.state === 'cancelled') return reply.code(409).send({state:'held',reason:'request_cancelled'});
        if (pending.state === 'resolved') {
          const saved = Number.isSafeInteger(pending.normalRequestId) ? readRequest?.(pending.normalRequestId) : null;
          if (!saved || saved.requesterId !== requester.id || saved.anidbId !== body.anidbId) {
            return reply.code(409).send({state:'held',reason:'request_missing'});
          }
          if (saved.status === 'cancelled') return reply.code(409).send({state:'held',reason:'request_cancelled'});
          const result = preview ? { state: 'existing', requestId: saved.id, created: false } : { state: 'held', requestId: saved.id };
          return reply.code(202).send(!preview && body.releaseMode === 'auto_review'
            ? { ...result, created: false, autoReviewPending: hasPendingAutoReview(result, body, requester) } : result);
        }
        if (['pending', 'resolving'].includes(pending.state)) {
          return reply.code(202).send({ state: 'pending',
            intentId: pending.id, created: false });
        }
        return reply.code(409).send({ state: 'held',
          reason: pending.reason ?? 'intent_already_finished' });
      }
    }
    if(confirmOnly)return reply.code(404).send({state:'held',reason:'request_receipt_unconfirmed'});
    if (body.scope === 'installment' && body.episodeIds === undefined &&
        Number.isSafeInteger(body.anidbId) && body.anidbId > 0 &&
        typeof readActivePendingTitle === 'function') {
      const active = readActivePendingTitle({
        requesterId: requester.id, anidbId: body.anidbId });
      if(active && (active.expectedKind!==body.expectedKind || (active.releaseMode??'auto')!==(body.releaseMode??'auto')))
        return reply.code(409).send({state:'held',reason:'idempotency_key_conflict'});
      if (active) return reply.code(202).send({ state: 'pending',
        intentId: active.id, created: false });
    }
    if (acquisitionAllowedAnidbIds !== null &&
        !acquisitionAllowedAnidbIds.includes(body.anidbId)) {
      if (!Number.isSafeInteger(body.anidbId) || body.anidbId < 1) {
        return reply.code(400).send({ error: 'Invalid request' });
      }
      return reply.code(409).send({ state: 'held',
        reason: 'title_not_in_cutover',
        error: 'Requests for this title are not open yet' });
    }
    if (ownershipGate) {
      if (!Number.isSafeInteger(body.anidbId) || body.anidbId < 1) {
        return reply.code(400).send({ error: 'Invalid request' });
      }
      let ownership;
      try { ownership = await ownershipGate.refresh(); }
      catch (error) {
        reply.request?.log.warn({ err: error }, 'Negev Sonarr ownership check failed');
        ownership = null;
      }
      if (ownership?.state !== 'ready') return reply.code(503).send({
        state: 'held', reason: 'sonarr_ownership_unavailable',
        error: 'Anime request ownership cannot be checked right now' });
      const status = ownershipGate.status(body.anidbId);
      if (status === 'owned') return reply.code(409).send({
        state: 'held', reason: 'title_sonarr_owned',
        error: 'This title is still managed by Anime Sonarr' });
      if (status !== 'eligible') return reply.code(409).send({
        state: 'held', reason: 'sonarr_identity_unmapped',
        error: 'This title cannot be safely checked against Anime Sonarr yet' });
    }
    if (httpRequest) {
      const denied = await titleAccess(httpRequest, body.anidbId);
      if (denied) return reply.code(denied).send({ error: denied === 401
        ? 'Sign in required' : '18+ requests are disabled or unverified' });
      requester = httpRequest.negevUser;
    }
    if(preview) {
      if(!releasePreviews)return reply.code(503).send({error:'Release preview unavailable'});
      let deniedStatus = null;
      const authorize = httpRequest ? async () => {
        deniedStatus = await titleAccess(httpRequest, body.anidbId);
        return deniedStatus ? { state: 'held', reason: 'account_access_changed' } : null;
      } : undefined;
      const opened=await releasePreviews.open({...body,requesterId:requester.id},authorize);
      if (deniedStatus) return reply.code(deniedStatus).send({ state: 'held', reason: 'account_access_changed', error: deniedStatus === 401 ? 'Sign in required' : '18+ access is disabled or unverified' });
      return ['preview','existing'].includes(opened.state)?opened:reply.code(409).send(opened);
    }
    let commitDeniedStatus = null;
    const authorizeCommit = httpRequest ? ({ restricted } = {}) => {
      const user = currentUser(httpRequest);
      commitDeniedStatus = !user || user.id !== requester.id ? 401
        : restricted === true && user.adultAllowed !== true ? 403 : null;
      return commitDeniedStatus ? { state: 'held', reason: 'account_access_changed' } : null;
    } : undefined;
    const commitDenied = () => reply.code(commitDeniedStatus).send({ state: 'held',
      reason: 'account_access_changed', error: commitDeniedStatus === 401
        ? 'Sign in required' : '18+ access is disabled or unverified' });
    const result = await submitRequest({ ...body, requesterId: requester.id,
      ...(authorizeCommit ? { authorizeCommit } : {}) });
    if (commitDeniedStatus || authorizeCommit?.()) return commitDenied();
    if (result.state === 'busy' && !(body.expectedKind==='series' && queuePendingTitle)) return reply.code(503).send({ error: 'Catalogue busy; retry shortly' });
    if (result.state === 'held' && Number.isSafeInteger(result.requestId)) {
      if (body.releaseMode === 'auto_review' && typeof releaseSelection?.snapshot === 'function') {
        // The request may have committed before its acknowledgement was lost.
        // Recover only its still-due control, never restart an expired choice.
        return reply.code(202).send({ ...result, autoReviewPending:
          hasPendingAutoReview(result, body, requester) });
      }
      return reply.code(202).send(result);
    }
    const pendingReason=body.expectedKind==='series' && (result.state==='busy'||result.reason==='season_details_unavailable')?'detail_unavailable':result.reason;
    if (body.scope === 'installment' &&
        ['detail_pending', 'detail_unavailable', 'detail_incomplete',
          'release_state_unknown'].includes(pendingReason) &&
        typeof queuePendingTitle === 'function') {
      const pending = await queuePendingTitle({
        requesterId: requester.id, anidbId: body.anidbId,
        requestKey: body.requestKey, initialReason: pendingReason,
        ...(body.expectedKind?{expectedKind:body.expectedKind}:{}),
        ...(authorizeCommit ? { authorizeCommit } : {}),
        ...(body.releaseMode?{releaseMode:body.releaseMode}:{}) });
      if (commitDeniedStatus) return commitDenied();
      if (pending?.state === 'pending' &&
          Number.isSafeInteger(pending.intentId) && pending.intentId > 0) {
        return reply.code(202).send(result.reason === 'release_state_unknown'
          ? { ...pending, waitingFor: 'release_schedule' } : pending);
      }
      return reply.code(409).send(pending ?? result);
    }
    if (result.reason === 'availability_unverified') {
      return reply.code(409).send({...result,error:'Waiting for episode identity verification. No new request was saved.'});
    }
    if (result.reason === 'already_available') {
      return reply.code(409).send({ error: 'Already available in Negev’s Library',
        state: 'held', reason: result.reason });
    }
    return reply.code(result.reason === 'invalid_request' ? 400 : 409).send(result);
  };
  app.post('/api/release-previews', {preHandler:writeGuards,
    config:{rateLimit:{max:20,timeWindow:'1 minute'}}},async(request,reply)=>{
      reply.header('Cache-Control','no-store');
      return processRequest(request.body,request.negevUser,reply,true);
    });
  app.post('/api/requests', { preHandler: writeGuards,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return processRequest(request.body, request.negevUser, reply);
  });
  app.post('/api/requests/seasons', { preHandler: writeGuards,
    config: { rateLimit: { hook:'preValidation',
      keyGenerator:request => (request.body?.confirmOnly===true?'receipt:':'save:')+accountRateKey(request), max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = request.body;
    if (!allowedBody(body, ['seasons','confirmOnly']) || (body.confirmOnly!==undefined && typeof body.confirmOnly!=='boolean') || !Array.isArray(body.seasons) ||
        body.seasons.length < 1 || body.seasons.length > 20 ||
        body.seasons.some((entry) => !allowedBody(entry, ['anidbId', 'requestKey','releaseMode']) ||
          !Number.isSafeInteger(entry.anidbId) || entry.anidbId < 1 ||
          typeof entry.requestKey !== 'string' ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(entry.requestKey)) ||
        new Set(body.seasons.map((entry) => entry.anidbId)).size !== body.seasons.length) {
      return reply.code(400).send({ error: 'Invalid season selection' });
    }
    const items = [];
    for (const entry of body.seasons) {
      let status = 200;
      const rowReply = { code(value) { status = value; return this; },
        send(payload) { return payload; } };
      try {
        const result = await processRequest({ ...entry, scope: 'installment', expectedKind: 'series' },
          request.negevUser, rowReply, false, request, body.confirmOnly===true);
        items.push({ anidbId: entry.anidbId, status, result });
      } catch (error) {
        request.log.warn({ err: error, anidbId: entry.anidbId },
          'Negev season request failed');
        items.push({ anidbId: entry.anidbId, status: 503,
          result: { error: 'Could not save this season; retry' } });
      }
    }
    return { items };
  });
  app.get('/api/requests', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (typeof listRequests !== 'function') return reply.code(503).send({ error: 'Request history unavailable' });
    const { beforeId: rawBefore, limit: rawLimit, requestId: rawRequestId, view = 'all', scope = 'mine' } = request.query;
    const requestId = rawRequestId === undefined ? null : Number(rawRequestId);
    const beforeId = rawBefore === undefined ? Number.MAX_SAFE_INTEGER : Number(rawBefore);
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    const {query='',mode='',stage=''}=request.query;
    if(query||stage||mode)request.historyFilter={query:typeof query==='string'?query.trim().toLowerCase():'',mode,stage};
    if (Object.keys(request.query).some((key) => !['beforeId', 'limit', 'view', 'scope', 'requestId','query','mode','stage'].includes(key)) ||
        typeof query!=='string'||query.length>200||!['','manual','auto'].includes(mode)||
        !['','paused','ready','pending','registration','selection','downloading','attention','processing','cancelled'].includes(stage)||
        rawRequestId !== undefined && (typeof rawRequestId !== 'string' || !/^[1-9]\d*$/.test(rawRequestId) || !Number.isSafeInteger(requestId)) ||
        !['all', 'watching', 'history'].includes(view) ||
        !['mine', 'all'].includes(scope) ||
        (rawBefore !== undefined && (typeof rawBefore !== 'string' || !/^[1-9]\d*$/.test(rawBefore))) ||
        (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^[1-9]\d*$/.test(rawLimit))) ||
        !Number.isSafeInteger(beforeId) || beforeId < 1 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return reply.code(400).send({ error: 'Invalid history page' });
    }
    if (scope === 'all' && request.negevUser.role !== 'admin') {
      return reply.code(403).send({ error: 'Owner access required' });
    }
    if (requestId !== null) {
      const target = readRequest(requestId);
      if (!target || (request.negevUser.role !== 'admin' && target.requesterId !== request.negevUser.id))
        return reply.code(404).send({ error: 'Request not found' });
    }
    // Seek to a numbered request in the scoped ledger without exposing another owner's record.
    const exact=/^#?([1-9]\d{0,14})$/.exec(query.trim());
    if(exact&&requestId===null){
      const id=Number(exact[1]);
      if(id>=beforeId)return {items:[],nextBeforeId:null};
      const result=await listRequests({requesterId:request.negevUser.id,beforeId:id+1,limit:1,view,scope});
      return {items:result.items.filter(r=>r.id===id),nextBeforeId:null};
    }
    return listRequests({ requesterId: request.negevUser.id, beforeId, limit, view, scope,
      ...(requestId === null ? {} : { requestId }) });
  });
  app.get('/api/request-preparations', { preHandler: requireUser },
  async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (typeof listPendingTitles !== 'function') {
      return reply.code(503).send({ error: 'Request preparation unavailable' });
    }
    const rawBefore = request.query.beforeId;
    const beforeId = rawBefore === undefined ? Number.MAX_SAFE_INTEGER :
      Number(rawBefore);
    if (Object.keys(request.query).some((key) => key !== 'beforeId') ||
        rawBefore !== undefined && (typeof rawBefore !== 'string' ||
          !/^[1-9]\d*$/.test(rawBefore)) ||
        !Number.isSafeInteger(beforeId) || beforeId < 1) {
      return reply.code(400).send({ error: 'Invalid preparation page' });
    }
    const page = await listPendingTitles({ requesterId: request.negevUser.id,
      beforeId, limit: 20 });
    return { items: page.items.map((item) => ({ id: item.id,
      anidbId: item.anidbId, title: item.title,
      englishTitle: item.englishTitle ?? null, state: item.state,
      reason: item.reason, createdMs: item.nowMs,
      requesterName: request.negevUser.username })),
      nextBeforeId: page.nextBeforeId };
  });
  app.post('/api/request-preparations/:id/cancel',
    { preHandler: writeGuards }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const rawId = request.params.id;
      const intentId = Number(rawId);
      if (typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId) ||
          !Number.isSafeInteger(intentId) ||
          Object.keys(request.query).length ||
          !allowedBody(request.body, []) ||
          Object.keys(request.body).length !== 0) {
        return reply.code(400).send({ error: 'Invalid cancellation' });
      }
      if (typeof readPendingTitle !== 'function' ||
          typeof cancelPendingTitle !== 'function') {
        return reply.code(503).send({ error: 'Cancellation unavailable' });
      }
      const item = readPendingTitle(intentId);
      if (!item || item.requesterId !== request.negevUser.id) {
        return reply.code(404).send({ error: 'Preparation not found' });
      }
      const result = cancelPendingTitle({ requesterId: request.negevUser.id,
        intentId, nowMs: now() });
      return result.state === 'cancelled' ? result :
        reply.code(409).send({ error: result.reason === 'resolution_in_progress'
          ? 'Request is being finalized. Refresh My Requests to see its result.'
          : 'Preparation cannot be cancelled',
          reason: result.reason });
    });
  app.post('/api/release-previews/:previewId/close',{preHandler:writeGuards},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    if(!allowedBody(request.body??{},[])||Object.keys(request.body??{}).length||Object.keys(request.query).length)return reply.code(400).send({error:'Invalid preview close'});
    if(typeof releasePreviews?.close!=='function')return reply.code(503).send({error:'Release preview unavailable'});
    const result=releasePreviews.close(request.params.previewId,request.negevUser.id);
    return reply.code(result.state==='closed'?200:404).send(result);
  });
  app.post('/api/requests/:id/monitoring',{preHandler:writeGuards},async(req,reply)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1||!allowedBody(req.body,['action','revision'])||
       !Number.isSafeInteger(req.body.revision)||!['pause','resume','catch-up'].includes(req.body.action))
      return reply.code(400).send({error:'Invalid choice'});
    const saved=readRequest(id);
    if(!setMonitoring||!saved||saved.ownershipUncertain||saved.requesterId!==req.negevUser.id)
      return reply.code(404).send({error:'Watch unavailable'});
    const denied=await titleAccess(req,saved.anidbId,saved.requesterId);
    if(denied||currentUser(req)?.id!==saved.requesterId)return reply.code(denied||401).send({error:'Watch unavailable'});
    const result=setMonitoring({requestId:id,requesterId:saved.requesterId,action:req.body.action,revision:req.body.revision});
    return result.state==='held'?reply.code(409).send({error:'Watch changed. Refresh and try again.'}):result;
  });
  app.post('/api/requests/:id/cancel', { preHandler: writeGuards }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const requestId = Number(request.params.id);
    if (!Number.isSafeInteger(requestId) || requestId < 1 ||
        !allowedBody(request.body, []) || Object.keys(request.body).length !== 0) {
      return reply.code(400).send({ error: 'Invalid cancellation' });
    }
    const existing = readRequest(requestId);
    if (!existing || existing.ownershipUncertain || (existing.requesterId !== request.negevUser.id &&
        request.negevUser.role !== 'admin')) {
      return reply.code(404).send({ error: 'Request not found' });
    }
    if (typeof cancelRequest !== 'function') {
      return reply.code(503).send({ error: 'Cancellation unavailable' });
    }
    const result = cancelRequest({ requesterId: existing.requesterId,
      requestId, nowMs: now() });
    if (result.state === 'cancelled') return result;
    return reply.code(result.reason === 'request_not_found' ? 404 : 409).send({
      error: result.reason === 'acquisition_started'
        ? 'Release processing has already started. This request cannot be cancelled here, even if the download has not begun.'
        : 'Request cannot be cancelled', reason: result.reason });
  });
  app.get('/api/requests/:id', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'Invalid request ID' });
    const result = readRequest(id);
    if (!result || (request.negevUser.role !== 'admin' &&
        result.requesterId !== request.negevUser.id)) {
      return reply.code(404).send({ error: 'Request not found' });
    }
    return result;
  });
  // User-facing discovery shares the existing preflight/coordinator. Receipts
  // never expose the configured indexer download URL or credentials.
  const releaseAccess=async(request,reply)=>{
    const isPreview=typeof request.params.previewId==='string';
    const id=isPreview?releasePreviews?.access(request.params.previewId,request.negevUser.id):Number(request.params.id);
    if(isPreview&&!id){reply.code(404).send({reason:'release_preview_expired',error:'Release preview expired; reopen Manual Pick'});return null;}
    request.releaseSelector=isPreview?releasePreviews.selection:releaseSelection;
    if(!Number.isSafeInteger(id)||id<1) {reply.code(400).send({error:'Invalid request ID'});return null;}
    const saved=isPreview?releasePreviews.readRequest(id):readRequest?.(id);
    if(!saved || saved.ownershipUncertain || (saved.requesterId!==request.negevUser.id&&request.negevUser.role!=='admin')) {
      reply.code(404).send({error:'Request not found'});return null;
    }
    if(!releaseSelection) {reply.code(503).send({error:'Release search unavailable'});return null;}
    request.adultReleaseRequest = saved;
    const denied = await titleAccess(request, saved.anidbId, saved.requesterId);
    if (denied) { reply.code(denied).send({ error: denied === 401 ? 'Sign in required' : '18+ access is disabled or unverified' }); return null; }
    if (saved.requesterId !== request.negevUser.id && request.negevUser.role !== 'admin') {
      reply.code(404).send({ error: 'Request not found' }); return null;
    }
    return id;
  };
  const publicSelection=s=>s?{candidate:publicRelease(s.candidate),preview:{
    torrentHash:s.preview.torrentHash,episodeIds:s.preview.episodeIds,files:s.preview.files,
    correspondence:s.preview.correspondence,coverage:s.preview.coverage,
    ...selectionExtraCoverage(s.preview.extraCoverage)},registration:correspondenceLevel(s.preview)}:undefined;
  const publicControl=c=>c?{mode:c.mode,phase:c.phase,revision:c.revision,
    ...(c.resumeAuto ? {resumeAuto:true} : {}),
    ...(c.preference?{preference:{group:c.preference.group,audio:c.preference.audio,...(c.preference.strict?{strict:true,resolution:c.preference.resolution}:{})}}:{}),
    ...(c.expiresMs?{expiresMs:c.expiresMs}:{}),
    ...(c.selection?{selection:publicSelection(c.selection)}:{}),
    ...(c.proposal?{proposal:{registered:publicSelection(c.proposal.registered),
      better:publicSelection(c.proposal.better),benefit:c.proposal.benefit}}:{})}:undefined;
  for(const route of ['/api/requests/:id/releases','/api/release-previews/:previewId/releases']) app.get(route,{preHandler:requireUser,
    config:{rateLimit:{max:30,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const id=await releaseAccess(request,reply);if(!id)return;
    const offset=request.query.offset===undefined?0:Number(request.query.offset);
    const filters={quality:request.query.quality??DEFAULT_RELEASE_FILTERS.quality,audio:request.query.audio??DEFAULT_RELEASE_FILTERS.audio,
      ...(request.query.packsOnly===undefined?{}:{packsOnly:request.query.packsOnly==='true'})};
    if(!validReleaseFilters(filters)||(request.query.packsOnly!==undefined&&!['true','false'].includes(request.query.packsOnly))||Object.keys(request.query).some(k=>!['query','offset','quality','audio','packsOnly'].includes(k)) ||
      !Number.isSafeInteger(offset)||![0,50,100,150].includes(offset)||
      request.query.query!==undefined&&(typeof request.query.query!=='string'||
      request.query.query.trim().length<2||request.query.query.length>120||/[\x00-\x1f\x7f]/.test(request.query.query))) {
      return reply.code(400).send({error:'Use a search phrase between 2 and 120 characters'});
    }
    try {
      const result=await request.releaseSelector.search(id,request.query.query,offset,filters);
      return result?.state==='candidates'?result:reply.code(503).send(result??{reason:'release_search_unavailable'});
    } catch (error) { request.negevError = error; return reply.code(503).send({reason:'release_search_unavailable'});}
  });
  // Background evidence reads have their own budget and never enter the draft
  // command coalescer, so an inspection cannot consume a concurrent Pick/Auto.
  for(const route of ['/api/requests/:id/release-inspection','/api/release-previews/:previewId/release-inspection']) app.get(route,{preHandler:requireUser,
    config:{rateLimit:{max:60,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');const id=await releaseAccess(request,reply);if(!id)return;
    const token=request.query.token;
    if(typeof token!=='string'||token.length<1||token.length>64||Object.keys(request.query).some(k=>k!=='token'))return reply.code(400).send({error:'Invalid release inspection'});
    try {
      const result=request.params.previewId
        ? await releasePreviews.command(request.params.previewId,request.negevUser.id,{action:'inspect',token})
        : await request.releaseSelector.inspect(id,token);
      if(result?.state==='held')return reply.code(409).send(result);
      if(request.params.previewId&&result?.requestId){const {requestId:ignored,...previewResult}=result;return publicInspection(previewResult);}
      return publicInspection(result);
    } catch (error) { request.negevError = error; return reply.code(503).send({reason:'torrent_preflight_unavailable'});}
  });
  for(const route of ['/api/requests/:id/release-choice','/api/release-previews/:previewId/release-choice']) app.get(route,{preHandler:requireUser},async(request,reply)=>{
    reply.header('Cache-Control','no-store');const id=await releaseAccess(request,reply);if(!id)return;
    const cached=request.query.context==='cached';
    if(Object.keys(request.query).some(key=>key!=='context')||(request.query.context!==undefined&&!cached))return reply.code(400).send({error:'Invalid selection context'});
    return {state:'selection',control:publicControl(request.releaseSelector.snapshot(id)),context:cached?request.releaseSelector.contextSnapshot?.(id):await request.releaseSelector.context?.(id)};
  });
  for(const route of ['/api/requests/:id/release-choice','/api/release-previews/:previewId/release-choice']) app.post(route,{preHandler:writeGuards,
    config:{rateLimit:{max:30,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');const id=await releaseAccess(request,reply);if(!id)return;
    const b=request.body;
    if(!allowedBody(b,['action','mode','revision','token','preferFutureGroup','group','audio','recoveryEpisodeIds','futureResolution'])||!['begin','inspect','choose','auto','better','registered','preference','future-auto'].includes(b.action)||
      (b.action==='future-auto'&&request.params.previewId)||
      (b.recoveryEpisodeIds!==undefined && (b.action!=='choose' || request.params.previewId ||
        !Array.isArray(b.recoveryEpisodeIds) || !b.recoveryEpisodeIds.length || b.recoveryEpisodeIds.length>2000 ||
        b.recoveryEpisodeIds.some(ep=>!Number.isSafeInteger(ep)||ep<1)))||
      !Number.isSafeInteger(b.revision)||b.revision<0||
      (b.futureResolution!==undefined && (b.futureResolution!==1080 ||
        !(b.action==='choose' && b.preferFutureGroup===true || b.action==='preference' && b.group))) ||
      (b.preferFutureGroup!==undefined&&typeof b.preferFutureGroup!=='boolean')||
      (b.audio!==undefined&&!['japanese','dual','english'].includes(b.audio))||
      (b.action==='preference'&&b.group!==null&&(typeof b.group!=='string'||b.group.length>80))||
      (['inspect','choose'].includes(b.action)&&(typeof b.token!=='string'||b.token.length>64))) {
      return reply.code(400).send({error:'Invalid release selection'});
    }
    try {
      if(b.futureResolution!==undefined && currentUser(request)?.adultAllowed!==true)
        return reply.code(403).send({reason:'account_access_changed'});
      let deniedStatus = null;
      const authorize = async () => {
        const saved = request.adultReleaseRequest;
        deniedStatus = await titleAccess(request, saved.anidbId, saved.requesterId);
        if(!deniedStatus && b.futureResolution!==undefined && currentUser(request)?.adultAllowed!==true)deniedStatus=403;
        if (!deniedStatus && saved.requesterId !== request.negevUser.id && request.negevUser.role !== 'admin') deniedStatus = 404;
        return deniedStatus ? { state: 'held', reason: 'account_access_changed' } : null;
      };
      const choiceOptions={recoveryEpisodeIds:b.recoveryEpisodeIds,futureResolution:b.futureResolution,preserveFuturePreference:currentUser(request)?.adultAllowed!==true,
        canChangeFuturePreference:()=>currentUser(request)?.adultAllowed===true};
      const result=request.params.previewId?await releasePreviews.command(request.params.previewId,request.negevUser.id,b,authorize,choiceOptions):b.action==='begin'?releaseSelection.begin(id,b.mode,b.revision):
        b.action==='inspect'?await releaseSelection.inspect(id,b.token):
        b.action==='choose'?await releaseSelection.choose(id,b.token,b.revision,b.preferFutureGroup??false,authorize,choiceOptions):
        b.action==='preference'?await releaseSelection.setPreference(id,b.group,b.revision,b.audio,authorize,b.futureResolution):
        b.action==='auto'?releaseSelection.queueAuto(id,b.revision):
        b.action==='future-auto'?await releaseSelection.autoPickFuture(id,b.revision,authorize):
        releaseSelection.decide(id,b.action,b.revision);
      if (deniedStatus) return reply.code(deniedStatus).send({ state: 'held', reason: 'account_access_changed', error: deniedStatus === 401 ? 'Sign in required' : deniedStatus === 404 ? 'Request not found' : '18+ access is disabled or unverified' });
      if(result?.state==='held') return reply.code(409).send(result);
      if(result?.queued===true&&result.state==='updated')return reply.code(202).send({...result,control:publicControl(result.control)});
      if(request.params.previewId&&result?.state!=='updated'&&result?.requestId){const {requestId:ignored,...previewResult}=result;return publicInspection(previewResult);}
      return result?.control?{...result,control:publicControl(result.control),context:b.action==='future-auto'||b.action==='begin'&&b.mode==='auto'?request.releaseSelector.contextSnapshot?.(id):await request.releaseSelector.context?.(id)}:publicInspection(result);
    } catch (error) { request.negevError = error; return reply.code(503).send({reason:'release_search_unavailable'});}
  });
  // Diagnostic only: no Unknown observation may authorize acquisition.
  app.post('/api/requests/:id/presence-probe', { preHandler: writeGuards,
    config: { rateLimit: { max: 2, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.negevUser.role !== 'admin') {
      return reply.code(403).send({ error: 'Admin required' });
    }
    const id = Number(request.params.id);
    const episodeIds = request.body?.episodeIds;
    if (!Number.isSafeInteger(id) || id < 1 ||
        Object.keys(request.query).length ||
        !allowedBody(request.body, ['episodeIds']) ||
        Object.keys(request.body).length !== 1 ||
        !Array.isArray(episodeIds) || episodeIds.length < 1 ||
        episodeIds.length > 10 || episodeIds.some((episodeId) =>
          !Number.isSafeInteger(episodeId) || episodeId < 1) ||
        new Set(episodeIds).size !== episodeIds.length) {
      return reply.code(400).send({ error: 'Invalid presence probe' });
    }
    const saved = readRequest(id);
    if (!saved) return reply.code(404).send({ error: 'Request not found' });
    if (!Array.isArray(saved.episodeIds) ||
        episodeIds.some((episodeId) => !saved.episodeIds.includes(episodeId))) {
      return reply.code(400).send({ error: 'Invalid request targets' });
    }
    if (typeof probeRequestTargets !== 'function') {
      return reply.code(503).send({ error: 'Presence probe unavailable' });
    }
    let result;
    try { result = await probeRequestTargets({ request: saved, episodeIds }); }
    catch (error) { request.negevError = error; return reply.code(503).send({ error: 'Presence probe unavailable' }); }
    if (result?.state !== 'probe' || !Number.isSafeInteger(result.observedAtMs) ||
        result.observedAtMs < 0 || !Array.isArray(result.targets) ||
        result.targets.length !== episodeIds.length ||
        result.targets.some((entry, index) =>
          entry?.episodeId !== episodeIds[index] ||
          !['available', 'present_in_shoko', 'unknown'].includes(entry.state) ||
          typeof entry.reason !== 'string' ||
          !/^[a-z][a-z0-9_]{0,79}$/.test(entry.reason))) {
      return reply.code(503).send({ error: 'Presence probe unavailable' });
    }
    return { state: 'probe', observedAtMs: result.observedAtMs,
      targets: result.targets.map(({ episodeId, state, reason }) =>
        ({ episodeId, state, reason })) };
  });
  // A status read belongs to an existing exact request target. Keep internal
  // file IDs, mount paths and Plex rating keys out of the end-user response.
  app.get('/api/requests/:id/episodes/:episodeId/availability', {
    preHandler: requireUser,
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (Object.keys(request.query).length) {
      return reply.code(400).send({ error: 'Invalid availability query' });
    }
    const id = Number(request.params.id);
    const episodeId = Number(request.params.episodeId);
    if (!Number.isSafeInteger(id) || id < 1 ||
        !Number.isSafeInteger(episodeId) || episodeId < 1) {
      return reply.code(400).send({ error: 'Invalid request target' });
    }
    const saved = readRequest(id);
    if (!saved || (request.negevUser.role !== 'admin' &&
        saved.requesterId !== request.negevUser.id) ||
        !saved.episodeIds?.includes(episodeId)) {
      return reply.code(404).send({ error: 'Request target not found' });
    }
    return publicAvailability(request, reply, { anidbId: saved.anidbId,
      episodeId, kind: saved.kind });
  });
  return app;
}
