import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(argon2);
const prefix = '$argon2id$v=19$m=19456,t=2,p=1$';
const common = new Set([
  'password123456789',
  'passwordpassword',
  'passwordpasswordpassword',
  '123456789012345',
  '1234567890123456',
  '12345678901234567890',
  'qwertyuiopasdfghjkl',
  'qwertyuiopasdfgh',
  'letmeinletmeinletmein',
  'changemechangeme',
  'correct horse battery staple',
]);
export function invalid(message, statusCode = 422) {
  return Object.assign(new Error(message), { statusCode });
}
export function normalizedUsername(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{3,40}$/.test(value))
    throw invalid('Use 3–40 letters, numbers, dots, underscores or hyphens.');
  return value.toLowerCase();
}
export function normalizedEmail(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value))
    throw invalid('Enter a valid email address.');
  const email = value.trim();
  const [local, domain, extra] = email.split('@');
  const localPart = /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
  const domainLabel = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  if (email.length > 254 || local.length > 64 || !localPart.test(local) ||
      extra !== undefined || !domain?.includes('.') || !domain.split('.').every(label => domainLabel.test(label)))
    throw invalid('Enter a valid email address.');
  return local + '@' + domain.toLowerCase();
}
export function validatePassword(value) {
  if (typeof value !== 'string') throw invalid('Enter a password.');
  const password = value.normalize('NFC');
  const length = [...password].length;
  if (length < 15 || length > 128) throw invalid('Use a password of 15–128 characters.');
  if (common.has(password.toLowerCase()) || /^(.)\1+$/su.test(password))
    throw invalid('Choose a less common password.');
  return password;
}
let active = 0;
async function digest(password, nonce) {
  if (active >= 2) throw invalid('Try again shortly.', 429);
  active++;
  const message = Buffer.from(password);
  try {
    return await derive('argon2id', {
      message,
      nonce,
      parallelism: 1,
      tagLength: 32,
      memory: 19456,
      passes: 2,
    });
  } finally {
    message.fill(0);
    active--;
  }
}
export async function hashPassword(input) {
  const password = validatePassword(input);
  const salt = randomBytes(16);
  const tag = await digest(password, salt);
  return prefix + salt.toString('base64url') + '$' + tag.toString('base64url');
}
export async function verifyPassword(input, encoded) {
  if (
    typeof input !== 'string' ||
    [...input].length > 256 ||
    typeof encoded !== 'string' ||
    !encoded.startsWith(prefix)
  )
    return false;
  const match = /^([\w-]{22})\$([\w-]{43})$/.exec(encoded.slice(prefix.length));
  if (!match) return false;
  const computed = await digest(input.normalize('NFC'), Buffer.from(match[1], 'base64url'));
  return timingSafeEqual(computed, Buffer.from(match[2], 'base64url'));
}
