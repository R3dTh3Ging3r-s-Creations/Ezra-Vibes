const uuid =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const digest = /^[a-f0-9]{64}$/;
const api = '/api/admin/';
const fault = (statusCode, message, publicCode) =>
  Object.assign(Error(message), { statusCode, publicCode });
const invalid = () => fault(400, 'Invalid library request.');
function queryFields(url, allowed) {
  const fields = new URL(url, 'http://localhost').searchParams;
  for (const key of fields.keys())
    if (!allowed.includes(key) || fields.getAll(key).length !== 1)
      throw invalid();
  return Object.fromEntries(fields);
}
async function body(req, expectJson) {
  if (
    expectJson &&
    req.headers['content-type']?.split(';')[0] !== 'application/json'
  )
    throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192 || (!expectJson && size)) throw invalid();
    chunks.push(chunk);
  }
  if (!expectJson) return;
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw invalid();
    return value;
  } catch {
    throw invalid();
  }
}
function serviceError(error) {
  if (error.statusCode && [400, 403, 404, 409].includes(error.statusCode))
    return fault(
      error.statusCode,
      'Library request unavailable.',
      error.publicCode,
    );
  if (
    error.code === 'invalid' ||
    error.constructor?.name === 'AudiobookReviewInputError'
  )
    return invalid();
  if (error.code === 'REVIEW_UNAVAILABLE' || error.code === 'BOOK_UNAVAILABLE')
    return fault(404, 'Review or book unavailable.', error.code);
  if (
    [
      'STALE_REVIEW',
      'REVIEW_BUSY',
      'REVIEW_PARTIAL',
      'SOURCE_UNAVAILABLE',
      'SOURCE_ALREADY_ASSIGNED',
      'REVIEW_UNSUPPORTED',
      'incomplete',
      'conflict',
    ].includes(error.code)
  )
    return fault(409, 'The evidence changed. Read it again.', error.code);
  return fault(503, 'Library information is temporarily unavailable.');
}
export async function createLibrarySections(deps) {
  const {
    adminDatabase: db,
    accounts,
    origin,
    bookRoots = [],
    modules = {},
  } = deps;
  if (!db) return [];
  const sections = [];
  function route(method, path, work, { operation, params = [], json } = {}) {
    const pattern = new RegExp(
      '^' +
        api +
        path
          .replaceAll('[0-9a-f]', '[0-9a-fA-F]')
          .replaceAll('[89ab]', '[89abAB]') +
        '$',
    );
    return {
      method,
      pattern,
      operation,
      async handle(req, res, user) {
        if (
          user?.kind !== 'account' ||
          user.role !== 'admin' ||
          req.headers['x-expected-profile-id'] !== user.profile_id
        )
          throw fault(403, 'Owner access is required.');
        const args = pattern.exec(req.url.split('?')[0]).slice(1);
        if (!params.length) queryFields(req.url, []);
        if (
          method === 'POST' &&
          (req.headers.origin !== origin ||
            (req.headers['sec-fetch-site'] &&
              req.headers['sec-fetch-site'] !== 'same-origin'))
        )
          throw fault(403, 'Origin denied.');
        const input = method === 'POST' ? await body(req, json) : undefined;
        const verify = async () => {
          const current = await accounts.required(req, true);
          if (
            current.profile_id !== user.profile_id ||
            current.context_id !== user.context_id ||
            current.context_revision !== user.context_revision
          )
            throw fault(409, 'The account changed.', 'PROFILE_CHANGED');
        };
        await verify();
        let value;
        try {
          value = await work(req, user.profile_id, args, input);
        } catch (error) {
          throw serviceError(error);
        }
        await verify();
        res.writeHead(value === undefined ? 204 : 200, {
          'Cache-Control': 'private, no-store',
          'Content-Type': 'application/json',
        });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      },
    };
  }
  if (bookRoots.length && modules.groupingReview) {
    const service = new modules.groupingReview.AudiobookReviewService(
      db,
      bookRoots,
    );
    const writer = {
      assign: (id, actor, input) => service.assignWithinRoots(id, actor, input),
      async search(text) {
        const { rows } = await db.query(
          'SELECT b.id,b.title,b.author FROM audiobooks b WHERE position(lower($1::text) in lower(b.title))>0 AND ' +
            modules.groupingReview.writableBookPredicate +
            ' ORDER BY b.title,b.id LIMIT 21',
          [text, bookRoots],
        );
        return {
          items: rows.slice(0, 20),
          nextCursor: rows.length > 20 ? 'refine' : null,
        };
      },
    };
    await service.list({limit: 1});
    const routes = [
      route(
        'GET',
        'audiobooks/reviews',
        (req) => {
          const input = queryFields(req.url, ['limit', 'cursor']);
          if (input.limit !== undefined && input.limit !== '10')
            throw invalid();
          return service.list({ limit: 10, cursor: input.cursor });
        },
        { params: ['limit', 'cursor'] },
      ),
      route(
        'GET',
        'audiobooks/reviews/(' + uuid + ')',
        async (req, _actor, [id]) => {
          const { sourceOffset, revision } = queryFields(req.url, [
            'sourceOffset',
            'revision',
          ]);
          if (
            (sourceOffset === undefined) !== (revision === undefined) ||
            (sourceOffset !== undefined &&
              (!/^\d{1,3}$/.test(sourceOffset) || !digest.test(revision)))
          )
            throw invalid();
          const item = await service.get(
            id,
            sourceOffset === undefined
              ? undefined
              : { offset: Number(sourceOffset), revision },
          );
          if (!item) throw fault(404, 'Review unavailable.');
          return {
            ...item,
            oversizedOperatorAvailable: false,
            canAssign:
              item.canAssign,
            sources: item.sources.map((source) => ({
              ...source,
              relativePath: /^([a-z]:|[/\\])|(^|[/\\])\.\.([/\\]|$)/i.test(
                source.relativePath,
              )
                ? 'Private source'
                : source.relativePath,
            })),
          };
        },
        { params: ['sourceOffset', 'revision'] },
      ),
      route(
        'POST',
        'audiobooks/reviews/(' + uuid + ')/grouping-preview',
        (_req, _actor, [id], input) => service.preview(id, input),
        { operation: 'grouping.preview', json: true },
      ),
    ];
    routes.push(
        route(
          'GET',
          'audiobooks/destinations',
          (req) => {
            const { q = '', limit } = queryFields(req.url, ['q', 'limit']);
            if (q.length > 200 || limit !== '20') throw invalid();
            return writer.search(q);
          },
          { operation: 'grouping.assign', params: ['q', 'limit'] },
        ),
        route(
          'POST',
          'audiobooks/reviews/(' + uuid + ')/assign',
          (_req, actor, [id], input) =>
            writer.assign(id, actor, input),
          { operation: 'grouping.assign', json: true },
        ),
      );
    sections.push({ id: 'audiobook-reviews', routes });
  }
  return sections;
}
