import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';

const project = process.env.PROJECT_ROOT || fileURLToPath(new URL('../',import.meta.url));
const web = process.env.WEB_ROOT || path.join(project, 'web');
const output = process.env.VALIDATION_DIR || path.join(project, 'results/validation/claim-guidance-20261126');
const base = 'http://127.0.0.1:8680';
const config = await (await fetch(`${base}/api/config`)).json();
const before = await (await fetch(`${base}/api/status`)).json();
const wallet = config.accounts[0].toLowerCase();
const unclaimed = before.sources.filter(source => source.kind === 'lock' && source.recipient.toLowerCase() === wallet && !before.claims.some(claim =>
  claim.chain === 'b' && claim.transferId === source.transferId && claim.recipient.toLowerCase() === source.recipient.toLowerCase() && claim.amount === source.amount));
assert.equal(unclaimed.length, 2, 'diagnostic fixture must contain the two observed unclaimed locks');
assert.equal(unclaimed.reduce((sum, source) => sum + BigInt(source.amount), 0n), 6n * 10n ** 18n);
const latest = unclaimed.toSorted((a,b) => b.blockNumber - a.blockNumber)[0];
const old = unclaimed.find(source => source.transferId !== latest.transferId);
const module = process.env.PLAYWRIGHT_MODULE || '/tmp/bnc-cancel-browser/node_modules/playwright/index.mjs';
const {chromium} = await import(module.startsWith('/') ? pathToFileURL(module).href : module);
const browser = await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const page = await browser.newPage({viewport:{width:1440,height:1080}});
const writes = [], errors = [];
page.on('pageerror', error => errors.push(error.message));
await fs.mkdir(output,{recursive:true});
const report = {startedAt:new Date().toISOString(),sessionId:before.sessionId,assetTransactionsSubmitted:0,checks:[],before};

// Serve the candidate browser files over the existing local origin. Public chain
// reads pass through; raw transactions are explicitly blocked in this test.
await page.route(`${base}/**`, async route => {
  const request = route.request(), pathname = new URL(request.url()).pathname;
  if (pathname === '/api/status') return route.fulfill({json:before});
  if (pathname === '/api/config') return route.fulfill({json:config});
  if (pathname.startsWith('/rpc/')) {
    const body = request.postDataJSON();
    const entries = Array.isArray(body) ? body : [body];
    if (entries.some(item => ['eth_sendRawTransaction','eth_sendTransaction'].includes(item.method))) {
      writes.push(...entries.map(item => item.method));
      return route.abort('blockedbyclient');
    }
    return route.continue();
  }
  if (!process.env.WEB_ROOT) return route.continue();
  const file = path.resolve(web, pathname === '/' ? 'index.html' : pathname.slice(1));
  assert(file.startsWith(path.resolve(web) + path.sep));
  return route.fulfill({path:file,contentType:({'.html':'text/html; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.ttf':'font/ttf'})[path.extname(file)]});
});

try {
  await page.goto(base);
  await page.locator('#connect-wallet:enabled').waitFor();
  await page.locator('#connect-wallet').click();
  await page.waitForFunction(() => document.getElementById('wallet-address').textContent.trim().startsWith('0x'));
  await page.waitForFunction(id => document.getElementById('source-select').value === id, latest.transferId);
  assert(await page.locator('#submit-claim-button').isEnabled(), 'new unclaimed lock must enable its mint claim');
  assert.match(await page.locator('#submit-claim-button').innerText(), /발행 청구/);
  report.checks.push({name:'latest-unclaimed-lock-selected',passed:true,nonce:latest.nonce,amount:latest.amount,transferId:latest.transferId});
  const text = await page.locator('body').innerText();
  assert.match(text, /30/);
  assert.match(text, /발행 청구/);
  assert.match(text, /미청구|청구하지 않은|청구가 필요한/);
  report.checks.push({name:'remaining-claim-and-delay-visible',passed:true});
  await page.locator('#source-select').selectOption(old.transferId);
  // Ensure the manually selected earlier lock survives another status poll.
  await page.waitForTimeout(1300);
  assert.equal(await page.locator('#source-select').inputValue(), old.transferId);
  assert(await page.locator('#submit-claim-button').isEnabled());
  report.checks.push({name:'manual-source-selection-retained',passed:true,nonce:old.nonce});
  await page.evaluate(async()=>{await document.fonts.ready;window.scrollTo(0,0);});
  await page.screenshot({path:path.join(output,'desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:path.join(output,'mobile.png'),fullPage:true});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth + 1), 'mobile horizontal overflow');
  assert.deepEqual(writes,[], 'the guidance must never submit a transaction automatically');
  assert.deepEqual(errors,[]);
  const after = await (await fetch(`${base}/api/status`)).json();
  assert.deepEqual(after.sources,before.sources);
  assert.deepEqual(after.claims,before.claims);
  assert.equal(after.chains.a.vaultBalance,before.chains.a.vaultBalance);
  assert.equal(after.chains.b.totalSupply,before.chains.b.totalSupply);
  report.checks.push({name:'chain-state-and-claims-unchanged',passed:true});
  report.after = after;
  report.result = 'passed';
} catch(error) {
  report.result = 'failed'; report.error = {message:error.message,stack:error.stack};
  throw error;
} finally {
  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(output,'summary.json'),JSON.stringify(report,null,2)+'\n');
  await browser.close();
  console.log(JSON.stringify({result:report.result,assetTransactionsSubmitted:0,checks:report.checks,output}));
}
