/**
 * GhostMeta AI — Production Vercel Serverless API Endpoint
 * POST /api/scrub
 *
 * Supports:
 *  - multipart/form-data with binary field "file"
 *  - application/json with { "url": "https://..." } (supports Google Drive & redirects)
 *  - Optional x-api-key header checked against process.env.GHOSTMETA_API_KEY
 *  - Query params: ?mode=lossless|deep and ?watermark=gemini
 */

import { timingSafeEqual } from 'node:crypto';
import {
  detectMediaMime,
  MAX_REMOTE_FETCH_BYTES,
  scrubMediaBuffer
} from './_lib/scrub-engine.js';

const VERCEL_MAX_RESPONSE_BYTES = 4.4 * 1024 * 1024; // Leave headroom under Vercel's 4.5 MB limit

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
  'Access-Control-Expose-Headers': 'Content-Disposition, X-GhostMeta-Mode, X-GhostMeta-Watermark, X-GhostMeta-MP4-Patched, X-GhostMeta-Ms'
};

function jsonError(status, message) {
  return Response.json({ error: message }, { status, headers: CORS_HEADERS });
}

function isApiKeyValid(provided, expected) {
  if (!expected) return true;
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Normalize Google Drive share links to direct download URLs when possible.
 * @param {string} rawUrl
 * @returns {URL}
 */
function normalizeTargetUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }

  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    throw new Error('Blocked disallowed metadata host.');
  }

  // Convert https://drive.google.com/file/d/<ID>/view... -> /uc?export=download&id=<ID>
  if (host === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/^\/file\/d\/([^/]+)/);
    if (fileMatch) {
      return new URL(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileMatch[1])}`);
    }
    if (parsed.pathname === '/open' && parsed.searchParams.get('id')) {
      return new URL(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(parsed.searchParams.get('id'))}`);
    }
  }

  return parsed;
}

/**
 * Read a fetch Response body safely with an upper byte limit.
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readResponseWithLimit(res, maxBytes) {
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error(`Remote file exceeds maximum fetch limit (${Math.round(maxBytes / (1024 * 1024))} MB).`);
  }

  if (!res.body) {
    return Buffer.from(await res.arrayBuffer());
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Remote file exceeds maximum fetch limit (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks, total);
}

/**
 * Extract filename from Content-Disposition header if present.
 */
function parseFilenameFromHeader(headerValue) {
  if (!headerValue) return '';
  const utf8Match = headerValue.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = headerValue.match(/filename="?([^";]+)"?/i);
  return plainMatch ? plainMatch[1].trim() : '';
}

/**
 * Fetch remote media server-side, following redirects and handling Google Drive confirm interstitials.
 * @param {string} rawUrl
 */
