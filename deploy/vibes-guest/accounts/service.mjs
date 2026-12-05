import { resendWelcome, sendAccountWelcome } from './welcome.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cookieName as guestName, guestSubject, issueCookie, lifetime } from '../session.mjs';
import { hashPassword, invalid, normalizedEmail, normalizedUsername, verifyPassword } from './password.mjs';

const contextName = '__Host-vibes-context';
const sessionName = '__Host-vibes-session';
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const randomToken = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const tag = (id) => (id ? digest('public-context:' + id).slice(0, 32) : null);
const cookie = (name, value, seconds) =>
  name + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + seconds;
function token(header, name) {
  const entries = (header || '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(name + '='));
  if (entries.length !== 1) return null;
  const raw = entries[0].slice(name.length + 1);
  return /^[\w-]{43}$/.test(raw) ? digest(raw) : null;
}
export function destination(input) {
  if (input === '/account') return input;
  if (
    typeof input !== 'string' ||
    input.length > 1200 ||
    !/^\/(music|audiobooks|admin)(\/|[?#]|$)/.test(input) ||
    /[\\%\s]/.test(input.split(/[?#]/)[0]) ||
    /[\r\n]/.test(input)
  )
    return '/music';
  const url = new URL(input, 'https://vibes.invalid');
  return url.origin === 'https://vibes.invalid' && /^\/(music|audiobooks|admin)(\/|$)/.test(url.pathname)
    ? url.pathname + url.search + url.hash
    : '/music';
}
export async function transaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
async function first(db, sql, values = []) {
  return (await db.query(sql, values)).rows[0];
}
const contextId = (req) => token(req.headers.cookie, contextName);
const sessionId = (req) => token(req.headers.cookie, sessionName);
async function principal(db, req) {
  const ctx = contextId(req),
    session = sessionId(req);
  if (!ctx || !session) return null;
  return (
    (await first(db, 'SELECT * FROM vibes_auth.principals WHERE context_id=$1 AND digest=$2', [
      ctx,
      session,
    ])) ?? null
  );
}
function json(res, status, data, cookies = []) {
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
  res.end(JSON.stringify(data));
}
async function body(req, origin) {
  if (req.headers.origin !== origin || req.headers['sec-fetch-site'] !== 'same-origin')
    throw invalid('Same-origin request required.', 403);
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw invalid('Expected JSON.', 415);
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) throw invalid('Request too large.', 413);
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('Invalid request.', 400);
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw invalid('Invalid request.', 400);
  return data;
}
function sameRevision(ctx, expected) {
  if (!ctx || ctx.revision !== expected)
    throw invalid('This browser changed. Reopen the page and try again.', 409);
}
async function throttle(db, keys) {
  // Fixed hashed slots bound cardinality even when clients submit arbitrary names.
  for (const [key, limit] of keys) {
    const slot = key.split(':')[0] + ':' + digest(key).slice(0, 3);
    const row = await first(
      db,
      `INSERT INTO vibes_auth.throttles(bucket,hits,expires_at) VALUES($1,1,now()+interval '1 minute')
      ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN vibes_auth.throttles.expires_at<=now() THEN 1 ELSE least(vibes_auth.throttles.hits+1,10000) END,
      expires_at=CASE WHEN vibes_auth.throttles.expires_at<=now() THEN excluded.expires_at ELSE vibes_auth.throttles.expires_at END RETURNING hits`,
      [slot],
    );
    if (row.hits > limit) throw invalid('Too many attempts. Try again in a minute.', 429);
  }
}
function source(req) {
  return req.headers['x-vibes-client-ip'] || req.socket.remoteAddress || 'unknown';
}
export async function createAccounts({ pool, key, origin, operationEnabled = () => true, sendWelcome = resendWelcome() }) {
  const dummy = await hashPassword(randomToken());
  const granted = (req) => principal(pool, req);
  function checkScope(req, user) {
    if (req.headers['x-vibes-account-scope'] !== tag(user.context_id) + '.' + user.context_revision)
      throw Object.assign(invalid('The session changed. Reload and try again.', 409), {
        publicCode: 'PROFILE_CHANGED',
      });
  }
  async function required(req, admin = false) {
    const user = await granted(req);
    if (!user) throw invalid('Sign in to Vibes.', 401);
    if (admin && (user.role !== 'admin' || user.kind !== 'account'))
      throw invalid('Access denied.', 403);
    if (!['GET', 'HEAD'].includes(req.method)) checkScope(req, user);
    return user;
  }
  async function checkPassword(req, name, password) {
    await throttle(pool, [
      ['login-global', 180],
      ['source:' + source(req), 30],
      ['name:' + name, 12],
    ]);
    const row = await first(pool, 'SELECT * FROM vibes_auth.accounts WHERE username_key=$1', [name]);
    const ok = await verifyPassword(password, row?.enabled ? row.verifier : dummy);
    if (!ok || !row?.enabled) throw invalid('Username or password is incorrect.', 401);
    return row;
  }
  async function context(req, res, method) {
    let id = contextId(req);
    const row = await first(pool, `SELECT g.enabled AS "guestAccessEnabled",c.revision
      FROM vibes_auth.guest_access g LEFT JOIN vibes_auth.contexts c ON c.id=$1 AND c.valid_until>now()
      WHERE g.singleton`, [id]);
    if (!row) throw invalid('Guest access status is unavailable.', 503);
    if (row.revision !== null) return json(res, 200, { ...row, contextTag: tag(id) });
    if (method === 'GET') return json(res, 401, { error: 'Browser context expired.' });
    await throttle(pool, [
      ['context-global', 180],
      ['ctx-source:' + source(req), 30],
    ]);
    const raw = randomToken();
    id = digest(raw);
    await transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(121005,52)');
      await db.query(`DELETE FROM vibes_auth.contexts WHERE id IN (SELECT id FROM vibes_auth.contexts
        WHERE valid_until<=now() ORDER BY valid_until LIMIT 200 FOR UPDATE SKIP LOCKED) AND valid_until<=now()`);
      if ((await first(db, 'SELECT count(*)::int AS count FROM vibes_auth.contexts')).count >= 50000)
        throw invalid('Please try again shortly.', 429);
      await db.query('INSERT INTO vibes_auth.contexts(id) VALUES($1)', [id]);
    });
    json(res, 200, { revision: 0, contextTag: tag(id), guestAccessEnabled: row.guestAccessEnabled }, [cookie(contextName, raw, lifetime + 3600)]);
  }
  async function transition(req, res, data, action) {
    const ctx = contextId(req),
      old = sessionId(req);
    const account =
      action === 'login'
        ? await checkPassword(req, normalizedUsername(data.username), data.password)
        : null;
    const exiting = action === 'logout' || action === 'forget-guest';
    const nextToken = randomToken();
    const result = await transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(121005,51)');
      const row = await first(
        db,
        'SELECT revision,last_exit FROM vibes_auth.contexts WHERE id=$1 AND (valid_until>now() OR $2::boolean) FOR UPDATE',
        [ctx, exiting],
      );
      const superseded = () =>
        Object.assign(invalid('Another tab changed this browser session.', 409), {
          publicCode: 'SESSION_SUPERSEDED',
        });
      if (!ctx || data.contextTag !== tag(ctx)) throw superseded();
      const current = await first(
        db,
        'SELECT digest,kind FROM vibes_auth.principals WHERE context_id=$1',
        [ctx],
      );
      if (exiting && !current && row && row.revision === data.revision + 1 && row.last_exit === action) {
        return {
          revision: row?.revision ?? 0,
          cookies: [
            cookie(sessionName, '', 0),
            ...(action === 'forget-guest' ? [cookie(guestName, '', 0)] : []),
          ],
        };
      }
      if (exiting && (!row || row.revision !== data.revision)) throw superseded();
      sameRevision(row, data.revision);
      if (
        exiting &&
        current &&
        (old !== current.digest || (action === 'forget-guest' && current.kind !== 'guest'))
      )
        throw superseded();
      const cookies = [];
      let profile,
        generation = null,
        seconds = lifetime;
      if (account) {
        const live = await first(
          db,
          'SELECT a.generation,p.role FROM vibes_auth.accounts a JOIN public.profiles p ON p.id=a.profile_id WHERE a.profile_id=$1 AND a.username_key=$2 AND a.enabled',
          [account.profile_id, account.username_key],
        );
        if (live?.generation !== account.generation) throw invalid('Sign in again.', 401);
        profile = account.profile_id;
        generation = live.generation;
        if (live.role === 'admin') seconds = 43200;
      } else if (!exiting) {
        const policy = await first(db, 'SELECT enabled FROM vibes_auth.guest_access WHERE singleton');
        if (!policy?.enabled)
          throw Object.assign(invalid('Guest listening is off. Sign in with a Vibes account.', 403), {
            publicCode: 'GUEST_ACCESS_DISABLED',
          });
        profile = guestSubject(req.headers.cookie, key);
        if (
          !profile ||
          !(await first(
            db,
            `SELECT id FROM public.profiles WHERE id=$1 AND subject=$1::uuid::text AND issuer=$2 AND role='member'`,
            [profile, 'urn:ezra-vibes:guest'],
          ))
        ) {
          const resume = issueCookie(key);
          profile = guestSubject(resume.split(';')[0], key);
          await db.query('SELECT vibes_auth.make_guest($1)', [profile]);
          cookies.push(resume);
        }
      }
      await db.query('DELETE FROM vibes_auth.sessions WHERE context_id=$1', [ctx]);
      const updated = await first(
        db,
        `UPDATE vibes_auth.contexts SET revision=revision+1,last_exit=$3,valid_until=now()+make_interval(secs=>$2::int) WHERE id=$1 RETURNING revision`,
        [ctx, exiting ? 1800 : seconds + 1800, exiting ? action : null],
      );
      if (exiting) {
        cookies.push(cookie(sessionName, '', 0));
        if (action === 'forget-guest') cookies.push(cookie(guestName, '', 0));
      } else {
        await db.query(
          `INSERT INTO vibes_auth.sessions(digest,context_id,profile_id,kind,generation,expires_at,verified_at)
          VALUES($1,$2,$3,$4,$5,now()+make_interval(secs=>$6::int),CASE WHEN $4='account' THEN now() END)`,
          [digest(nextToken), ctx, profile, account ? 'account' : 'guest', generation, seconds],
        );
        cookies.push(cookie(sessionName, nextToken, seconds));
      }
      return { revision: updated.revision, cookies };
    });
    json(
      res,
      200,
      { revision: result.revision, destination: exiting ? '/login' : destination(data.returnTo) },
      result.cookies,
    );
  }
  async function handle(req, res, path) {
    const method = req.method;
    const data = ['POST', 'PATCH', 'DELETE'].includes(method) ? await body(req, origin) : {};
    if (path === '/api/auth/context' && ['GET', 'POST'].includes(method))
      return context(req, res, method);
    const action = path.slice('/api/auth/'.length);
    if (method === 'POST' && ['login', 'logout', 'forget-guest', 'guest'].includes(action)) {
      if (action === 'guest')
        await throttle(pool, [
          ['guest-global', 180],
          ['guest-source:' + source(req), 40],
        ]);
      return transition(req, res, data, action);
    }
    if (path === '/api/auth/account') {
      if (!['GET', 'PATCH'].includes(method)) throw invalid('Unavailable.', 404);
      const user = await required(req);
      if (method === 'GET') checkScope(req, user);
      if (user.kind !== 'account') throw invalid('A named account is required.', 403);
      if (method === 'GET') {
        const details = await first(pool, `SELECT a.username,a.email,a.revision FROM vibes_auth.accounts a
          JOIN vibes_auth.principals p ON p.profile_id=a.profile_id
          WHERE p.context_id=$1 AND p.digest=$2 AND p.kind='account' AND p.context_revision=$3`, [contextId(req), sessionId(req), user.context_revision]);
        if (!details) throw invalid('Sign in again.', 401);
        return json(res, 200, details);
      }
      normalizedUsername(data.username);
      const email = normalizedEmail(data.email);
      if (!Number.isSafeInteger(data.revision) || data.revision < 1 || data.revision > 2147483647 || !uuid.test(data.operationId))
        throw invalid('Invalid account edit.');
      const account = await checkPassword(req, user.username.toLowerCase(), data.currentPassword);
      if (account.profile_id !== user.profile_id || account.generation !== user.generation)
        throw invalid('Sign in again.', 401);
      return json(res, 200, await first(pool, 'SELECT * FROM vibes_auth.edit_contact($1,$2,$3,$4,$5,$6)', [
        contextId(req), sessionId(req), data.revision, data.username, email, data.operationId,
      ]));
    }
    if (path === '/api/auth/reauth' || path === '/api/auth/change-password') {
      if (method !== 'POST') throw invalid('Unavailable.', 404);
      const p = await required(req);
      if (p.kind !== 'account') throw invalid('A named account is required.', 403);
      const account = await checkPassword(req, p.username.toLowerCase(), data.currentPassword);
      if (account.profile_id !== p.profile_id || account.generation !== p.generation) throw invalid('Sign in again.', 401);
      if (action === 'reauth') {
        const update = await pool.query(
          `UPDATE vibes_auth.sessions s SET verified_at=now() FROM vibes_auth.principals p WHERE p.digest=s.digest AND p.context_id=$1 AND p.digest=$2 AND p.generation=$3`,
          [contextId(req), sessionId(req), account.generation],
        );
        if (!update.rowCount) throw invalid('Sign in again.', 401);
      } else {
        await edit(
          req,
          p.profile_id,
          action,
          account.revision,
          null,
          await hashPassword(data.password),
          data.operationId,
        );
      }
      return json(res, 200, { ok: true });
    }
    if (!path.startsWith('/api/admin/')) throw invalid('Unavailable.', 404);
    const user = await required(req, true);
    const welcome = /^\/api\/admin\/accounts\/([a-f\d-]+)\/welcome-email$/i.exec(path);
    if (welcome && method === 'POST' && uuid.test(welcome[1])) {
      if (!operationEnabled('accounts.welcome-email')) throw invalid('This operation is unavailable.', 403);
      if (!user.verified_at || Date.now() - new Date(user.verified_at).getTime() > 600000)
        throw Object.assign(invalid('Confirm your current password.', 403), { publicCode: 'REAUTH_REQUIRED' });
      await throttle(pool, [['welcome-owner:' + user.profile_id, 15], ['welcome-target:' + welcome[1], 6]]);
      return json(res, 200, await sendAccountWelcome({
        pool, send: sendWelcome, origin, session: sessionId(req), context: contextId(req),
        actor: user.profile_id, target: welcome[1], data,
      }));
    }
    if (path === '/api/admin/guest-access') {
      if (!operationEnabled('accounts.guest-access')) throw invalid('This operation is unavailable.', 403);
      if (method === 'GET') {
        const policy = await first(pool, 'SELECT enabled,revision FROM vibes_auth.guest_access WHERE singleton');
        if (!policy) throw invalid('Guest access status is unavailable.', 503);
        return json(res, 200, policy);
      }
      if (method !== 'PATCH') throw invalid('Unavailable.', 404);
      if (typeof data.enabled !== 'boolean' || !Number.isInteger(data.revision) || data.revision < 1 || data.revision > 2147483647)
        throw invalid('Invalid guest access setting.');
      const changed = await first(pool, 'SELECT * FROM vibes_auth.set_guest_access($1,$2,$3,$4)', [
        contextId(req), sessionId(req), data.revision, data.enabled,
      ]);
      return json(res, 200, changed);
    }
    const receipt = /^\/api\/admin\/account-operations\/([a-f\d-]{36})$/.exec(path);
    if (receipt && method === 'GET' && uuid.test(receipt[1])) {
      const result = await first(
        pool,
        'SELECT target,action,result_revision FROM vibes_auth.audit WHERE actor=$1 AND operation_id=$2',
        [user.profile_id, receipt[1]],
      );
      if (!result) throw invalid('This operation has no confirmed receipt.', 404);
      return json(res, 200, result);
    }
    if (path === '/api/admin/accounts' && method === 'GET') {
      const params = new URL(req.url, origin).searchParams;
      const q = (params.get('q') || '').slice(0, 40).toLowerCase(),
        after = (params.get('after') || '').slice(0, 40);
      const state = params.get('state') || 'all';
      const { rows } = await pool.query(
        `SELECT a.profile_id AS id,a.username,a.email,CASE WHEN a.profile_id=$4 THEN 'admin' ELSE 'member' END AS role,a.enabled,a.revision FROM vibes_auth.accounts a
        WHERE strpos(a.username_key,$1)>0 AND a.username_key>$2 AND ($3='all' OR a.enabled=($3='enabled')) ORDER BY a.username_key LIMIT 31`,
        [q, after, state, user.profile_id],
      );
      return json(res, 200, {
        accounts: rows.slice(0, 30),
        after: rows.length > 30 ? rows[29].username.toLowerCase() : null,
      });
    }
    if (path === '/api/admin/account-activity' && method === 'GET') {
      const { rows } = await pool.query(
        `SELECT a.action,COALESCE(u.username,'Deleted listener') AS actor,COALESCE(t.username,'Deleted listener') AS target,a.created_at FROM vibes_auth.audit a LEFT JOIN vibes_auth.accounts u ON u.profile_id=a.actor LEFT JOIN vibes_auth.accounts t ON t.profile_id=a.target ORDER BY a.id DESC LIMIT 50`,
      );
      return json(res, 200, { events: rows });
    }
    const isCreate = path === '/api/admin/accounts' && method === 'POST';
    const match = /^\/api\/admin\/accounts\/([a-f\d-]+)(?:\/(reset-password|status))?$/i.exec(path);
    const target = match?.[1];
    let actionName;
    if (isCreate) {
      actionName = 'create';
    } else {
      if (!target || !uuid.test(target)) throw invalid('Unavailable.', 404);
      const command = match[2];
      if (method === 'DELETE' && !command) actionName = 'delete';
      else if (command === 'reset-password' && method === 'POST') actionName = 'reset';
      else if (command === 'status' && method === 'PATCH' && typeof data.enabled === 'boolean')
        actionName = data.enabled ? 'enable' : 'disable';
      else throw invalid('Unavailable.', 404);
    }
    if (!operationEnabled('accounts.' + actionName)) throw invalid('This operation is unavailable.', 403);
    if (!user.verified_at || Date.now() - new Date(user.verified_at).getTime() > 600000)
      throw Object.assign(invalid('Confirm your current password.', 403), {
        publicCode: 'REAUTH_REQUIRED',
      });
    if (isCreate) {
      normalizedUsername(data.username);
      const email = normalizedEmail(data.email);
      if (!uuid.test(data.targetId)) throw invalid('Invalid target.');
      return json(
        res,
        201,
        await edit(
          req,
          data.targetId,
          'create',
          null,
          data.username,
          await hashPassword(data.password),
          data.operationId,
          email,
        ),
      );
    }
    if (actionName === 'delete') {
      if (!Number.isInteger(data.revision) || data.revision < 1 || data.revision > 2147483647 || !uuid.test(data.operationId))
        throw invalid('Invalid deletion request.');
      normalizedUsername(data.confirmUsername);
      return json(res, 200, await first(pool, 'SELECT * FROM vibes_auth.delete_account($1,$2,$3,$4,$5,$6)', [
        contextId(req), sessionId(req), target, data.revision, data.confirmUsername, data.operationId,
      ]));
    }
    if (actionName === 'reset')
      return json(
        res,
        200,
        await edit(
          req,
          target,
          'reset',
          data.revision,
          null,
          await hashPassword(data.password),
          data.operationId,
        ),
      );
    return json(res, 200, await edit(req, target, actionName, data.revision, null, null, data.operationId));
  }
  async function edit(req, id, action, revision, username, verifier, op, email = null) {
    if (!uuid.test(op) || (action !== 'create' && !Number.isSafeInteger(revision)))
      throw invalid('Invalid edit.');
    return first(pool, 'SELECT * FROM vibes_auth.edit_account($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
      contextId(req),
      sessionId(req),
      action,
      id,
      revision,
      username,
      verifier,
      op,
      email,
    ]);
  }
  function error(res, e) {
    if (e.code === '23503' && e.constraint === 'admin_publication_requests_requester_id_fkey')
      return json(res, 409, {error:'This account has a retained administrator publication record. Use Disable account to end access.', code:'PROTECTED_ACCOUNT'});
    if (e.code === 'VG403')
      return json(res, 403, {error:'Guest listening is off. Sign in with a Vibes account.', code:'GUEST_ACCESS_DISABLED'});
    if (e.code === 'VG409')
      return json(res, 409, {error:'Guest access changed. Review the current setting.', code:'GUEST_ACCESS_CHANGED'});
    if (e.code === 'VA409' && e.message === 'protected admin') {
      return json(res, 409, { error: 'This account is protected from administrative edits.', code: 'PROTECTED_ACCOUNT' });
    }
    const state = { VA401: 401, VA402: 403, VA403: 403, VA409: 409, VA422: 422, 23505: 409 };
    const status = e.statusCode || state[e.code] || 503;
    const message = e.statusCode
      ? e.message
      : {
          401: 'Sign in again.',
          403: 'Confirm your access.',
          409: 'This account has changed or the username is taken.',
          503: 'Vibes is temporarily unavailable.',
        }[status] || 'Invalid request.';
    json(res, status, {
      error: message,
      code: e.publicCode || (e.code === 'VA402' ? 'REAUTH_REQUIRED' : undefined),
    });
  }
  return { handle, required, error, granted, contextTag: (req) => tag(contextId(req)) };
}
