/**
 * GhostMeta AI — Local Verification Suite for Vercel Serverless API (/api/health & /api/scrub)
 *
 * Tests the exact Web Standard GET/POST handlers exported by api/health.js and api/scrub.js
 * via a real local Node.js HTTP server bridge (testing multipart/form-data, application/json
 * remote URL fetch + redirects, auth, JPEG/PNG/MP4 scrubbing, MP4 duration patching,
 * Sharp deep scrub < 4 MB limit, and Gemini corner watermark removal).
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { GET as healthGET } from '../api/health.js';
import { POST as scrubPOST } from '../api/scrub.js';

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

function bufContains(buf, str) {
  return Buffer.from(buf).toString('latin1').includes(str);
}

/**
 * Create a synthetic MP4 with C2PA uuid box, udta box, and 00:00:00 duration bug
 * in mvhd, tkhd, and mdhd, while stts encodes 5.0 seconds (5 * 1000 ticks @ timescale 1000).
 */
function makeZeroDurationMp4() {
  function box(type, payload) {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(8 + payload.length, 0);
    b.write(type, 4, 4, 'ascii');
    payload.copy(b, 8);
    return b;
  }

  const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isommp42', 'latin1'));
  const uuid = box('uuid', Buffer.from('1234567890123456urn:c2pa:Sora:claim-manifest-data', 'latin1'));

  // mvhd v0 (100 bytes payload): timescale=1000 @ offset 12, duration=0 @ offset 16
  const mvhdPayload = Buffer.alloc(100, 0);
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(0, 16); // BUG: 00:00:00
  const mvhd = box('mvhd', mvhdPayload);

  // tkhd v0 (84 bytes payload): duration=0 @ offset 20
  const tkhdPayload = Buffer.alloc(84, 0);
  tkhdPayload.writeUInt32BE(0, 20); // BUG: 00:00:00
  const tkhd = box('tkhd', tkhdPayload);

  // mdhd v0 (24 bytes payload): timescale=1000 @ offset 12, duration=0 @ offset 16
  const mdhdPayload = Buffer.alloc(24, 0);
  mdhdPayload.writeUInt32BE(1000, 12);
  mdhdPayload.writeUInt32BE(0, 16); // BUG: 00:00:00
  const mdhd = box('mdhd', mdhdPayload);

  // stts (16 bytes payload): version/flags(4)=0, entry_count(4)=1, sample_count(4)=150, sample_delta(4)=33 -> 4950 ticks = 4.95s
  const sttsPayload = Buffer.alloc(16, 0);
  sttsPayload.writeUInt32BE(1, 4);
  sttsPayload.writeUInt32BE(150, 8);
  sttsPayload.writeUInt32BE(33, 12);
  const stts = box('stts', sttsPayload);

  const stbl = box('stbl', stts);
  const minf = box('minf', stbl);
  const mdia = box('mdia', Buffer.concat([mdhd, minf]));
  const udta = box('udta', Buffer.from('OpenAI Sora prompt: cybernetic sunset', 'latin1'));
  const trak = box('trak', Buffer.concat([tkhd, mdia]));
  const moov = box('moov', Buffer.concat([mvhd, trak, udta]));
  const mdat = box('mdat', Buffer.from([0x00, 0x00, 0x01, 0xB6, 0xAA, 0xBB, 0xCC, 0xDD]));

  return Buffer.concat([ftyp, uuid, moov, mdat]);
}

/**
 * Create a 1024x1024 JPEG with EXIF/C2PA and a bright 4-point Gemini sparkle (✦) in the bottom-right corner.
 */
async function makeGeminiImage(ext = 'jpeg') {
  const width = 1024;
  const height = 1024;
  const raw = Buffer.alloc(width * height * 4);

  // Smooth gradient background
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      raw[idx] = 35;
      raw[idx + 1] = 85;
      raw[idx + 2] = 140;
      raw[idx + 3] = 255;
    }
  }

  // Draw bright white 4-point astroid star centered at (912, 912), R=36
  const cx = 912;
  const cy = 912;
  const R = 36;
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const astroid = Math.sqrt(Math.abs(dx) / R) + Math.sqrt(Math.abs(dy) / R);
      if (astroid <= 1.0) {
        const idx = ((cy + dy) * width + (cx + dx)) * 4;
        raw[idx] = 252;
        raw[idx + 1] = 252;
        raw[idx + 2] = 252;
      }
    }
  }

  const base = sharp(raw, { raw: { width, height, channels: 4 } }).withExif({
    IFD0: { Software: 'Google Gemini Imagen 3', ImageDescription: 'AI generated prompt test' }
  });

  if (ext === 'png') {
    return base.png().toBuffer();
  }
  return base.flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer();
}

