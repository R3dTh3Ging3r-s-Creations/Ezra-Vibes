// Run with node tests/self-host/admin-scans.mjs after installing workspace dependencies.
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'vite';
import { chromium, expect } from '@playwright/test';

const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const fixture = await mkdtemp(path.join(web, '.scan-ui-test-'));
let browser;
try {
  await writeFile(path.join(fixture, 'index.html'), '<div id="root"></div><script type="module" src="./entry.tsx"></script>');
  await writeFile(path.join(fixture, 'entry.tsx'), `
    import {createRoot} from 'react-dom/client';
    import ScanLibrary from '../src/admin/ScanLibrary';
    import {setAccountScope} from '../src/app/local-account-api';
    const user = {profileId:'test-owner', contextTag:'scan-test', contextRevision:1};
    setAccountScope(user);
    createRoot(document.querySelector('#root')).render(<ScanLibrary user={user} />);
  `);
  await build({root: fixture, configFile: false, logLevel: 'warn',
    define: {'import.meta.env.VITE_VIBES_ACCOUNTS': '"true"'}});
  browser = await chromium.launch();
  const page = await browser.newPage();
  const job = {id:'music-job', rootId:'music', kind:'music', status:'queued', checked:0, added:null,
    updated:null, skipped:null, reason:null, resumable:false, createdAt:'2026-01-01T00:00:00Z'};
  let jobs = [], posts = [], delayResponse, release, loseResponse = true;
  await page.route('https://vibes.test/**', async route => {
    const req = route.request(), url = new URL(req.url());
    if (!url.pathname.startsWith('/api/')) {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      return route.fulfill({body:await readFile(path.join(fixture,'dist',file)),
        contentType:file.endsWith('.html') ? 'text/html' : 'text/javascript'});
    }
    assert.equal(req.headers()['x-expected-profile-id'], 'test-owner');
    if (req.method() === 'POST') {
      assert.equal(req.headers()['x-vibes-account-scope'], 'scan-test.1');
      posts.push(req.postDataJSON());
      if (delayResponse) await delayResponse;
      if (loseResponse) {loseResponse = false; return route.abort();}
      if (url.pathname.endsWith('/resume')) {
        assert.equal(url.pathname,'/api/admin/library/scans/music-job/resume');
        job.status = 'queued';
      } else {
        assert.equal(url.pathname,'/api/admin/library/scans');
        jobs = [job];
      }
    }
    return route.fulfill({status:req.method() === 'POST' ? 202 : 200, json:{jobs}});
  });
  await page.goto('https://vibes.test/');
  await expect(page.getByText('No scans requested yet.')).toBeVisible();
  const choice = page.getByLabel('Library to scan');
  assert.deepEqual(await choice.locator('option').allTextContents(), ['Music','Audiobooks','Both']);
  await choice.selectOption('music');
  delayResponse = new Promise(resolve => {release = resolve;});
  const scan = page.getByRole('button',{name:'Scan Library'});
  await scan.dblclick({delay:5});
  await expect(page.getByRole('status')).toHaveText('Sending scan request…');
  await expect(scan).toBeDisabled();
  release();
  await expect(page.getByRole('alert')).toContainText('Confirmation was interrupted');
  await page.reload();
  await choice.selectOption('music');
  await scan.click();
  await expect(page.getByRole('status')).toHaveText('Scan request accepted.');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].selection, 'music');
  assert.match(posts[0].requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(posts[0],posts[1]);
  await expect(page.getByRole('heading',{name:'Music · Queued'})).toBeVisible();
  await expect(page.getByText('Added',{exact:true})).toHaveCount(0);
  job.status = 'scanning'; job.checked = 1250;
  await expect(page.getByRole('heading',{name:'Music · Scanning'})).toBeVisible({timeout:7000});
  await expect(page.getByText('1,250',{exact:true})).toBeVisible();
  Object.assign(job, {status:'stopped',reason:'Root unavailable.',resumable:true});
  await page.reload();
  await expect(page.getByText('Root unavailable.')).toBeVisible();
  await page.getByRole('button',{name:'Resume scan'}).click();
  await expect(page.getByRole('status')).toHaveText('Resume request accepted.');
  assert.deepEqual(posts[2],{});
  Object.assign(job,{status:'stopped',resumable:false});
  await page.getByRole('button',{name:'Refresh status'}).click();
  await expect(page.getByText('Start a new scan after resolving the issue.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Resume scan'})).toHaveCount(0);
  Object.assign(job,{status:'finished',added:1,updated:0,skipped:54});
  await page.reload();
  await expect(page.getByRole('heading',{name:'Music · Finished'})).toBeVisible();
  await expect(page.locator('dd')).toHaveText(['1,250','1','0','54']);
  console.log('Scan controls, replay, reload, polling, counts and recovery passed in Chromium (fixture API).');
} finally {
  await browser?.close();
  await rm(fixture,{recursive:true,force:true});
}