async function fetchRemoteMedia(rawUrl) {
  const targetUrl = normalizeTargetUrl(rawUrl);
  const fetchOpts = {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
    headers: {
      'User-Agent': 'GhostMeta-AI/1.0 (+https://ghostmeta-ai.vercel.app)',
      'Accept': 'image/*,video/*,application/octet-stream,*/*;q=0.8'
    }
  };

  let res = await fetch(targetUrl.toString(), fetchOpts);
  if (!res.ok) {
    throw new Error(`Failed to fetch remote URL (HTTP ${res.status} ${res.statusText}).`);
  }

  let contentType = (res.headers.get('content-type') || '').toLowerCase();
  const isDriveHost =
    targetUrl.hostname.toLowerCase().includes('drive.google.com') ||
    targetUrl.hostname.toLowerCase().includes('drive.usercontent.google.com');

  // Handle Google Drive virus-scan / large-file confirmation HTML interstitial
  if (contentType.includes('text/html') && isDriveHost) {
    const html = await res.text();
    const confirmUrlMatch = html.match(/action="(https:\/\/drive\.usercontent\.google\.com\/download[^"]*)"/i);
    let retryUrl = null;

    if (confirmUrlMatch) {
      const formUrl = new URL(confirmUrlMatch[1].replace(/&amp;/g, '&'));
      const inputMatches = [...html.matchAll(/<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi)];
      for (const m of inputMatches) {
        formUrl.searchParams.set(m[1], m[2]);
      }
      retryUrl = formUrl.toString();
    } else {
      const id = targetUrl.searchParams.get('id');
      const uuidMatch = html.match(/uuid=([a-zA-Z0-9_-]+)/);
      if (id) {
        const direct = new URL('https://drive.usercontent.google.com/download');
        direct.searchParams.set('id', id);
        direct.searchParams.set('export', 'download');
        direct.searchParams.set('confirm', 't');
        if (uuidMatch) direct.searchParams.set('uuid', uuidMatch[1]);
        retryUrl = direct.toString();
      }
    }

    if (retryUrl) {
      res = await fetch(retryUrl, fetchOpts);
      if (!res.ok) {
        throw new Error(`Google Drive download retry failed (HTTP ${res.status}).`);
      }
      contentType = (res.headers.get('content-type') || '').toLowerCase();
    }
  }

  if (contentType.includes('text/html')) {
    throw new Error(
      'Remote URL returned an HTML page instead of a media file. For Google Drive links, verify sharing is set to "Anyone with the link".'
    );
  }

  const buffer = await readResponseWithLimit(res, MAX_REMOTE_FETCH_BYTES);
  const filename =
    parseFilenameFromHeader(res.headers.get('content-disposition')) ||
    targetUrl.pathname.split('/').pop() ||
    'remote-media';

  return { buffer, declaredMime: contentType, filename };
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request) {
  const startMs = Date.now();

  try {
    // 1. Authentication check
    const expectedKey = process.env.GHOSTMETA_API_KEY;
    if (expectedKey) {
      const providedKey = request.headers.get('x-api-key');
      if (!isApiKeyValid(providedKey, expectedKey)) {
        return jsonError(401, 'Unauthorized: invalid or missing x-api-key header.');
      }
    }

    // 2. Parse query parameters
    const reqUrl = new URL(request.url);
    let modeRaw = reqUrl.searchParams.get('mode') ?? '';
    let watermarkRaw = reqUrl.searchParams.get('watermark') ?? '';
    const durationRaw = reqUrl.searchParams.get('duration');

    // 3. Parse request body (multipart/form-data or application/json)
    const reqContentType = (request.headers.get('content-type') || '').toLowerCase();
    let inputBuffer;
    let declaredMime = '';
    let filename = '';

    if (reqContentType.includes('multipart/form-data')) {
      let formData;
      try {
        formData = await request.formData();
      } catch {
        return jsonError(400, 'Invalid multipart/form-data body.');
      }

      const file = formData.get('file');
      if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
        return jsonError(400, 'Missing required "file" binary field in multipart/form-data.');
      }

      if (!modeRaw && typeof formData.get('mode') === 'string') {
        modeRaw = formData.get('mode');
      }
      if (!watermarkRaw && typeof formData.get('watermark') === 'string') {
        watermarkRaw = formData.get('watermark');
      }

      inputBuffer = Buffer.from(await file.arrayBuffer());
      declaredMime = file.type || '';
      filename = file.name || 'upload';
    } else if (reqContentType.includes('application/json')) {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonError(400, 'Invalid JSON body.');
      }

      if (!modeRaw && typeof body?.mode === 'string') {
        modeRaw = body.mode;
      }
      if (!watermarkRaw && typeof body?.watermark === 'string') {
        watermarkRaw = body.watermark;
      }

      const rawDataUri = typeof body?.dataUri === 'string' ? body.dataUri.trim() : '';
      const rawBase64 = typeof body?.base64 === 'string' ? body.base64.trim() : '';

      if (rawDataUri) {
        const match = rawDataUri.match(/^data:([^;]+);base64,(.+)$/s);
        if (!match) {
          return jsonError(400, 'Invalid "dataUri" format. Expected "data:<mime>;base64,<data>".');
        }
        declaredMime = match[1].trim().toLowerCase();
        inputBuffer = Buffer.from(match[2].trim(), 'base64');
        filename = body.filename || 'upload';
      } else if (rawBase64) {
        declaredMime = typeof body?.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
        inputBuffer = Buffer.from(rawBase64, 'base64');
        filename = body.filename || 'upload';
      } else if (typeof body?.url === 'string' && body.url.trim()) {
        try {
          const fetched = await fetchRemoteMedia(body.url.trim());
          inputBuffer = fetched.buffer;
          declaredMime = fetched.declaredMime;
          filename = fetched.filename;
        } catch (err) {
          return jsonError(400, err.message || 'Failed to fetch remote URL.');
        }
      } else {
        return jsonError(400, 'Missing required "url", "dataUri", or "base64" field in JSON body.');
      }
    } else {
      return jsonError(
        415,
        'Unsupported Content-Type. Send "multipart/form-data" with field "file" or "application/json" with { "url": "..." }.'
      );
    }

    if (!inputBuffer || inputBuffer.length === 0) {
      return jsonError(400, 'Input file is empty.');
    }

    // 4. Validate query/body options
    const mode = modeRaw.trim().toLowerCase() || 'lossless';
    if (mode !== 'lossless' && mode !== 'deep') {
      return jsonError(400, `Invalid mode "${modeRaw}". Supported values: "lossless", "deep".`);
    }

    const wmNormalized = watermarkRaw.trim().toLowerCase();
    let watermark = null;
    if (wmNormalized === 'auto' || wmNormalized === 'ai') {
      watermark = 'auto';
    } else if (wmNormalized === 'gemini' || wmNormalized === 'sparkle' || wmNormalized === 'true' || wmNormalized === '1') {
      watermark = 'gemini';
    } else if (wmNormalized && wmNormalized !== 'none' && wmNormalized !== 'false' && wmNormalized !== '0') {
      return jsonError(400, `Invalid watermark "${watermarkRaw}". Supported values: "auto", "gemini".`);
    }

    const durationSeconds = durationRaw ? Number(durationRaw) : null;

    // 5. Detect true media MIME type
    const mediaMime = detectMediaMime(inputBuffer, declaredMime, filename);
    if (!mediaMime) {
      return jsonError(
        415,
        `Unsupported media type "${declaredMime || 'unknown'}". Supported: image/jpeg, image/png, image/webp, video/mp4, video/quicktime, video/webm.`
      );
    }

    // 6. Execute scrubbing pipeline
    const result = await scrubMediaBuffer(inputBuffer, mediaMime, {
      mode,
      watermark,
      durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null
    });

    if (result.buffer.length > VERCEL_MAX_RESPONSE_BYTES) {
      return jsonError(
        413,
        `Scrubbed file (${(result.buffer.length / (1024 * 1024)).toFixed(2)} MB) exceeds Vercel's 4.5 MB serverless response limit. For images, retry with ?mode=deep to auto-compress under 4 MB.`
      );
    }

    const elapsedMs = Date.now() - startMs;
    const outFilename = `scrubbed.${result.ext}`;

    return new Response(result.buffer, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': result.contentType,
        'Content-Disposition': `attachment; filename="${outFilename}"`,
        'Content-Length': String(result.buffer.length),
        'Cache-Control': 'no-store',
        'X-GhostMeta-Mode': result.modeUsed,
        'X-GhostMeta-Watermark': result.watermarkMode || (result.watermarkRemoved ? 'gemini-removed' : 'none'),
        'X-GhostMeta-MP4-Patched': result.mp4DurationPatched ? 'true' : 'false',
        'X-GhostMeta-Ms': String(elapsedMs)
      }
    });
  } catch (err) {
    console.error('[/api/scrub] Error:', err);
    return jsonError(500, err.message || 'Internal scrubbing error.');
  }
}