/**
 * Build a synthetic noisy >4.5 MB PNG to verify <4 MB bounding in mode=deep.
 */
async function makeOversizedNoisyPng() {
  const width = 1600;
  const height = 1600;
  const raw = crypto.randomBytes(width * height * 3);
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

/**
 * Bridge Web Standard Request/Response handlers onto Node.js http.Server for full HTTP testing.
 */
function startApiServer(port) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = `http://127.0.0.1:${port}${req.url}`;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const webReq = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body
      });

      let webRes;
      const pathname = new URL(url).pathname;
      if (pathname === '/api/health' && req.method === 'GET') {
        webRes = await healthGET(webReq);
      } else if (pathname === '/api/scrub' && req.method === 'POST') {
        webRes = await scrubPOST(webReq);
      } else {
        webRes = new Response('Not found', { status: 404 });
      }

      const headersObj = {};
      webRes.headers.forEach((v, k) => {
        headersObj[k] = v;
      });
      res.writeHead(webRes.status, headersObj);
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  console.log('========================================================');
  console.log('GHOSTMETA VERCEL SERVERLESS API — LOCAL VERIFICATION');
  console.log('========================================================\n');

  const API_PORT = 4310;
  const FIXTURE_PORT = 4311;
  const BASE = `http://127.0.0.1:${API_PORT}`;

  const apiServer = await startApiServer(API_PORT);

  // Start a local remote-file server with 302 redirect to simulate Google Drive download links
  const geminiJpg = await makeGeminiImage('jpeg');
  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/uc?export=download&id=test123') {
      res.writeHead(302, { Location: `http://127.0.0.1:${FIXTURE_PORT}/cdn/final-image` });
      res.end();
      return;
    }
    if (req.url === '/cdn/final-image') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="drive_photo.jpg"'
      });
      res.end(geminiJpg);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((r) => fixtureServer.listen(FIXTURE_PORT, '127.0.0.1', r));

  try {
    // ── 1. Health Endpoint ──
    console.log('[1] GET /api/health...');
    delete process.env.GHOSTMETA_API_KEY;
    const hRes = await fetch(`${BASE}/api/health`);
    const hJson = await hRes.json();
    check(hRes.status === 200, `GET /api/health returns 200 (got ${hRes.status})`);
    check(hJson.ok === true && hJson.service === 'ghostmeta-vercel', 'Health JSON matches { ok: true, service: "ghostmeta-vercel" }');

    // ── 2. Auth Guard ──
    console.log('\n[2] Authentication (GHOSTMETA_API_KEY)...');
    process.env.GHOSTMETA_API_KEY = 'super-secret-vercel-key';
    const noAuth = await fetch(`${BASE}/api/scrub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${FIXTURE_PORT}/uc?export=download&id=test123` })
    });
    check(noAuth.status === 401, `Missing x-api-key returns 401 (got ${noAuth.status})`);

    const badAuth = await fetch(`${BASE}/api/scrub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong-key' },
      body: JSON.stringify({ url: `http://127.0.0.1:${FIXTURE_PORT}/uc?export=download&id=test123` })
    });
    check(badAuth.status === 401, `Invalid x-api-key returns 401 (got ${badAuth.status})`);

    // ── 3. JSON { url } Input with Redirects + Gemini Watermark + Deep Scrub ──
    console.log('\n[3] POST /api/scrub (application/json url + redirect + deep + watermark=gemini)...');
    const urlRes = await fetch(`${BASE}/api/scrub?mode=deep&watermark=gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'super-secret-vercel-key' },
      body: JSON.stringify({ url: `http://127.0.0.1:${FIXTURE_PORT}/uc?export=download&id=test123` })
    });
    const urlOut = Buffer.from(await urlRes.arrayBuffer());
    check(urlRes.status === 200, `Valid x-api-key + JSON url returns 200 (got ${urlRes.status})`);
    check(urlRes.headers.get('content-type') === 'image/jpeg', `Content-Type is image/jpeg (got ${urlRes.headers.get('content-type')})`);
    check(urlRes.headers.get('content-disposition') === 'attachment; filename="scrubbed.jpg"', `Content-Disposition is attachment; filename="scrubbed.jpg" (got ${urlRes.headers.get('content-disposition')})`);
    check(!bufContains(urlOut, 'Gemini Imagen'), 'Output JPEG has zero EXIF software string');
    const urlMeta = await sharp(urlOut).metadata();
    check(!urlMeta.exif && !urlMeta.icc && !urlMeta.xmp, 'Sharp metadata confirms 0 EXIF, 0 ICC, 0 XMP');

    // Verify Gemini sparkle at (912, 912) was cleanly inpainted toward background color (~35, 85, 140), not ~252
    const { data: outPx } = await sharp(urlOut).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const sparklePxIdx = (912 * 1024 + 912) * 4;
    const sparkleLum = (outPx[sparklePxIdx] + outPx[sparklePxIdx + 1] + outPx[sparklePxIdx + 2]) / 3;
    check(sparkleLum < 130, `Gemini sparkle pixel at (912,912) cleanly inpainted (lum=${sparkleLum.toFixed(1)} vs original ~252)`);

    // Verify center visual pixel (512, 512) was NOT distorted
    const centerIdx = (512 * 1024 + 512) * 4;
    check(
      Math.abs(outPx[centerIdx] - 35) <= 5 && Math.abs(outPx[centerIdx + 2] - 140) <= 5,
      `Main visual pixel (512,512) preserved accurately (RGB=${outPx[centerIdx]},${outPx[centerIdx+1]},${outPx[centerIdx+2]})`
    );

    delete process.env.GHOSTMETA_API_KEY;

    // ── 4. Multipart Upload: JPEG + PNG from fixtures/ ──
    console.log('\n[4] POST /api/scrub (multipart/form-data JPEG & PNG lossless)...');
    const jpgFixturePath = path.resolve('fixtures/test-gps-c2pa.jpg');
    const pngFixturePath = path.resolve('fixtures/test-comfyui-synthid.png');
    if (fs.existsSync(jpgFixturePath) && fs.existsSync(pngFixturePath)) {
      const jpgFd = new FormData();
      jpgFd.append('file', new Blob([fs.readFileSync(jpgFixturePath)], { type: 'image/jpeg' }), 'gps.jpg');
      const jpgRes = await fetch(`${BASE}/api/scrub`, { method: 'POST', body: jpgFd });
      const jpgOut = Buffer.from(await jpgRes.arrayBuffer());
      check(jpgRes.status === 200, `Multipart JPEG lossless returns 200`);
      check(jpgRes.headers.get('content-disposition') === 'attachment; filename="scrubbed.jpg"', 'JPEG Content-Disposition matches scrubbed.jpg');
      check(!bufContains(jpgOut, 'GPSLatitude') && !bufContains(jpgOut, 'c2pa'), 'JPEG GPS and C2PA stripped 100%');

      const pngFd = new FormData();
      pngFd.append('file', new Blob([fs.readFileSync(pngFixturePath)], { type: 'image/png' }), 'comfy.png');
      const pngRes = await fetch(`${BASE}/api/scrub`, { method: 'POST', body: pngFd });
      const pngOut = Buffer.from(await pngRes.arrayBuffer());
      check(pngRes.status === 200, `Multipart PNG lossless returns 200`);
      check(pngRes.headers.get('content-disposition') === 'attachment; filename="scrubbed.png"', 'PNG Content-Disposition matches scrubbed.png');
      check(!bufContains(pngOut, 'ComfyUI') && !bufContains(pngOut, 'caBX'), 'PNG ComfyUI & caBX stripped 100%');
    }

    // ── 5. Multipart Upload: MP4 with 00:00:00 duration bug + C2PA uuid ──
    console.log('\n[5] POST /api/scrub (MP4 C2PA + 00:00:00 duration header patching)...');
    const mp4In = makeZeroDurationMp4();
    const mp4Fd = new FormData();
    mp4Fd.append('file', new Blob([mp4In], { type: 'video/mp4' }), 'sora.mp4');
    const mp4Res = await fetch(`${BASE}/api/scrub`, { method: 'POST', body: mp4Fd });
    const mp4Out = Buffer.from(await mp4Res.arrayBuffer());
    check(mp4Res.status === 200, `Multipart MP4 returns 200 (got ${mp4Res.status})`);
    check(mp4Res.headers.get('content-type') === 'video/mp4', 'MP4 Content-Type is video/mp4');
    check(mp4Res.headers.get('content-disposition') === 'attachment; filename="scrubbed.mp4"', 'MP4 Content-Disposition is scrubbed.mp4');
    check(mp4Res.headers.get('x-ghostmeta-mp4-patched') === 'true', 'X-GhostMeta-MP4-Patched is true');
    check(!bufContains(mp4Out, 'c2pa') && !bufContains(mp4Out, 'Sora'), 'MP4 C2PA & Sora prompt neutralized');

    // Verify mvhd, tkhd, mdhd durations were patched from 0 to 4950 (4.95s * 1000)
    const mvhdPos = mp4Out.indexOf('mvhd');
    const tkhdPos = mp4Out.indexOf('tkhd');
    const mdhdPos = mp4Out.indexOf('mdhd');
    const mvhdDur = mp4Out.readUInt32BE(mvhdPos + 20);
    const tkhdDur = mp4Out.readUInt32BE(tkhdPos + 24);
    const mdhdDur = mp4Out.readUInt32BE(mdhdPos + 20);
    check(mvhdDur === 4950 && tkhdDur === 4950 && mdhdDur === 4950, `MP4 mvhd/tkhd/mdhd patched to 4950ms (got ${mvhdDur}/${tkhdDur}/${mdhdDur})`);

    // ── 6. Oversized >4.5 MB PNG compressed under 4 MB in mode=deep ──
    console.log('\n[6] POST /api/scrub?mode=deep (<4 MB Vercel response limit bounding)...');
    const bigPng = await makeOversizedNoisyPng();
    check(bigPng.length > 4.5 * 1024 * 1024, `Generated oversized PNG fixture (${(bigPng.length / (1024 * 1024)).toFixed(2)} MB > 4.5 MB)`);
    // Upload via local fixture server URL to avoid multipart limit on >4.5MB
    const bigSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(bigPng);
    });
    await new Promise((r) => bigSrv.listen(4312, '127.0.0.1', r));
    try {
      const bigRes = await fetch(`${BASE}/api/scrub?mode=deep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:4312/huge.png' })
      });
      const bigOut = Buffer.from(await bigRes.arrayBuffer());
      check(bigRes.status === 200, `Oversized PNG deep scrub returns 200 (got ${bigRes.status})`);
      check(bigOut.length <= 4 * 1024 * 1024, `Deep scrub PNG bounded under 4 MB (${(bigOut.length / (1024 * 1024)).toFixed(2)} MB)`);
    } finally {
      bigSrv.close();
    }

    // ── 7. ?watermark=auto & JSON dataUri input ──
    console.log('\n[7] POST /api/scrub?mode=deep&watermark=auto & JSON dataUri...');
    const savedGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const autoFd = new FormData();
    autoFd.append('file', new Blob([geminiJpg], { type: 'image/jpeg' }), 'auto.jpg');
    const autoRes = await fetch(`${BASE}/api/scrub?mode=deep&watermark=auto`, { method: 'POST', body: autoFd });
    const autoOut = Buffer.from(await autoRes.arrayBuffer());
    check(autoRes.status === 200, `watermark=auto returns 200 (got ${autoRes.status})`);
    check(autoOut.length > 0 && autoRes.headers.get('x-ghostmeta-watermark') === 'sparkle-fallback', `watermark=auto falls back to sparkle-fallback offline (got ${autoRes.headers.get('x-ghostmeta-watermark')})`);

    const dataUriRes = await fetch(`${BASE}/api/scrub?mode=deep&watermark=gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUri: `data:image/jpeg;base64,${geminiJpg.toString('base64')}` })
    });
    const dataUriOut = Buffer.from(await dataUriRes.arrayBuffer());
    check(dataUriRes.status === 200 && dataUriOut[0] === 0xFF && dataUriOut[1] === 0xD8, `JSON dataUri input returns scrubbed JPEG (got ${dataUriRes.status})`);
    if (savedGeminiKey !== undefined) process.env.GEMINI_API_KEY = savedGeminiKey;

    // ── 8. Error Handling ──
    console.log('\n[8] Error handling (400 / 415)...');
    const badCt = await fetch(`${BASE}/api/scrub`, { method: 'POST', body: 'raw' });
    check(badCt.status === 415, `Unsupported Content-Type returns 415 (got ${badCt.status})`);

    const badMode = await fetch(`${BASE}/api/scrub?mode=invalid`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${FIXTURE_PORT}/uc?export=download&id=test123` })
    });
    check(badMode.status === 400, `Invalid mode returns 400 (got ${badMode.status})`);
  } finally {
    apiServer.close();
    fixtureServer.close();
  }

  console.log('\n========================================================');
  if (failed === 0) {
    console.log(`🎉 ALL ${passed}/${passed} VERCEL API CHECKS PASSED!`);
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
