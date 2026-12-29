// Use only with the one-song, one-book synthetic installation.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium,expect} from '@playwright/test';

const origin = new URL(process.env.VIBES_TEST_ORIGIN);
assert.equal(origin.protocol,'https:');
assert(['localhost','127.0.0.1'].includes(origin.hostname));
assert.match(process.env.COMPOSE_PROJECT_NAME || '',/^vibes-qa-[a-z0-9-]+$/);
const owner = JSON.parse(await readFile(process.env.VIBES_TEST_OWNER_FILE));
const verify = process.argv[2] === '--verify';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({baseURL:origin.origin,ignoreHTTPSErrors:true});
  await page.goto('/login');
  await page.getByLabel('Username',{exact:true}).fill(owner.username);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await page.getByRole('link',{name:'Account',exact:true}).waitFor();
  const user = await (await page.request.get('/api/session')).json();
  const api = async path => {
    const reply = await page.request.get('/api/admin/'+path,{headers:{'X-Expected-Profile-Id':user.profileId}});
    assert.equal(reply.status(),200,path);
    return reply.json();
  };
  for (const section of ['identification','book-review','audiobook-reviews','library'])
    assert(user.adminSections.includes(section));
  await api('audiobooks/reviews?limit=10');
  await expect.poll(async ()=>(await api('identification')).catalogReady,{timeout:90000}).toBe(true);
  const songs = await api('identification');
  assert.equal(songs.counts.total,1);
  const books = await api('book-review');
  assert.equal(books.items.length,1);
  assert.equal(books.items[0].credits.title,'Vibes Test Book');
  if (!verify) {
    assert.equal(songs.items[0].title,'Vibes Fixture Track');
    await page.goto('/admin/identification');
    await page.getByLabel('Enter artist and title').check();
    await page.getByLabel('Song title',{exact:true}).fill('Synthetic single');
    await page.getByLabel('Genres',{exact:true}).fill('Folk');
    await page.getByRole('button',{name:'Save correction'}).click();
    await expect.poll(async ()=>(await api('identification')).counts.approved).toBe(1);
    await page.goto('/admin/book-review');
    await page.getByLabel('Series',{exact:true}).fill('Synthetic series');
    await page.getByLabel('Book number',{exact:true}).fill('1');
    await page.getByRole('button',{name:'Save details'}).click();
    await page.getByText(/Saved changes to/).waitFor();
  }
  const approved = await api('identification?state=approved');
  assert.equal(approved.items[0].decision.title,'Synthetic single');
  assert.deepEqual(approved.items[0].decision.genres,['folk']);
  assert.equal((await api('book-review')).items[0].credits.series,'Synthetic series');
  await page.goto('/audiobooks');
  await page.getByText(/Synthetic series/).first().waitFor();
  console.log('PASS owner grouping access, song correction, genres and audiobook series'+(verify?' after restore':''));
} finally { await browser.close(); }
