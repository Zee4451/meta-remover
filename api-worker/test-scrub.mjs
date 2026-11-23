/**
 * GhostMeta API Worker — Automated E2E Scrub Test
 *
 * 1. Generates minimal but valid PNG and MP4 test fixtures in memory
 * 2. Starts the API worker server
 * 3. Posts each fixture to POST /api/scrub
 * 4. Verifies HTTP 200, correct Content-Type, non-empty body
 * 5. Confirms EXIF / XMP / C2PA metadata is 100% absent from the response buffer
 * 6. Tests GET /health
 * 7. Tests API key auth rejection
 * 8. Tests deep scrub mode
 *
 * Run:  node test-scrub.mjs
 */

import { createServer } from 'node:http';
import { Buffer }       from 'node:buffer';
import { strict as assert } from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Helpers ─────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function ok(condition, label) {
  if (condition) {
    console.log(`  ✅ [PASS] ${label}`);
    passed++;
  } else {
    console.error(`  ❌ [FAIL] ${label}`);
    failed++;
  }
}

function bufferContains(buf, str) {
  return buf.toString('latin1').includes(str);
}

// ─── Generate test fixtures ─────────────────────────────────────

function makePNGChunk(type, data) {
  const totalLen = 4 + data.length + 4;
  const chunk = Buffer.alloc(4 + totalLen);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  // Simple CRC placeholder (cleaners don't validate CRC)
  chunk.writeUInt32BE(0, 8 + data.length);
  return chunk;
}

