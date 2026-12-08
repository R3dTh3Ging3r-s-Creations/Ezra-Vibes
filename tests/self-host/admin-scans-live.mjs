// Run only against a disposable local install with its worker running and a small synthetic library.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.VIBES_TEST_ORIGIN);
assert.equal(origin.protocol, 'https:');
assert(['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname));
assert.match(process.env.COMPOSE_PROJECT_NAME || '', /^vibes-qa-[a-z0-9-]+$/);
const owner = JSON.parse(await readFile(process.env.VIBES_TEST_OWNER_FILE, 'utf8'));
const listener = {username:'scan-listener-' + randomUUID().slice(0,8),password:randomUUID()};
const path = '/api/admin/library/scans';
const browser = await chromium.launch();
try {
  const page = () => browser.newPage({baseURL:origin.origin,ignoreHTTPSErrors:true});
  async function signIn(user) {
    const tab = await page();
    await tab.goto('/login');
    await tab.getByLabel('Username',{exact:true}).fill(user.username);
    await tab.getByLabel('Password',{exact:true}).fill(user.password);
    await tab.getByRole('button',{name:'Sign in',exact:true}).click();
    await expect(tab.getByRole('link',{name:'Account',exact:true})).toBeVisible();
    return tab;
  }
  async function assertDenied(tab,session,expected) {
    const statuses = await tab.evaluate(async ({path,session}) => {
      const headers = {'Content-Type':'application/json'};
      if (session) {
        headers['X-Expected-Profile-Id'] = session.profileId;
        headers['X-Vibes-Account-Scope'] = session.contextTag + '.' + session.contextRevision;
      }
      return [(await fetch(path,{headers})).status,(await fetch(path,{
        method:'POST',headers,body:JSON.stringify({selection:'music',requestId:crypto.randomUUID()}),
      })).status];
    },{path,session});
    assert.deepEqual(statuses,[expected,expected]);
    return statuses;
  }
  const anonymous = await page();
  await anonymous.goto('/login');
  await assertDenied(anonymous,null,401);
  const admin = await signIn(owner);
  await admin.goto('/admin/accounts');
  await admin.getByRole('button',{name:'Add account',exact:true}).click();
  await admin.getByLabel('Username',{exact:true}).fill(listener.username);
  await admin.getByLabel('Email address').fill(listener.username+'@example.invalid');
  await admin.getByLabel('Starting password',{exact:true}).fill(listener.password);
  await admin.getByRole('button',{name:'Create account',exact:true}).click();
  await expect(admin.getByRole('button',{name:'Manage '+listener.username,exact:true})).toBeVisible();
  const member = await signIn(listener);
  const memberSession = await (await member.request.get('/api/session')).json();
  assert.equal(memberSession.role,'member');
  await assertDenied(member,memberSession,403);
  await member.goto('/admin/library');
  await expect(member.getByRole('button',{name:'Scan Library',exact:true})).toHaveCount(0);
  await admin.getByRole('link',{name:'Library scans',exact:true}).click();
  await admin.getByLabel('Library to scan').selectOption('music');
  const receiptPromise = admin.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await admin.getByRole('button',{name:'Scan Library',exact:true}).click();
  const receipt = await receiptPromise;
  assert.equal(receipt.status(),202);
  const {jobs:[accepted]} = await receipt.json();
  assert.equal(accepted.kind,'music');
  await expect(admin.getByRole('status')).toHaveText('Scan request accepted.');
  await admin.reload();
  const ownerSession = await (await admin.request.get('/api/session')).json();
  const status = async () => {
    const response = await admin.request.get(path,{headers:{'X-Expected-Profile-Id':ownerSession.profileId}});
    assert.equal(response.status(),200);
    return (await response.json()).jobs.find(job=>job.id===accepted.id);
  };
  await expect.poll(async ()=>(await status())?.status,{timeout:300000,intervals:[500,1500,3000]}).toBe('finished');
  const finished = await status();
  const row = admin.locator('article').filter({has: admin.locator('time[datetime="'+accepted.createdAt+'"]')});
  await expect(row.getByRole('heading',{name:'Music · Finished',exact:true})).toBeVisible({timeout:15000});
  const expectedCounts = ['checked','added','updated','skipped'].filter(key => finished[key] != null)
    .map(key => finished[key].toLocaleString('en-US'));
  await expect(row.locator('dd')).toHaveText(expectedCounts);
  console.log(JSON.stringify({anonymous:[401,401],listener:[403,403],accepted:receipt.status(),
    id:accepted.id,afterReload:finished.status,checked:finished.checked,added:finished.added,
    updated:finished.updated,skipped:finished.skipped}));
} finally {
  await browser.close();
}
