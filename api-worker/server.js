/**
 * GhostMeta API Worker — Express Microservice
 *
 * POST /api/scrub   — scrub a single file (multipart/form-data, field: "file")
 * GET  /health      — readiness probe
 *
 * Reuses the exact same lossless binary parsers as the client-side PWA so the
 * output is identical.  Optionally applies server-side Deep Scrub via Sharp.
 *
 * Environment variables:
 *   PORT              — listen port (default 4100)
 *   GHOSTMETA_API_KEY — if set, every request must include x-api-key header
 *   MAX_FILE_MB       — upload size limit in MiB (default 500)
 */

import express      from 'express';
import multer       from 'multer';
import { randomUUID } from 'node:crypto';
import path         from 'node:path';

import {
  PNGCleaner,
  JPEGCleaner,
  WebPCleaner,
  MP4Cleaner,
  WebMCleaner
} from './cleaners.js';

import { deepScrubImage } from './deep-scrub.js';

// ─── Config ──────────────────────────────────────────────────────
const PORT          = parseInt(process.env.PORT, 10) || 4100;
const API_KEY       = process.env.GHOSTMETA_API_KEY || '';
const MAX_FILE_MB   = parseInt(process.env.MAX_FILE_MB, 10) || 500;

// ─── Express App ─────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');

// JSON body parser for non-multipart routes
app.use(express.json());

// ─── Multer (in-memory) ──────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024 }
});

// ─── Middleware: Optional API Key Auth ───────────────────────────
function authGuard(req, res, next) {
  if (!API_KEY) return next();                           // no key configured → open
  const provided = req.headers['x-api-key'] || '';
  if (provided === API_KEY) return next();
  return res.status(401).json({ error: 'Unauthorized – invalid or missing x-api-key header.' });
}

// ─── Health check ────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'ghostmeta-api-worker', timestamp: new Date().toISOString() });
});

// ─── MIME → cleaner lookup ───────────────────────────────────────
const MIME_MAP = {
  // images
  'image/png':  { ext: 'png',  cleaner: PNGCleaner,  contentType: 'image/png'  },
  'image/jpeg': { ext: 'jpg',  cleaner: JPEGCleaner, contentType: 'image/jpeg' },
  'image/webp': { ext: 'webp', cleaner: WebPCleaner, contentType: 'image/webp' },
  // videos
  'video/mp4':       { ext: 'mp4',  cleaner: MP4Cleaner,  contentType: 'video/mp4'       },
  'video/quicktime': { ext: 'mov',  cleaner: MP4Cleaner,  contentType: 'video/quicktime' },
  'video/webm':      { ext: 'webm', cleaner: WebMCleaner, contentType: 'video/webm'      },
};

// Extension fallback for file name heuristics
const EXT_MAP = {
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4':  'video/mp4',
  '.m4v':  'video/mp4',
  '.mov':  'video/quicktime',
  '.webm': 'video/webm',
};

function resolveMime(file) {
  if (MIME_MAP[file.mimetype]) return file.mimetype;
  const ext = path.extname(file.originalname || '').toLowerCase();
  return EXT_MAP[ext] || file.mimetype;
}

// ─── POST /api/scrub ─────────────────────────────────────────────
app.post('/api/scrub', authGuard, upload.single('file'), async (req, res) => {
  const start = Date.now();
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Missing required "file" field (multipart/form-data).' });
    }

    const mime   = resolveMime(req.file);
    const entry  = MIME_MAP[mime];
    if (!entry) {
      return res.status(415).json({
        error: `Unsupported file type "${mime}". Accepted: ${Object.keys(MIME_MAP).join(', ')}`
      });
    }

    const mode = (req.query.mode || req.body?.mode || 'lossless').toLowerCase();
    const watermarkParam = (req.query.watermark || req.body?.watermark || req.query.corner || req.body?.corner || '').toLowerCase();
    const isGeminiWatermark = watermarkParam === 'gemini' || watermarkParam === 'sparkle' || watermarkParam === 'diamond';
    const isWatermarkRequested = isGeminiWatermark || watermarkParam === 'true' || watermarkParam === '1';

    const isDeep = mode === 'deep';
    const isImage = mime.startsWith('image/');

    const inputBuffer = req.file.buffer;

    // ── Step 1: Lossless container binary clean (always runs) ───
    let cleanedBytes;
    if (entry.cleaner === WebMCleaner) {
      // WebMCleaner only has patchDuration; for metadata stripping WebM is pass-through
      cleanedBytes = new Uint8Array(inputBuffer);
    } else {
      cleanedBytes = entry.cleaner.clean(inputBuffer);
    }

    // ── Step 2 (optional): Deep Scrub & Watermark Inpainting via Sharp (images) ───
    let outputBuffer;
    let watermarkInpainted = false;
    if (isImage && (isDeep || isWatermarkRequested)) {
      outputBuffer = await deepScrubImage(Buffer.from(cleanedBytes), mime, {
        watermark: isGeminiWatermark ? 'gemini' : (isWatermarkRequested ? 'gemini' : false),
        antiSynthID: isDeep
      });
      if (isWatermarkRequested) {
        watermarkInpainted = true;
      }
    } else {
      outputBuffer = Buffer.from(cleanedBytes);
    }

    // ── Build filename ──────────────────────────────────────────
    const baseName = path.parse(req.file.originalname || 'file').name;
    const outName  = `${baseName}_ghostmeta_clean.${entry.ext}`;

    // ── Send cleaned binary ─────────────────────────────────────
    const elapsed = Date.now() - start;
    res.set({
      'Content-Type':           entry.contentType,
      'Content-Disposition':    `attachment; filename="${outName}"`,
      'Content-Length':         outputBuffer.length,
      'X-GhostMeta-Mode':      isDeep ? 'deep-scrub' : 'lossless',
      'X-GhostMeta-Watermark': watermarkInpainted ? 'gemini-inpainted' : 'none',
      'X-GhostMeta-Ms':        String(elapsed),
    });

    return res.send(outputBuffer);

  } catch (err) {
    console.error('[/api/scrub] Error:', err);
    return res.status(500).json({ error: err.message || 'Internal cleaning error.' });
  }
});

// ─── Error handler ───────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File exceeds ${MAX_FILE_MB} MiB limit.` });
  }
  console.error('[Global Error]', err);
  res.status(500).json({ error: err.message || 'Internal server error.' });
});

// ─── Start ───────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🛡️  GhostMeta API Worker running on http://localhost:${PORT}`);
  console.log(`   POST /api/scrub   — scrub a file (multipart/form-data, field: "file")`);
  console.log(`   GET  /health      — readiness probe`);
  console.log(`   Auth: ${API_KEY ? 'ENABLED (x-api-key required)' : 'DISABLED (open access)'}`);
  console.log(`   Max upload: ${MAX_FILE_MB} MiB\n`);
});

export default app;
