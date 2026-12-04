import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, validatePassword, normalizedEmail, normalizedUsername } from './password.mjs';

test('password verifiers are salted Argon2id records with NFC equivalence', async () => {
  const secret = 'A long musical prelude in E\u0301';
  const first = await hashPassword(secret);
  assert.match(first, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.notEqual(first, await hashPassword(secret));
  assert.equal(await verifyPassword(secret.normalize('NFC'), first), true);
  assert.equal(await verifyPassword(secret + '!', first), false);
  assert.equal(await verifyPassword(secret, first.replace('m=19456', 'm=999999')), false);
});
test('credential boundaries and ordinary names', () => {
  assert.equal(normalizedUsername('Night.Owl'), 'night.owl');
  for (const value of [' owl', 'üser', 'x', 'A'.repeat(41)])
    assert.throws(() => normalizedUsername(value));
  for (const value of ['short', 'a'.repeat(129), 'password123456789'])
    assert.throws(() => validatePassword(value));
  assert.doesNotThrow(() => validatePassword('🎵'.repeat(16) + ' different'));
});

test('requires a single deliverable mailbox and normalizes its domain', () => {
  assert.equal(normalizedEmail(' Family+Vibes@EXAMPLE.org '), 'Family+Vibes@example.org');
  for (const value of [undefined, '', 'a@', 'user@example', 'a..b@example.org', '@example.org',
    'a@bad-.org', 'a@.org', 'a@b.org,c@d.org', 'a@b.org\n', 'a'.repeat(65) + '@b.org',
    'mail@' + 'd'.repeat(64) + '.org'])
    assert.throws(() => normalizedEmail(value));
});
