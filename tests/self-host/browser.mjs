// Runs against a disposable local installation containing the generated media.
// Invoke from its Compose directory with the same project name and .env file.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.VIBES_TEST_ORIGIN);
assert.equal(origin.protocol, 'https:');
assert(['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), 'A loopback test installation is required');
const project = process.env.COMPOSE_PROJECT_NAME;
assert.match(project || '', /^vibes-qa-[a-z0-9-]+$/, 'Use a dedicated vibes-qa-* Compose project');
const owner = JSON.parse(await readFile(process.env.VIBES_TEST_OWNER_FILE, 'utf8'));
assert(owner.username && owner.password, 'Provide a private JSON file with the test owner username and password');
const listener = { username: 'listener-' + randomUUID().slice(0, 8), password: randomUUID() };
const compose = (...args) => execFileSync('docker', ['compose', '-p', project, ...args], { stdio: ['ignore', 'inherit', 'inherit'] });

const browser = await chromium.launch();
const externalOrigins = new Set();
async function separatePage() {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true });
  context.on('request', request => {
    const url = new URL(request.url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin.origin) externalOrigins.add(url.origin);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  return page;
}
async function signIn(page, account) {
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(account.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Account', exact: true }).waitFor();
}
async function getJson(page, path, profileId) {
  const response = await page.request.get(path, profileId ? {headers:{'X-Expected-Profile-Id':profileId}} : {});
  assert.equal(response.status(), 200, path);
  return response.json();
}
async function setGuests(ownerPage, enabled) {
  const button = ownerPage.getByRole('button', { name: 'Turn ' + (enabled ? 'on' : 'off') + ' guest access', exact: true });
  const opposite = ownerPage.getByRole('button', { name: 'Turn ' + (enabled ? 'off' : 'on') + ' guest access', exact: true });
  await button.or(opposite).waitFor();
  if (await button.isVisible()) {
    await button.click();
    await ownerPage.getByRole('button', { name: enabled ? 'Confirm turn on' : 'Confirm turn off', exact: true }).click();
    await opposite.waitFor();
  }
}

try {
  const admin = await separatePage();
  await signIn(admin, owner);
  const ownerSession = await getJson(admin, '/api/session');
  assert.equal(ownerSession.role, 'admin');
  await admin.getByRole('link', { name: 'Account', exact: true }).click();
  await admin.getByRole('link', { name: /^Admin/ }).click();
  await admin.getByRole('button', { name: 'Add account', exact: true }).click();
  await admin.getByLabel('Username', { exact: true }).fill(listener.username);
  await admin.getByLabel('Email address').fill(listener.username + '@example.invalid');
  await admin.getByLabel('Starting password', { exact: true }).fill(listener.password);
  await admin.getByRole('button', { name: 'Create account', exact: true }).click();
  await admin.getByRole('button', { name: 'Manage ' + listener.username, exact: true }).waitFor();
  const member = await separatePage();
  await signIn(member, listener);
  const session = await getJson(member, '/api/session');
  assert.equal(session.role, 'member');
  assert.notEqual(session.profileId, ownerSession.profileId);
  await member.goto('/account');
  await member.getByRole('button', { name: 'Edit account details' }).waitFor();
  assert.equal(await member.getByRole('link', {name: /^Admin/}).count(), 0);
  assert.equal((await member.request.get('/api/admin/accounts')).status(), 403);
  const denied = await member.evaluate(async ({contextTag, contextRevision}) => (await fetch('/api/admin/accounts', {
    method: 'POST', headers: {'Content-Type':'application/json', 'X-Vibes-Account-Scope': contextTag + '.' + contextRevision},
    body: JSON.stringify({username:'unauthorized', email:'unauthorized@example.invalid', password:crypto.randomUUID(), targetId:crypto.randomUUID(), operationId:crypto.randomUUID()}),
  })).status, session);
  assert.equal(denied, 403);
  console.log('PASS owner created a listener; independent listener session denied account reads and account creation');

  await setGuests(admin, true);
  const guest = await separatePage();
  // Exercise a fresh guest choice when its first request never reaches the server.
  let interruptedChoice = false;
  await guest.route('**/api/auth/guest', route => {
    interruptedChoice = true;
    return route.abort('internetdisconnected');
  }, {times:1});
  let interruptedContext = false;
  await guest.route('**/api/auth/context', route => {
    interruptedContext = true;
    return route.abort('internetdisconnected');
  }, {times:1});
  await guest.goto('/login');
  await guest.getByRole('button', { name:'Continue as guest', exact:true }).click();
  await guest.getByRole('link', { name:'Account', exact:true }).waitFor();
  assert.equal((await getJson(guest, '/api/session')).principalKind, 'guest');
  assert.equal((await guest.request.get('/api/admin/accounts')).status(), 403);
  assert(interruptedContext && interruptedChoice);
  // A response can also be lost after the guest cookies have been received.
  const confirmed = await separatePage();
  await confirmed.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0] === '/api/auth/guest' && response.ok) {
        sessionStorage.setItem('tested-guest-response-loss','yes');
        throw new TypeError('Simulated network change after guest admission');
      }
      return response;
    };
  });
  await confirmed.goto('/login');
  await confirmed.getByRole('button',{name:'Continue as guest', exact:true}).click();
  await confirmed.getByRole('link',{name:'Account',exact:true}).waitFor();
  assert.equal(await confirmed.evaluate(() => sessionStorage.getItem('tested-guest-response-loss')), 'yes');
  assert.equal((await getJson(confirmed,'/api/session')).contextRevision, 1);
  console.log('PASS interrupted context and guest admission recovered, including a lost response after commit');
  await setGuests(admin, false);
  assert.equal((await guest.request.get('/api/session')).status(), 401);
  const visitor = await separatePage();
  await visitor.goto('/login');
  await visitor.getByText('Guest access is off. Sign in with a Vibes account to listen.', {exact:true}).waitFor();
  assert.equal(await visitor.getByRole('button',{name:'Continue as guest'}).count(), 0);
  assert.equal((await getJson(member, '/api/session')).profileId, session.profileId);
  console.log('PASS owner enabled guest entry, then disabled it; old guest lost access, new visitor required sign-in, listener remained signed in');

  const revisions = await getJson(member, '/api/library/catalog-revisions', session.profileId);
  for (const kind of ['music', 'audiobooks']) assert.match(revisions[kind], /^[a-f0-9]{64}$/, 'Missing scan revision for ' + kind);
  await member.goto('/music?view=songs');
  await member.getByRole('button',{name:'Play Vibes Fixture Track',exact:true}).click();
  await member.waitForFunction(() => [...document.querySelectorAll('audio')].some(a => !a.paused && a.currentTime > 0.5 && a.currentSrc.includes('/api/media/')));
  console.log('PASS synthetic MP3 decoded and advanced in Chromium');

  await member.goto('/audiobooks');
  await member.getByRole('link',{name:'Vibes Test Book',exact:true}).first().click();
  const bookUrl = new URL(member.url());
  const bookApi = '/api' + bookUrl.pathname;
  const book = await getJson(member, bookApi, session.profileId);
  assert.deepEqual(book.chapters.map(c => c.title), ['Test chapter one', 'Test chapter two']);
  const [first, second] = book.chapters;
  assert.equal(first.startMs, 0);
  assert.equal(first.endMs, second.startMs);
  assert(second.startMs > 0 && (second.endMs === null || second.endMs > second.startMs));
  const readCurrent = () => member.locator('audio[data-audiobook-player]').evaluate(a => a.currentTime * 1000);
  const bookPlayer = member.getByRole('region',{name:'Audiobook player',exact:true});
  await bookPlayer.getByRole('button',{name:'Play audiobook',exact:true}).click();
  await member.waitForFunction(() => {const a=document.querySelector('audio[data-audiobook-player]'); return a && !a.paused && a.currentTime > 0.4;});
  assert(await readCurrent() < second.startMs);
  await bookPlayer.getByRole('button',{name:'Pause audiobook',exact:true}).click();
  await member.getByRole('button',{name:'Listen to Test chapter two',exact:true}).click();
  await expect.poll(readCurrent).toBeGreaterThanOrEqual(second.startMs - 50);
  await bookPlayer.getByRole('button',{name:'Play audiobook',exact:true}).click();
  await member.waitForFunction(start => {const a=document.querySelector('audio[data-audiobook-player]'); return a && !a.paused && a.currentTime*1000 > start + 550;}, second.startMs);
  await bookPlayer.getByRole('button',{name:'Pause audiobook',exact:true}).click();
  await expect.poll(async () => (await getJson(member, bookApi, session.profileId)).progress?.positionMs ?? 0).toBeGreaterThan(350);
  const saved = (await getJson(member, bookApi, session.profileId)).progress;
  assert.equal(saved.chapterId, second.id); assert.equal(saved.completed, false);
  console.log('PASS played both synthetic M4B chapters; saved chapter 2 at ' + saved.positionMs + ' ms');
  for (const context of browser.contexts()) await context.close();

  compose('stop', 'web', 'runtime', 'scan-worker', 'db');
  compose('up', '-d', '--wait', 'db', 'scan-worker', 'runtime', 'web');
  const fresh = await separatePage();
  await signIn(fresh, listener);
  let interruptedBook = false;
  await fresh.route('**' + bookApi, route => {
    interruptedBook = true;
    return route.abort('internetdisconnected');
  }, {times:1});
  await fresh.goto(bookUrl.href);
  const persisted = (await getJson(fresh, bookApi, session.profileId)).progress;
  assert.equal(persisted.chapterId, second.id);
  assert(Math.abs(persisted.positionMs - saved.positionMs) < 150, 'Persisted position differs after restart');
  await fresh.getByRole('heading',{name:'Test chapter two',exact:true}).waitFor();
  await expect.poll(() => fresh.locator('audio[data-audiobook-player]').evaluate(a => a.currentTime*1000), {timeout:20000}).toBeCloseTo(second.startMs + persisted.positionMs, -2);
  assert(interruptedBook);
  await fresh.getByRole('region',{name:'Audiobook player'}).getByRole('button',{name:'Play audiobook',exact:true}).click();
  await expect.poll(() => fresh.locator('audio[data-audiobook-player]').evaluate(a => a.currentTime*1000))
    .toBeGreaterThan(second.startMs + persisted.positionMs + 350);
  await fresh.getByRole('region',{name:'Audiobook player'}).getByRole('button',{name:'Pause audiobook',exact:true}).click();
  await expect.poll(async () => (await getJson(fresh, bookApi, session.profileId)).progress.positionMs)
    .toBeGreaterThan(persisted.positionMs + 250);
  const finalProgress = (await getJson(fresh, bookApi, session.profileId)).progress;
  console.log('PASS interrupted audiobook load resumed and played from the saved offset');
  const newGuest = await separatePage();
  await newGuest.goto('/login');
  await newGuest.getByText('Guest access is off. Sign in with a Vibes account to listen.', {exact:true}).waitFor();
  if (process.env.VIBES_TEST_RECEIPT) {
    await writeFile(process.env.VIBES_TEST_RECEIPT, JSON.stringify({
      ...listener, profileId: session.profileId, bookId: book.id, chapterId: second.id, positionMs: finalProgress.positionMs,
    }), { flag: 'wx', mode: 0o600 });
  }
  console.log('PASS restarted PostgreSQL, runtime and web; a new browser profile resumed the saved chapter and offset, guest policy persisted');
  assert.deepEqual([...externalOrigins], [], 'Browser contacted an origin outside this installation');
  console.log('PASS all browser HTTP requests stayed on the isolated installation origin');
} finally {
  await browser.close();
}
