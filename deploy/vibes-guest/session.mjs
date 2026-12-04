import {createHmac, randomUUID, timingSafeEqual} from 'node:crypto';

export const cookieName = '__Host-vibes-guest';
export const lifetime = 30 * 24 * 60 * 60;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sign(payload, key) {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

export function issueCookie(key, now = Date.now()) {
  const payload = randomUUID() + '.' + (Math.floor(now / 1000) + lifetime);
  return cookieName + '=' + payload + '.' + sign(payload, key)
    + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + lifetime;
}

export function guestSubject(header, key, now = Date.now()) {
  const values = (header ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(cookieName + '='));
  if (values.length !== 1) return null;
  const [id, expires, mac, ...extra] = values[0].slice(cookieName.length + 1).split('.');
  if (extra.length || !uuid.test(id) || !/^\d{10}$/.test(expires) || !/^[\w-]{43}$/.test(mac)) return null;
  const time = Math.floor(now / 1000);
  if (+expires <= time || +expires > time + lifetime) return null;
  return timingSafeEqual(Buffer.from(mac), Buffer.from(sign(id + '.' + expires, key))) ? id : null;
}
