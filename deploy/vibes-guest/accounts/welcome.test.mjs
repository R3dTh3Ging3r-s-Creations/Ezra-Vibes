import test from 'node:test';
import assert from 'node:assert/strict';
import { resendWelcome } from './welcome.mjs';

const message = {
  email: 'listener@example.test', username: 'listener', password: 'only-for-the-fixture',
  origin: 'https://vibes.example.test', operationId: 'b466771e-6eae-46e3-96bc-6a6555d4712d',
};
const env = { VIBES_MAIL_FROM: 'Vibes <sender@example.test>' };

test('welcome delivery uses the saved address, regular login, and a stable provider key', async () => {
  const send = resendWelcome({env, secret: async () => 'test-key', request: async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.headers['Idempotency-Key'], 'vibes-welcome/' + message.operationId);
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.ok(!options.body.includes(message.password));
    assert.deepEqual(body.to, [message.email]);
    assert.equal(body.from, env.VIBES_MAIL_FROM);
    for (const text of ['Welcome to Vibes!', message.origin + '/login', 'Username: listener'])
      assert.ok(body.text.includes(text));
    return Response.json({id: 'fake-mail-id'});
  }});
  await send(message);
});

test('provider, failed receipt, and missing-secret errors do not return credentials', async () => {
  for (const request of [
    async () => { throw new Error(message.password); },
    async () => Response.json({error: message.password}, { status: 429 }),
    async () => Response.json({error: message.password}),
  ]) {
    await assert.rejects(resendWelcome({env, secret: async () => 'test-key', request})(message),
      {statusCode: 503, message: 'Welcome email could not be confirmed. Retry this send.'});
  }
  await assert.rejects(resendWelcome({env, secret: async () => { throw new Error('secret path'); }})(message),
    {statusCode: 503, message: 'Welcome email could not be confirmed. Retry this send.'});
});
