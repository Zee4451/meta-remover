/**
 * GhostMeta AI — Automated E2E Verification for how-to-use.html
 */

import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let server;

function startServer(port = 3002) {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let filePath = path.join(ROOT, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(filePath);
      const mime = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.json': 'application/json'
      }[ext] || 'text/plain';

      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(port, () => resolve(server));
  });
}

async function main() {
  console.log('========================================================');
  console.log('TESTING HOW-TO-USE INTERACTIVE SETUP GUIDE');
  console.log('========================================================\n');

  await startServer(3002);
  console.log('[0] Local server running on http://localhost:3002');

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch {
    browser = await chromium.launch({ headless: true });
  }

  const page = await browser.newPage();

  try {
    // 1. Load how-to-use.html
    console.log('[Test 1] Loading how-to-use.html...');
    await page.goto('http://localhost:3002/how-to-use.html');
    const title = await page.title();
    console.log(`  Page Title: "${title}"`);
    if (!title.includes('GhostMeta AI')) throw new Error('Title does not match');
    console.log('  ✅ [PASS] Page loaded successfully');

    // 2. Verify all 5 tabs exist and switch cleanly
    console.log('\n[Test 2] Testing Interactive Tabs...');
    const tabs = ['tab-webapp', 'tab-docker', 'tab-oracle', 'tab-n8n', 'tab-playground'];
    for (const tabId of tabs) {
      await page.click(`button[data-tab="${tabId}"]`);
      await page.waitForTimeout(100);
      const isActive = await page.locator(`#${tabId}`).evaluate(el => el.classList.contains('active'));
      if (!isActive) throw new Error(`Tab ${tabId} failed to activate`);
      console.log(`  ✅ [PASS] Tab activated: ${tabId}`);
    }

    // 3. Test Interactive Variable Customizer (Dynamic command update)
    console.log('\n[Test 3] Testing Interactive Command Customizer...');
    // Switch to Oracle tab
    await page.click('button[data-tab="tab-oracle"]');
    
    // Type custom IP and Port
    await page.fill('#cfgHost', '129.153.88.99');
    await page.fill('#cfgPort', '8080');
    await page.fill('#cfgKey', 'my-super-secret-key-456');
    await page.selectOption('#cfgMode', 'deep');
    await page.waitForTimeout(200);

    // Verify firewall code block updated with port 8080
    const fwText = await page.locator('#codeOracleFirewall').textContent();
    if (!fwText.includes('8080')) throw new Error('Firewall snippet did not update with port 8080');
    console.log('  ✅ [PASS] Firewall snippet dynamically updated with custom port (8080)');

    // Switch to Docker tab and verify docker run command
    await page.click('button[data-tab="tab-docker"]');
    const dockerRunText = await page.locator('#codeDockerRun').textContent();
    if (!dockerRunText.includes('8080:4100') || !dockerRunText.includes('my-super-secret-key-456')) {
      throw new Error('Docker run snippet did not update with custom port/key');
    }
    console.log('  ✅ [PASS] Docker run snippet dynamically updated with custom port (8080) and API key');

    // Switch to n8n tab and verify workflow JSON
    await page.click('button[data-tab="tab-n8n"]');
    const n8nJsonText = await page.locator('#codeN8nJson').textContent();
    const parsedJson = JSON.parse(n8nJsonText);
    const httpNode = parsedJson.nodes.find(n => n.name === 'GhostMeta Scrub');
    if (!httpNode.parameters.url.includes('129.153.88.99:8080/api/scrub?mode=deep')) {
      throw new Error('n8n workflow URL did not reflect custom host, port, and deep mode');
    }
    console.log('  ✅ [PASS] n8n Workflow JSON dynamically contains: ' + httpNode.parameters.url);

    // 4. Test Checklist Progress Tracker
    console.log('\n[Test 4] Testing Setup Checklist Tracker...');
    await page.click('button[data-tab="tab-webapp"]');
    await page.waitForTimeout(100);
    const percentBefore = await page.locator('#progressPercent').textContent();
    await page.click('#chkWeb1');
    await page.click('button[data-tab="tab-docker"]');
    await page.waitForTimeout(100);
    await page.click('#chkDock1');
    await page.click('button[data-tab="tab-oracle"]');
    await page.waitForTimeout(100);
    await page.click('#chkOra1');
    const percentAfter = await page.locator('#progressPercent').textContent();
    console.log(`  Progress: ${percentBefore} -> ${percentAfter}`);
    if (percentAfter === percentBefore || !percentAfter.includes('%')) {
      throw new Error('Progress tracker did not update after checking items');
    }
    console.log('  ✅ [PASS] Progress bar and percentage updated correctly');

    // 5. Test Header Link in index.html
    console.log('\n[Test 5] Verifying "How to Use" Link on Homepage...');
    await page.goto('http://localhost:3002/');
    const howToUseLink = page.locator('a[href="how-to-use.html"]');
    const linkCount = await howToUseLink.count();
    if (linkCount < 1) throw new Error('How to Use link not found in index.html');
    await howToUseLink.first().click();
    await page.waitForURL('**/how-to-use.html');
    console.log('  ✅ [PASS] Navigation from index.html to how-to-use.html works seamlessly');

    console.log('\n========================================================');
    console.log('🎉 ALL HOW-TO-USE PAGE TESTS PASSED SUCCESSFULLY!');
    console.log('========================================================\n');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
