import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { invalid, verifyPassword } from './password.mjs';

const unavailable = () => invalid('Welcome email could not be confirmed. Retry this send.', 503);

// Only the TCP destination changes. HTTP Host, TLS SNI and certificate
// verification all use the provider's hostname end to end.
function postThroughRelay(url, options, relay) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: options.method, headers: options.headers, signal: options.signal,
      lookup: (_hostname, lookupOptions, callback) => lookup(relay, lookupOptions, callback),
    }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 16384) response.destroy(unavailable());
        else chunks.push(chunk);
      });
      response.on('end', () => resolve({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

export function resendWelcome({ env = process.env, request, secret = readFile } = {}) {
  const post = request || (env.VIBES_RESEND_TLS_RELAY
    ? (url, options) => postThroughRelay(url, options, env.VIBES_RESEND_TLS_RELAY)
    : fetch);
  return async ({ username, password, email, origin, operationId }) => {
    if (!env.VIBES_MAIL_FROM) throw invalid('Welcome email is unavailable.', 503);
    const link = new URL('/login', origin).href;
    const text = [
      'Welcome to Vibes!',
      'Your listener account is ready. Sign in to play stations, save playlists, and pick up your audiobooks where you left off.',
      'Sign in at ' + link,
      'Username: ' + username + '\nPassword: ' + password,
      'You can change your password anytime from Account. Keep this message private.',
      'Enjoy listening,\nThe Vibes team',
    ].join('\n\n');
    try {
      const key = (await secret(env.VIBES_RESEND_KEY_FILE || '/etc/ezra-vibes/resend-key', 'utf8')).trim();
      if (!key) throw unavailable();
      const response = await post('https://api.resend.com/emails', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(7000),
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'vibes-welcome/' + operationId,
        },
        body: JSON.stringify({ from: env.VIBES_MAIL_FROM, to: [email], subject: 'Welcome to Vibes — your sign-in details', text }),
      });
      if (!response.ok || typeof (await response.json()).id !== 'string') throw unavailable();
    } catch {
      // Provider errors can echo submitted fields. Only a fixed error leaves the transport.
      throw unavailable();
    }
  };
}

export async function sendAccountWelcome({ pool, send, origin, session, context, actor, target, data }) {
  const { password, revision, operationId } = data;
  if (!Number.isInteger(revision) || revision < 1 || revision > 2147483647 ||
      !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(operationId))
    throw invalid('Invalid welcome email request.');
  const { rows: [account] } = await pool.query(
    `SELECT a.verifier FROM vibes_auth.accounts a JOIN public.profiles p ON p.id=a.profile_id
      WHERE a.profile_id=$1 AND a.revision=$2 AND a.enabled AND a.email IS NOT NULL AND p.role='member'`,
    [target, revision],
  );
  if (!account) throw invalid('Review the account and email address before sending.', 409);
  if (!(await verifyPassword(password, account.verifier))) throw invalid('Enter this listener’s current password.');
  const { rows: [recipient] } = await pool.query('SELECT * FROM vibes_auth.prepare_welcome($1,$2,$3,$4,$5)',
    [context, session, target, revision, operationId]);
  if (!recipient.sent) {
    await send({ username: recipient.username, email: recipient.email, password: password.normalize('NFC'), origin, operationId });
    await pool.query('SELECT vibes_auth.finish_welcome($1,$2)', [actor, operationId]);
  }
  return { sent: true };
}
