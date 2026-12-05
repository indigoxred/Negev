import { MAX_STORY_GROUP_EXTRAS } from '../public/season-extra-catalogue.mjs';

const ownKeys = (value, keys) => value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const id = value => Number.isSafeInteger(value) && value > 0;
const modes = new Set(['auto', 'manual']);
const requestError = reason => ({ state: 'held', reason });

function command(body) {
  if (!ownKeys(body, ['anidbId', 'includeSeason', 'extras', 'requestKey',
    'releaseMode', 'residualMode']) ||
      !id(body.anidbId) || typeof body.includeSeason !== 'boolean' ||
      !modes.has(body.releaseMode) || !modes.has(body.residualMode) ||
      (body.releaseMode === 'auto' && body.residualMode !== 'auto') ||
      typeof body.requestKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.requestKey) ||
      !Array.isArray(body.extras) || body.extras.length < 1 || body.extras.length > MAX_STORY_GROUP_EXTRAS ||
      body.extras.some(item => !ownKeys(item, ['anidbId', 'episodeId']) ||
        !id(item.anidbId) || !id(item.episodeId))) return null;
  const extras = body.extras.slice().sort((left, right) =>
    left.anidbId - right.anidbId || left.episodeId - right.episodeId);
  if (new Set(extras.map(item => `${item.anidbId}:${item.episodeId}`)).size !== extras.length) return null;
  return { ...body, extras, commandKey: JSON.stringify([
    body.anidbId, body.includeSeason, body.releaseMode, body.residualMode,
    extras.map(item => [item.anidbId, item.episodeId]),
  ]) };
}

export function registerRequestGroupRoutes(app, {
  storyExtras, requireUser, writeGuards, currentUser, titleAccess, listingClassification,
}) {
  if (!storyExtras) return;
  app.decorateRequest('negevExtrasReadWithAdult', false);
  const deny = (reply, status) => reply.code(status).send(requestError(
    status === 401 ? 'account_access_changed' : 'title_access_unavailable'));

  const context = (request, user) => {
    request.negevExtrasReadWithAdult = user.adultAllowed === true;
    return {
      ownerUserId: user.id,
      async mayRead(anidbId) {
        const denied = await titleAccess(request, anidbId);
        return !denied && currentUser(request)?.id === user.id;
      },
      authorizeCommit(restricted) {
        const latest = currentUser(request);
        if (!latest || latest.id !== user.id) return 401;
        if (restricted && latest.adultAllowed === true) request.negevExtrasReadWithAdult = true;
        return restricted && latest.adultAllowed !== true ? 403 : null;
      },
    };
  };

  app.get('/api/catalogue/:id/extras', { preHandler: requireUser,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const anidbId = Number(request.params.id);
    if (!id(anidbId)) return reply.code(400).send(requestError('invalid_title'));
    const user = currentUser(request);
    if (!user) return deny(reply, 401);
    const denied = await titleAccess(request, anidbId);
    if (denied) return deny(reply, denied);
    const access = context(request, user);
    const result = await storyExtras.readOptions({ anidbId, ...access,
      allowRestricted: user.adultAllowed === true });
    const changed = access.authorizeCommit(user.adultAllowed === true);
    if (changed) return deny(reply, changed);
    if (result.state !== 'extras') return reply.code(503).send(requestError('extras_unavailable'));
    return result;
  });

  app.post('/api/request-groups', { preHandler: writeGuards,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = command(request.body);
    if (!input) return reply.code(400).send(requestError('invalid_request_group'));
    const user = currentUser(request);
    if (!user) return deny(reply, 401);
    const access = context(request, user);
    for (const anidbId of new Set([input.anidbId, ...input.extras.map(row => row.anidbId)])) {
      const denied = await titleAccess(request, anidbId);
      if (denied) return deny(reply, denied);
    }
    const result = await storyExtras.submit({ ...input, ...access });
    const changed = access.authorizeCommit(user.adultAllowed === true);
    if (changed) return deny(reply, changed);
    if (result.denied) return deny(reply, result.denied);
    if (result.state === 'submitted') return reply.code(202).send({ state: 'saved', group: result.group });
    return reply.code(result.unavailable ? 503 : 409).send(requestError(result.reason));
  });

  const readReceipt = async (request, reply, groupId = null) => {
    const user = currentUser(request);
    if (!user) return deny(reply, 401);
    const access = context(request, user);
    const beforeId = request.query.beforeId === undefined ? undefined : Number(request.query.beforeId);
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((beforeId !== undefined && !id(beforeId)) ||
        (limit !== undefined && (!id(limit) || limit > 20))) {
      return reply.code(400).send(requestError('invalid_page'));
    }
    const page = groupId === null ? storyExtras.list({ ownerUserId: user.id, beforeId, limit })
      : { items: [storyExtras.get(user.id, groupId)].filter(Boolean) };
    if (user.adultAllowed !== true || request.query.hideAdult === 'true') {
      const classified = new Map();
      const safe = anidbId => {
        if (!classified.has(anidbId)) classified.set(anidbId,
          listingClassification.classify(anidbId, () => currentUser(request)?.id === user.id));
        return classified.get(anidbId);
      };
      page.items = (await Promise.all(page.items.map(async group => {
        if (!await safe(group.anidbId)) return null;
        const extras = (await Promise.all(group.extras.map(async row =>
          await safe(row.anidbId) ? row : null))).filter(Boolean);
        return { ...group, extras };
      }))).filter(Boolean);
    }
    const changed = access.authorizeCommit(user.adultAllowed === true);
    if (changed) return deny(reply, changed);
    if (groupId === null) return page;
    if (!page.items.length) return reply.code(404).send(requestError('request_group_missing'));
    return { group: page.items[0] };
  };

  app.get('/api/request-groups', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return readReceipt(request, reply);
  });
  app.get('/api/request-groups/:id', { preHandler: requireUser }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const groupId = Number(request.params.id);
    if (!id(groupId)) return reply.code(400).send(requestError('invalid_request_group'));
    return readReceipt(request, reply, groupId);
  });
}
