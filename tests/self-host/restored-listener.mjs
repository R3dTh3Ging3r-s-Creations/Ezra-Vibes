// Verify a restored installation using a private receipt from browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.VIBES_TEST_ORIGIN);
assert.equal(origin.protocol, 'https:');
assert(['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), 'Provide an isolated HTTPS origin');
const fixture = JSON.parse(await readFile(process.env.VIBES_TEST_RECEIPT, 'utf8'));
assert(fixture.username && fixture.password && fixture.bookId && fixture.chapterId && fixture.positionMs > 0);
const bookPath = '/audiobooks/' + encodeURIComponent(fixture.bookId);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Username', {exact:true}).fill(fixture.username);
  await page.getByLabel('Password', {exact:true}).fill(fixture.password);
  await page.getByRole('button', {name:'Sign in', exact:true}).click();
  await page.getByRole('link', {name:'Account', exact:true}).waitFor();
  const sessionResponse = await page.request.get('/api/session');
  assert.equal(sessionResponse.status(), 200);
  const session = await sessionResponse.json();
  assert.equal(session.profileId, fixture.profileId);
  assert.equal(session.role, 'member');
  assert.equal((await page.request.get('/api/admin/accounts')).status(), 403);
  await page.goto(bookPath);
  const bookResponse = await page.request.get('/api' + bookPath, {headers:{'X-Expected-Profile-Id':session.profileId}});
  assert.equal(bookResponse.status(), 200);
  const book = await bookResponse.json();
  assert.equal(book.progress.chapterId, fixture.chapterId);
  assert.equal(book.progress.positionMs, fixture.positionMs);
  const chapter = book.chapters.find(item => item.id === fixture.chapterId);
  assert.equal(chapter.title, 'Test chapter two');
  await page.getByRole('heading', {name:chapter.title, exact:true}).waitFor();
  const audio = page.locator('audio[data-audiobook-player]');
  const position = () => audio.evaluate(el => el.currentTime * 1000);
  const offset = chapter.startMs + fixture.positionMs;
  await expect.poll(position).toBeCloseTo(offset, -2);
  await page.getByRole('region', {name:'Audiobook player'}).getByRole('button', {name:'Play audiobook', exact:true}).click();
  await expect.poll(position).toBeGreaterThan(offset + 500);
  assert.equal(await audio.evaluate(el => el.paused), false);
  console.log('PASS separate restore: existing listener signed in, owner API refused, saved chapter and offset matched, and playback advanced from that position');
} finally {
  await browser.close();
}