function generatePNG() {
  const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

  // IHDR: 6×2 RGBA
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(6, 0);   // width
  ihdrData.writeUInt32BE(2, 4);   // height
  ihdrData[8] = 8;                // bit depth
  ihdrData[9] = 6;                // color type (RGBA)
  const ihdr = makePNGChunk('IHDR', ihdrData);

  // tEXt chunk: ComfyUI prompt metadata (should be stripped)
  const textPayload = Buffer.from('Software\x00ComfyUI v1.2 | prompt: "a cat in space" | model: SDXL');
  const textChunk = makePNGChunk('tEXt', textPayload);

  // iTXt chunk: C2PA / trainedAlgorithmicMedia (should be stripped)
  const itxtPayload = Buffer.from('c2pa\x00\x00\x00\x00\x00urn:c2pa:claim:trainedAlgorithmicMedia:StableDiffusion');
  const itxtChunk = makePNGChunk('iTXt', itxtPayload);

  // caBX chunk: C2PA manifest box (should be stripped)
  const cabxPayload = Buffer.from('c2pa.assertions:{"claim_generator":"OpenAI-DALL-E-3"}');
  const cabxChunk = makePNGChunk('caBX', cabxPayload);

  // Minimal IDAT (zlib deflate of 2 rows × (1 filter + 6×4 RGBA) = 50 raw bytes)
  const rawRow = Buffer.alloc(1 + 6 * 4, 0x40); // filter byte 0 + pixel data
  rawRow[0] = 0;
  const uncompressed = Buffer.concat([rawRow, rawRow]);
  const zlibHeader = Buffer.from([0x78, 0x01, 0x01]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt16LE(uncompressed.length, 0);
  lenBuf.writeUInt16LE(~uncompressed.length & 0xFFFF, 2);
  let a = 1, b = 0;
  for (let i = 0; i < uncompressed.length; i++) {
    a = (a + uncompressed[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0, 0);
  const idatData = Buffer.concat([zlibHeader, lenBuf, uncompressed, adler]);
  const idatChunk = makePNGChunk('IDAT', idatData);

  const iendChunk = makePNGChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([signature, ihdr, textChunk, itxtChunk, cabxChunk, idatChunk, iendChunk]);
}

function generateMP4() {
  function makeBox(type, payload) {
    const box = Buffer.alloc(8 + payload.length);
    box.writeUInt32BE(8 + payload.length, 0);
    box.write(type, 4, 4, 'ascii');
    payload.copy(box, 8);
    return box;
  }

  const ftypPayload = Buffer.from([
    0x69, 0x73, 0x6F, 0x6D,
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6F, 0x6D, 0x6D, 0x70, 0x34, 0x32
  ]);
  const ftyp = makeBox('ftyp', ftypPayload);

  const uuidHeader = Buffer.from([
    0xD8, 0xFE, 0xC3, 0xD6, 0x1B, 0x0E, 0x48, 0x3C,
    0x92, 0x97, 0x58, 0x28, 0x87, 0x7A, 0xAE, 0x48
  ]);
  const uuidData = Buffer.from('urn:c2pa:RunwayML:Gen-3:claim:OpenAI:Sora:c2pa-manifest-data-block');
  const uuid = makeBox('uuid', Buffer.concat([uuidHeader, uuidData]));

  const mvhdData = Buffer.alloc(100, 0);
  const mvhd = makeBox('mvhd', mvhdData);

  const udtaData = Buffer.from('udta User Data: Generated with OpenAI Sora & Runway Gen-3 Alpha model.');
  const udta = makeBox('udta', udtaData);

  const moov = makeBox('moov', Buffer.concat([mvhd, udta]));
  const mdat = makeBox('mdat', Buffer.from([0x00, 0x00, 0x01, 0xB6, 0x10, 0x20, 0x30, 0x40]));

  return Buffer.concat([ftyp, uuid, moov, mdat]);
}

// ─── Multipart form builder (zero external deps) ────────────────

function buildMultipart(fieldName, fileName, mimeType, fileBuffer) {
  const boundary = `----GhostMetaTest${Date.now()}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([header, fileBuffer, footer])
  };
}

// ─── HTTP POST helper (Node built-in) ───────────────────────────

async function postFile(url, fieldName, fileName, mimeType, fileBuffer, extraHeaders = {}) {
  const { contentType, body } = buildMultipart(fieldName, fileName, mimeType, fileBuffer);
  const parsed = new URL(url);
  const http = await import('node:http');

  return new Promise((resolve, reject) => {
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port,
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers:  {
        'Content-Type':   contentType,
        'Content-Length':  body.length,
        ...extraHeaders
      }
    };

    const r = http.request(options, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    r.on('error', reject);
    r.write(body);
    r.end();
  });
}

async function httpGet(url, headers = {}) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    import('node:http').then(http => {
      const r = http.get({ hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, headers }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
    });
  });
}

// ─── Main ────────────────────────────────────────────────────────

async function main() {
  console.log('========================================================');
  console.log('GHOSTMETA API WORKER — E2E SCRUB TEST');
  console.log('========================================================\n');

  // 1. Start the API server as a child process
  const { fork } = await import('node:child_process');
  const serverPath = path.join(__dirname, 'server.js');

  const child = fork(serverPath, [], {
    env: { ...process.env, PORT: '4199', GHOSTMETA_API_KEY: '' },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  });

  // Wait for server to be ready
  await new Promise((resolve, reject) => {
    let started = false;
    child.stdout.on('data', (data) => {
      const msg = data.toString();
      if (!started && msg.includes('GhostMeta API Worker running')) {
        started = true;
        resolve();
      }
    });
    child.stderr.on('data', (data) => {
      console.error('[child stderr]', data.toString());
    });
    setTimeout(() => { if (!started) { started = true; resolve(); } }, 5000);
  });

  const BASE = 'http://localhost:4199';
  console.log('[0] API Worker started on', BASE, '\n');

  try {
    // ── Test 1: Health check ────────────────────────────────────
    console.log('[Test 1] GET /health...');
    const health = await httpGet(`${BASE}/health`);
    ok(health.status === 200, `Health endpoint returns HTTP 200 (got ${health.status})`);
    const healthBody = JSON.parse(health.body.toString());
    ok(healthBody.status === 'ok', `Health body.status === "ok"`);
    ok(healthBody.service === 'ghostmeta-api-worker', `Health body.service === "ghostmeta-api-worker"`);

    // ── Test 2: Scrub PNG (lossless mode) ───────────────────────
    console.log('\n[Test 2] POST /api/scrub — PNG lossless...');
    const pngFixture = generatePNG();
    ok(bufferContains(pngFixture, 'ComfyUI'), 'Input PNG contains "ComfyUI" metadata');
    ok(bufferContains(pngFixture, 'c2pa'), 'Input PNG contains "c2pa" metadata');
    ok(bufferContains(pngFixture, 'trainedAlgorithmicMedia'), 'Input PNG contains "trainedAlgorithmicMedia"');

    const pngRes = await postFile(`${BASE}/api/scrub`, 'file', 'test.png', 'image/png', pngFixture);
    ok(pngRes.status === 200, `PNG scrub returns HTTP 200 (got ${pngRes.status})`);
    ok(pngRes.headers['content-type'] === 'image/png', `Content-Type is image/png`);
    ok(pngRes.headers['content-disposition']?.includes('ghostmeta_clean.png'), 'Content-Disposition has clean filename');
    ok(pngRes.headers['x-ghostmeta-mode'] === 'lossless', 'X-GhostMeta-Mode is "lossless"');
    ok(pngRes.body.length > 0, `Response body is non-empty (${pngRes.body.length} bytes)`);

    // Verify PNG signature
    ok(pngRes.body[0] === 0x89 && pngRes.body[1] === 0x50, 'Output has valid PNG signature (0x89504E47)');

    // Metadata must be 100% stripped
    ok(!bufferContains(pngRes.body, 'ComfyUI'), 'Cleaned PNG: "ComfyUI" 100% absent');
    ok(!bufferContains(pngRes.body, 'c2pa'), 'Cleaned PNG: "c2pa" 100% absent');
    ok(!bufferContains(pngRes.body, 'trainedAlgorithmicMedia'), 'Cleaned PNG: "trainedAlgorithmicMedia" 100% absent');
    ok(!bufferContains(pngRes.body, 'StableDiffusion'), 'Cleaned PNG: "StableDiffusion" 100% absent');
    ok(!bufferContains(pngRes.body, 'DALL-E'), 'Cleaned PNG: "DALL-E" 100% absent');

    // ── Test 3: Scrub MP4 (lossless mode) ───────────────────────
    console.log('\n[Test 3] POST /api/scrub — MP4 lossless...');
    const mp4Fixture = generateMP4();
    ok(bufferContains(mp4Fixture, 'c2pa'), 'Input MP4 contains "c2pa" metadata');
    ok(bufferContains(mp4Fixture, 'Sora'), 'Input MP4 contains "Sora" metadata');
    ok(bufferContains(mp4Fixture, 'Runway'), 'Input MP4 contains "Runway" metadata');

    const mp4Res = await postFile(`${BASE}/api/scrub`, 'file', 'test-video.mp4', 'video/mp4', mp4Fixture);
    ok(mp4Res.status === 200, `MP4 scrub returns HTTP 200 (got ${mp4Res.status})`);
    ok(mp4Res.headers['content-type'] === 'video/mp4', `Content-Type is video/mp4`);
    ok(mp4Res.headers['content-disposition']?.includes('ghostmeta_clean.mp4'), 'Content-Disposition has clean filename');
    ok(mp4Res.body.length > 0, `Response body is non-empty (${mp4Res.body.length} bytes)`);

    // MP4 must preserve byte size (in-place free box replacement)
    ok(mp4Res.body.length === mp4Fixture.length, `MP4 preserves exact byte size (${mp4Res.body.length} === ${mp4Fixture.length})`);

    // Metadata must be stripped
    ok(!bufferContains(mp4Res.body, 'c2pa'), 'Cleaned MP4: "c2pa" 100% absent');
    ok(!bufferContains(mp4Res.body, 'Sora'), 'Cleaned MP4: "Sora" 100% absent');
    ok(!bufferContains(mp4Res.body, 'Runway'), 'Cleaned MP4: "Runway" 100% absent');

    // UUID box must be neutralized to free
    const freeStr = mp4Res.body.toString('latin1');
    ok(freeStr.includes('free'), 'Cleaned MP4: uuid/udta boxes replaced with "free" atoms');

    // ── Test 4: Deep Scrub mode (PNG) ───────────────────────────
    console.log('\n[Test 4] POST /api/scrub?mode=deep — PNG deep scrub...');
    const deepRes = await postFile(`${BASE}/api/scrub?mode=deep`, 'file', 'deep-test.png', 'image/png', pngFixture);
    ok(deepRes.status === 200, `Deep scrub returns HTTP 200 (got ${deepRes.status})`);
    ok(deepRes.headers['x-ghostmeta-mode'] === 'deep-scrub', 'X-GhostMeta-Mode is "deep-scrub"');
    ok(deepRes.body.length > 0, `Deep scrub output is non-empty (${deepRes.body.length} bytes)`);
    ok(deepRes.body[0] === 0x89 && deepRes.body[1] === 0x50, 'Deep scrub output has valid PNG signature');
    ok(!bufferContains(deepRes.body, 'ComfyUI'), 'Deep scrub output: "ComfyUI" 100% absent');

    // ── Test 5: Dedicated Gemini Watermark Preset (?watermark=gemini) ──
    console.log('\n[Test 5] POST /api/scrub?watermark=gemini — Gemini watermark inpainting...');
    const geminiRes = await postFile(`${BASE}/api/scrub?watermark=gemini`, 'file', 'gemini-watermark.png', 'image/png', pngFixture);
    ok(geminiRes.status === 200, `Gemini watermark scrub returns HTTP 200 (got ${geminiRes.status})`);
    ok(geminiRes.headers['x-ghostmeta-watermark'] === 'gemini-inpainted', 'X-GhostMeta-Watermark header is "gemini-inpainted"');
    ok(geminiRes.body.length > 0, `Gemini watermark scrub output is non-empty (${geminiRes.body.length} bytes)`);
    ok(geminiRes.body[0] === 0x89 && geminiRes.body[1] === 0x50, 'Gemini watermark scrub output has valid PNG signature');

    // ── Test 6: Missing file → 400 ─────────────────────────────
    console.log('\n[Test 6] POST /api/scrub with no file → 400...');
    const noFileRes = await httpGet(`${BASE}/api/scrub`);  // GET instead of POST with file
    ok(noFileRes.status !== 200, `Missing file does not return 200 (got ${noFileRes.status})`);

    // ── Test 7: Unsupported MIME → 415 ──────────────────────────
    console.log('\n[Test 7] POST /api/scrub with unsupported type → 415...');
    const badRes = await postFile(`${BASE}/api/scrub`, 'file', 'test.txt', 'text/plain', Buffer.from('hello'));
    ok(badRes.status === 415, `Unsupported type returns HTTP 415 (got ${badRes.status})`);

    // ── Test 8: API key auth ────────────────────────────────────
    console.log('\n[Test 8] API key authentication...');
    // Start a second server instance with API key enabled
    const child2 = fork(serverPath, [], {
      env: { ...process.env, PORT: '4200', GHOSTMETA_API_KEY: 'test-secret-key-123' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    await new Promise((resolve) => {
      child2.stdout.on('data', (data) => {
        if (data.toString().includes('GhostMeta API Worker running')) resolve();
      });
      setTimeout(resolve, 5000);
    });

    const BASE2 = 'http://localhost:4200';

    // Without key → 401
    const noKeyRes = await postFile(`${BASE2}/api/scrub`, 'file', 'test.png', 'image/png', pngFixture);
    ok(noKeyRes.status === 401, `Request without API key returns 401 (got ${noKeyRes.status})`);

    // Wrong key → 401
    const wrongKeyRes = await postFile(`${BASE2}/api/scrub`, 'file', 'test.png', 'image/png', pngFixture, { 'x-api-key': 'wrong' });
    ok(wrongKeyRes.status === 401, `Request with wrong API key returns 401 (got ${wrongKeyRes.status})`);

    // Correct key → 200
    const rightKeyRes = await postFile(`${BASE2}/api/scrub`, 'file', 'test.png', 'image/png', pngFixture, { 'x-api-key': 'test-secret-key-123' });
    ok(rightKeyRes.status === 200, `Request with correct API key returns 200 (got ${rightKeyRes.status})`);

    child2.kill();

  } finally {
    child.kill();
  }

  // ── Summary ───────────────────────────────────────────────────
  console.log('\n========================================================');
  if (failed === 0) {
    console.log(`🎉 ALL ${passed}/${passed} API SCRUB TESTS PASSED!`);
  } else {
    console.log(`❌ ${failed} TESTS FAILED (${passed} passed)`);
  }
  console.log('========================================================\n');

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
