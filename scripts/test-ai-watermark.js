/**
 * GhostMeta AI — Verification Suite for AI Watermark Auto-Detection (Image & Video)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import {
  GET as detectGET,
  POST as detectPOST,
  normalizeAndMergeDetections
} from '../api/detect-watermark.js';
import { AIWatermarkDetector } from '../js/cleaners/ai-watermark-detector.js';

let passed = 0;
let failed = 0;

function check(cond, label) {
  if (cond) {
    console.log(`  ✅ [PASS] ${label}`);
    passed++;
  } else {
    console.error(`  ❌ [FAIL] ${label}`);
    failed++;
  }
}

function startMockedAppServer(port = 3499) {
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.svg': 'image/svg+xml'
  };

  let detectCalls = 0;
  let lastPayload = null;
  let returnEmpty = false;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://127.0.0.1:${port}`);
    if (parsed.pathname === '/api/detect-watermark') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, aiAvailable: true, model: 'gemini-4-hydrogen' }));
        return;
      }
      if (req.method === 'POST') {
        detectCalls++;
        if (detectCalls === 2) {
          // Simulate Vision latency on manual re-scan so inline spinner & early-click wait guard are verified reliably
          await new Promise(r => setTimeout(r, 900));
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        lastPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        // Simulate Gemini Vision detecting a top-left "Veo" watermark (or none when testing empty alert flow)
        const boxes = returnEmpty ? [] : normalizeAndMergeDetections([
          {
            frameIndex: 0,
            ymin: 20,
            xmin: 25,
            ymax: 110,
            xmax: 185,
            label: 'Veo AI Watermark',
            confidence: 0.96
          }
        ], lastPayload.frames || []);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          aiAvailable: true,
          model: 'gemini-4-hydrogen',
          boxes
        }));
        return;
      }
    }

    let reqPath = parsed.pathname === '/' ? '/index.html' : parsed.pathname;
    const filePath = path.join(process.cwd(), reqPath);
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({
      server,
      getStats: () => ({ detectCalls, lastPayload }),
      setReturnEmpty: (val) => { returnEmpty = Boolean(val); }
    }));
  });
}

async function main() {
  console.log('========================================================');
  console.log('AI WATERMARK AUTO-DETECTION — VERIFICATION SUITE');
  console.log('========================================================\n');

  // ── 1. Unit tests for api/detect-watermark.js ──
  console.log('[1] Testing api/detect-watermark.js endpoint & normalization...');
  const origKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  const getRes = await detectGET(new Request('http://localhost/api/detect-watermark'));
  const getJson = await getRes.json();
  check(getRes.status === 200 && getJson.aiAvailable === false, 'GET /api/detect-watermark reports aiAvailable=false when key unset');

  const postNoKey = await detectPOST(new Request('http://localhost/api/detect-watermark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: 'AAAA' })
  }));
  const postNoKeyJson = await postNoKey.json();
  check(postNoKey.status === 200 && postNoKeyJson.aiAvailable === false, 'POST /api/detect-watermark degrades cleanly when key unset');

  // Single image normalization
  const singleBoxes = normalizeAndMergeDetections([
    { frameIndex: 0, ymin: 850, xmin: 820, ymax: 940, xmax: 940, label: 'Gemini sparkle', confidence: 0.94 },
    { frameIndex: 0, ymin: 100, xmin: 100, ymax: 200, xmax: 200, label: 'Low conf noise', confidence: 0.25 },
    { frameIndex: 0, ymin: 0, xmin: 0, ymax: 900, xmax: 900, label: 'Oversized', confidence: 0.90 }
  ], [{ timestamp: 0 }]);
  check(singleBoxes.length === 1, `Filters low-confidence and oversized boxes (kept ${singleBoxes.length})`);
  check(
    singleBoxes[0].x < 0.82 && singleBoxes[0].y < 0.85 && singleBoxes[0].w > 0.12 && singleBoxes[0].label === 'Gemini sparkle',
    `Converts 0..1000 coords to padded 0..1 box (${JSON.stringify(singleBoxes[0])})`
  );

  // Video multi-frame static watermark merging
  const staticVideoBoxes = normalizeAndMergeDetections([
    { frameIndex: 0, ymin: 40, xmin: 30, ymax: 110, xmax: 180, label: 'Sora', confidence: 0.92 },
    { frameIndex: 1, ymin: 42, xmin: 32, ymax: 112, xmax: 182, label: 'Sora', confidence: 0.95 },
    { frameIndex: 2, ymin: 39, xmin: 29, ymax: 109, xmax: 179, label: 'Sora', confidence: 0.93 }
  ], [{ timestamp: 0.5 }, { timestamp: 2.0 }, { timestamp: 3.5 }]);
  check(staticVideoBoxes.length === 1, 'Merges consistent watermark across 3 video frames into 1 box');
  check(staticVideoBoxes[0].startTime === 0 && staticVideoBoxes[0].endTime === Infinity, 'Static video watermark spans full duration (0..Infinity)');

  // Video multi-frame moving watermark time-windowing
  const movingVideoBoxes = normalizeAndMergeDetections([
    { frameIndex: 0, ymin: 40, xmin: 30, ymax: 110, xmax: 180, label: 'TikTok', confidence: 0.9 },
    { frameIndex: 1, ymin: 820, xmin: 760, ymax: 910, xmax: 950, label: 'TikTok', confidence: 0.91 }
  ], [{ timestamp: 0.5 }, { timestamp: 2.5 }]);
  check(movingVideoBoxes.length === 2, 'Moving video watermark emits 2 distinct time-windowed boxes');
  check(movingVideoBoxes[0].endTime === 1.5 && movingVideoBoxes[1].startTime === 1.5, 'Moving boxes partition around midpoint timestamp (1.5s)');

  if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey;

  // Tightening test: oversized AI box around a compact 4-point star shrinks tightly onto star bounds
  {
    const w = 512, h = 512;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 40;
      data[i * 4 + 1] = 44;
      data[i * 4 + 2] = 48;
      data[i * 4 + 3] = 255;
    }
    const cx = 480, cy = 480, starR = 14;
    for (let y = cy - starR - 2; y <= cy + starR + 2; y++) {
      for (let x = cx - starR - 2; x <= cx + starR + 2; x++) {
        const d = Math.sqrt(Math.abs(x - cx) / starR) + Math.sqrt(Math.abs(y - cy) / starR);
        if (d <= 1.0 && x >= 0 && x < w && y >= 0 && y < h) {
          const p = (y * w + x) * 4;
          data[p] = 225;
          data[p + 1] = 225;
          data[p + 2] = 228;
        }
      }
    }
    const oversizedAiBox = [{
      x: 0.78, y: 0.78, w: 0.21, h: 0.21,
      label: 'Gemini sparkle', confidence: 0.94, aiDetected: true
    }];
    const tightened = AIWatermarkDetector.tightenDetectedBoxes(oversizedAiBox, [{ imageData: { data, width: w, height: h } }]);
    const tb = tightened[0];
    check(
      tb.w < 0.10 && tb.h < 0.10 && (tb.x * w) <= (cx - 10) && ((tb.x + tb.w) * w) >= (cx + 10),
      `Tightened oversized AI sparkle box from 21%×21% down to ${(tb.w * 100).toFixed(1)}%×${(tb.h * 100).toFixed(1)}% around star`
    );
  }

  // Bi-directional light-theme check: dark translucent 4-point star on cream (#F4F2EE) background
  {
    const w = 512, h = 512;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 244;
      data[i * 4 + 1] = 242;
      data[i * 4 + 2] = 238;
      data[i * 4 + 3] = 255;
    }
    const cx = 474, cy = 474, starR = 14;
    for (let y = cy - starR - 2; y <= cy + starR + 2; y++) {
      for (let x = cx - starR - 2; x <= cx + starR + 2; x++) {
        const d = Math.sqrt(Math.abs(x - cx) / starR) + Math.sqrt(Math.abs(y - cy) / starR);
        if (d <= 1.0 && x >= 0 && x < w && y >= 0 && y < h) {
          const p = (y * w + x) * 4;
          data[p] = 148;
          data[p + 1] = 146;
          data[p + 2] = 144;
        }
      }
    }
    const localBoxes = AIWatermarkDetector.detectLocalCV('image', [{ imageData: { data, width: w, height: h } }]);
    check(
      localBoxes.length >= 1 && localBoxes[0].w < 0.10 && (localBoxes[0].x * w) <= (cx - 10),
      `Detected dark 4-point star on light cream background tightly (${JSON.stringify(localBoxes[0])})`
    );
  }

  // Multi-frame video median cluster bounds check (prevents 1 loose frame from bloating static box)
  {
    const frames = [{ timestamp: 0 }, { timestamp: 1 }, { timestamp: 2 }, { timestamp: 3 }, { timestamp: 4 }];
    const mergedVideo = normalizeAndMergeDetections([
      { frameIndex: 0, ymin: 880, xmin: 880, ymax: 940, xmax: 940, label: 'Gemini', confidence: 0.92 },
      { frameIndex: 1, ymin: 882, xmin: 882, ymax: 942, xmax: 942, label: 'Gemini', confidence: 0.94 },
      { frameIndex: 2, ymin: 800, xmin: 800, ymax: 960, xmax: 960, label: 'Gemini', confidence: 0.85 },
      { frameIndex: 3, ymin: 881, xmin: 881, ymax: 941, xmax: 941, label: 'Gemini', confidence: 0.95 },
      { frameIndex: 4, ymin: 879, xmin: 879, ymax: 939, xmax: 939, label: 'Gemini', confidence: 0.93 }
    ], frames);
    check(
      mergedVideo.length === 1 && mergedVideo[0].w < 0.08 && mergedVideo[0].h < 0.08,
      `Median multi-frame clustering resisted 1 noisy frame bloat (${mergedVideo[0]?.w}x${mergedVideo[0]?.h})`
    );

    // Regression: interior scene hallucinations + 1-frame noise must be filtered out when bottom-right Gemini exists
    const sceneNoiseVideo = normalizeAndMergeDetections([
      { frameIndex: 0, ymin: 910, xmin: 890, ymax: 960, xmax: 960, label: 'Gemini', confidence: 0.94 },
      { frameIndex: 1, ymin: 912, xmin: 892, ymax: 962, xmax: 962, label: 'Gemini', confidence: 0.95 },
      { frameIndex: 2, ymin: 909, xmin: 889, ymax: 959, xmax: 959, label: 'Gemini', confidence: 0.93 },
      { frameIndex: 1, ymin: 350, xmin: 120, ymax: 550, xmax: 340, label: 'watermark', confidence: 0.82 },
      { frameIndex: 2, ymin: 430, xmin: 520, ymax: 540, xmax: 690, label: 'watermark', confidence: 0.84 },
      { frameIndex: 3, ymin: 310, xmin: 260, ymax: 420, xmax: 510, label: 'watermark', confidence: 0.79 },
      { frameIndex: 4, ymin: 400, xmin: 760, ymax: 560, xmax: 940, label: 'watermark', confidence: 0.72 }
    ], frames);
    check(
      sceneNoiseVideo.length === 1 && sceneNoiseVideo[0].label === 'Gemini',
      `Filtered interior/1-frame scene hallucinations, kept only persistent bottom-right Gemini (${sceneNoiseVideo.length} box)`
    );

    // Regression: all-frame CV consensus keeps ONLY persistent bottom-right star and rejects left-corner desk edge
    const vidFrames = [];
    for (let f = 0; f < 6; f++) {
      const vw = 512, vh = 512;
      const vdata = new Uint8ClampedArray(vw * vh * 4);
      for (let i = 0; i < vw * vh; i++) {
        vdata[i * 4] = 175 + (f * 3);
        vdata[i * 4 + 1] = 140;
        vdata[i * 4 + 2] = 105;
        vdata[i * 4 + 3] = 255;
      }
      // Fake bright diagonal desk/leg corner in bottom-left on frames 0..1
      if (f < 2) {
        for (let y = 435; y < 480; y++) {
          for (let x = 25; x < 70; x++) {
            const p = (y * vw + x) * 4;
            vdata[p] = 230; vdata[p + 1] = 228; vdata[p + 2] = 225;
          }
        }
      }
      // Consistent faint translucent Gemini 4-point star in bottom-right across ALL frames
      const sx = 472, sy = 472, sr = 14;
      for (let y = sy - sr - 2; y <= sy + sr + 2; y++) {
        for (let x = sx - sr - 2; x <= sx + sr + 2; x++) {
          const d = Math.sqrt(Math.abs(x - sx) / sr) + Math.sqrt(Math.abs(y - sy) / sr);
          if (d <= 1.0) {
            const p = (y * vw + x) * 4;
            vdata[p] = 222; vdata[p + 1] = 220; vdata[p + 2] = 218;
          }
        }
      }
      vidFrames.push({ timestamp: f * 0.8, imageData: { data: vdata, width: vw, height: vh } });
    }
    const cvVideoBoxes = AIWatermarkDetector.detectLocalCV('video', vidFrames);
    check(
      cvVideoBoxes.length === 1 && cvVideoBoxes[0].label === 'Bottom-Right Watermark' && cvVideoBoxes[0].w < 0.10,
      `All-frame CV consensus selected ONLY bottom-right Gemini star (${cvVideoBoxes.length} box: ${cvVideoBoxes[0]?.label})`
    );
  }

  // ── 2. Browser Integration Test with Mocked Gemini Vision Endpoint ──
  console.log('\n[2] Testing browser UI automatic AI detection (image & video)...');
  const { server, getStats, setReturnEmpty } = await startMockedAppServer(3499);
  let browser;
  try {
    try {
      browser = await chromium.launch({ channel: 'chrome', headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    await page.addInitScript(() => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister()));
      }
    });

    await page.goto('http://127.0.0.1:3499', { waitUntil: 'networkidle' });

    // Load Gemini sample image (background AI detection runs automatically)
    await page.click('#sampleDalleBtn');
    await page.waitForSelector('.badge-roi-ai', { timeout: 8000 });

    const statsAfterImg = getStats();
    check(statsAfterImg.detectCalls >= 1, `Uploading image automatically invoked POST /api/detect-watermark (calls=${statsAfterImg.detectCalls})`);
    check(statsAfterImg.lastPayload?.mediaType === 'image', 'Sent mediaType="image" with scaled JPEG frame');

    const aiBadgeText = await page.textContent('.badge-roi-ai');
    check(aiBadgeText && /AI Watermark \(\d+\)/.test(aiBadgeText), `File card displays AI detection badge ("${aiBadgeText?.trim()}")`);

    // Open ROI modal and verify the AI-detected top-left Veo box + hybrid Gemini corner star are selected
    await page.click('.btn-roi-item');
    await page.waitForSelector('#roiModal.open');
    await page.waitForTimeout(250);

    const modalBoxes = await page.evaluate(() => window.ghostMetaApp.boxSelector.getBoxes());
    check(modalBoxes.length >= 1 && modalBoxes.some(b => b.label === 'Veo AI Watermark'), `ROI modal automatically selected AI box: "${modalBoxes[0]?.label}" (total=${modalBoxes.length})`);
    check(modalBoxes[0].x < 0.05 && modalBoxes[0].y < 0.05, `AI box positioned at top-left where AI detected it (${modalBoxes[0].x}, ${modalBoxes[0].y})`);

    // Click AI Auto-Detect button explicitly inside modal & verify inline loading + early click wait guard
    await page.click('#roiAiDetectBtn');
    await page.waitForTimeout(80);
    const loadingState = await page.evaluate(() => ({
      aiBtnLoading: document.getElementById('roiAiDetectBtn')?.classList.contains('is-loading'),
      aiSpinner: Boolean(document.querySelector('#roiAiDetectBtn .spinner-inline')),
      applyBtnLoading: document.getElementById('roiApplyBtn')?.classList.contains('is-loading'),
      applyBtnText: document.getElementById('roiApplyBtn')?.textContent?.trim(),
      applySpinner: Boolean(document.querySelector('#roiApplyBtn .spinner-inline'))
    }));
    check(
      loadingState.aiBtnLoading && loadingState.aiSpinner && loadingState.applyBtnLoading && loadingState.applySpinner && loadingState.applyBtnText?.includes('AI Detecting'),
      `Inline button spinners & loading states shown inside both buttons (${JSON.stringify(loadingState)})`
    );

    // Click Apply early before detection completes — modal MUST stay open and tell user to wait
    await page.evaluate(() => {
      const btn = document.getElementById('roiApplyBtn');
      if (btn) btn.click();
    });
    await page.waitForTimeout(60);
    const earlyClickState = await page.evaluate(() => ({
      modalStillOpen: document.getElementById('roiModal')?.classList.contains('open'),
      toastText: document.querySelector('#toastContainer .toast:last-child')?.textContent || '',
      statusText: document.getElementById('roiAiStatus')?.textContent || ''
    }));
    check(
      earlyClickState.modalStillOpen && /wait/i.test(earlyClickState.toastText) && /wait/i.test(earlyClickState.statusText),
      `Early Apply click blocked modal close and prompted user to wait ("${earlyClickState.statusText.trim()}")`
    );

    await page.waitForTimeout(1050);
    const afterDoneState = await page.evaluate(() => ({
      aiBtnLoading: document.getElementById('roiAiDetectBtn')?.classList.contains('is-loading'),
      applyBtnLoading: document.getElementById('roiApplyBtn')?.classList.contains('is-loading'),
      applyBtnText: document.getElementById('roiApplyBtn')?.textContent?.trim()
    }));
    check(
      !afterDoneState.aiBtnLoading && !afterDoneState.applyBtnLoading && afterDoneState.applyBtnText === 'Apply Box & Close',
      `Buttons restored to active state after detection completed ("${afterDoneState.applyBtnText}")`
    );

    const aiStatusText = await page.textContent('#roiAiStatus');
    check(aiStatusText && aiStatusText.includes('Gemini AI'), `Manual "✨ AI Auto-Detect" button updated status ("${aiStatusText.trim()}")`);

    await page.click('#roiApplyBtn');
    await page.waitForTimeout(150);

    // Clean the image and confirm user-box-inpaint / AI box healed pixels cleanly
    await page.click('button[id^="cleanBtn-"]');
    await page.waitForSelector('.badge-threat-clean', { timeout: 10000 });
    const cleanedStatus = await page.evaluate(() => {
      const item = window.ghostMetaApp.queue[0];
      return {
        method: item.result?.cleaningMethod,
        pixels: item.result?.watermarkMetrics?.pixelsInpainted || 0
      };
    });
    check(cleanedStatus.pixels > 0, `Image cleaned using AI-selected box (${cleanedStatus.pixels} pixels inpainted, method=${cleanedStatus.method})`);

    // Also test real video upload & multi-frame AI detection if sample video exists
    const sampleVidPath = path.resolve('scratch/input-flow-sample.mp4');
    if (fs.existsSync(sampleVidPath)) {
      await page.click('#clearQueueBtn');
      await page.waitForTimeout(150);
      const callsBeforeVid = getStats().detectCalls;
      await page.locator('#fileInput').setInputFiles(sampleVidPath);
      await page.waitForSelector('.badge-roi-ai', { timeout: 12000 });
      const statsAfterVid = getStats();
      check(statsAfterVid.detectCalls > callsBeforeVid, 'Uploading video automatically invoked POST /api/detect-watermark');
      check(statsAfterVid.lastPayload?.mediaType === 'video', 'Sent mediaType="video" to /api/detect-watermark');
      check((statsAfterVid.lastPayload?.frames?.length || 0) >= 2, `Extracted multiple video keyframes (${statsAfterVid.lastPayload?.frames?.length}) for AI detection`);
    }

    // Test empty detection alert & manual prompt choice
    setReturnEmpty(true);
    await page.click('#clearQueueBtn');
    await page.waitForTimeout(150);
    await page.click('#sampleSdBtn');
    await page.waitForSelector('.manual-watermark-alert', { timeout: 8000 });
    const alertState = await page.evaluate(() => ({
      missingBadge: document.querySelector('.badge-roi-missing')?.textContent || '',
      promptText: document.querySelector('.manual-watermark-alert')?.textContent || '',
      hasManualBtn: Boolean(document.querySelector('.btn-manual-choose')),
      hasSkipBtn: Boolean(document.querySelector('.btn-skip-wm'))
    }));
    check(
      alertState.hasManualBtn && alertState.hasSkipBtn && /No Watermark Found/i.test(alertState.missingBadge),
      `Card alerted user when AI found no watermark with Manual/Skip buttons ("${alertState.missingBadge.trim()}")`
    );

    await page.click('.btn-skip-wm');
    await page.waitForSelector('.badge-threat-clean', { timeout: 8000 });
    const skippedStatus = await page.evaluate(() => ({
      pixels: window.ghostMetaApp.queue[0]?.result?.watermarkMetrics?.pixelsInpainted || 0,
      method: window.ghostMetaApp.queue[0]?.result?.cleaningMethod
    }));
    check(skippedStatus.pixels === 0, `"Clean Without Box" cleaned metadata with 0 pixels touched (method=${skippedStatus.method})`);
  } finally {
    if (browser) await browser.close();
    server.close();
  }

  console.log('\n========================================================');
  if (failed === 0) {
    console.log(`🎉 ALL ${passed}/${passed} AI WATERMARK DETECTION CHECKS PASSED!`);
  } else {
    console.error(`❌ ${failed} CHECKS FAILED (${passed} passed)`);
  }
  console.log('========================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
