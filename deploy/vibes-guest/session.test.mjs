import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import {guestSubject, issueCookie, lifetime} from './session.mjs';

test('guest credentials identify one browser and expire at the signed deadline', () => {
  const key = randomBytes(32);
  const now = Date.UTC(2026, 0, 1);
  const header = issueCookie(key, now);
  assert.match(header, /; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
  const cookie = header.split(';')[0];
  const subject = guestSubject(cookie, key, now);
  assert.ok(subject);
  assert.notEqual(guestSubject(issueCookie(key, now).split(';')[0], key, now), subject);
  assert.equal(guestSubject(cookie, key, now + lifetime * 1000), null);
  assert.equal(guestSubject(cookie, randomBytes(32), now), null);
  assert.equal(guestSubject(cookie + '; ' + cookie, key, now), null);
});
