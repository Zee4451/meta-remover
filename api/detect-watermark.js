/**
 * GhostMeta AI — Gemini Vision Watermark Auto-Detection Endpoint
 * GET  /api/detect-watermark -> capability check ({ ok, aiAvailable, model })
 * POST /api/detect-watermark -> analyzes 1 image or up to 4 video keyframes via Gemini Vision
 *                               and returns normalized (0.0-1.0) bounding boxes for visible watermarks.
 */

import { GoogleGenAI } from '@google/genai';

const PRIMARY_MODEL = process.env.GEMINI_WATERMARK_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-4-hydrogen';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
  'Cache-Control': 'no-store'
};

const DETECTION_SCHEMA = {
  type: 'object',
  properties: {
    watermarks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          frameIndex: { type: 'integer' },
          ymin: { type: 'number' },
          xmin: { type: 'number' },
          ymax: { type: 'number' },
          xmax: { type: 'number' },
          label: { type: 'string' },
          confidence: { type: 'number' }
        },
        required: ['frameIndex', 'ymin', 'xmin', 'ymax', 'xmax', 'label', 'confidence']
      }
    }
  },
  required: ['watermarks']
};

function getGeminiApiKey() {
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

function stripDataUrlPrefix(b64) {
  if (typeof b64 !== 'string') return '';
  const commaIdx = b64.indexOf(',');
  if (b64.startsWith('data:') && commaIdx !== -1) {
    return b64.slice(commaIdx + 1).trim();
  }
  return b64.trim();
}

function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

function boxIoU(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Convert Gemini [0..1000] [ymin, xmin, ymax, xmax] detections into clean normalized boxes,
 * merging consistent static watermarks across video frames and assigning time windows to moving ones.
 */
export function normalizeAndMergeDetections(rawWatermarks, frames) {
  if (!Array.isArray(rawWatermarks) || rawWatermarks.length === 0) return [];

  const pad = 0.002; // Minimal anti-alias margin; avoid inflating tight icon detections
  const perFrame = [];

  const isEdgeOrCornerBox = (x, y, w, h) => {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const inCorner = (cx <= 0.28 || cx >= 0.72) && (cy <= 0.26 || cy >= 0.74);
    const inTopBottomStrip = cy <= 0.14 || cy >= 0.86;
    const touchesOuterRim = x <= 0.03 || y <= 0.03 || (x + w) >= 0.97 || (y + h) >= 0.97;
    return inCorner || inTopBottomStrip || touchesOuterRim;
  };
  const namedWatermarkRe = /gemini|imagen|veo|sora|runway|kling|luma|pika|hailuo|midjourney|meta|grok|tiktok|capcut|reels|shutterstock|getty|istock|adobe|alamy|freepik|sparkle/i;

  for (const item of rawWatermarks) {
    if (!item || typeof item !== 'object') continue;
    const conf = Number(item.confidence ?? 0);
    if (!Number.isFinite(conf) || conf < 0.62) continue;

    const frameIdx = Math.max(0, Math.min(frames.length - 1, Number(item.frameIndex ?? 0) | 0));
    const ymin = Number(item.ymin);
    const xmin = Number(item.xmin);
    const ymax = Number(item.ymax);
    const xmax = Number(item.xmax);
    if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) continue;

    // Support both 0..1000 Gemini convention and accidental 0..1 outputs
    const scale = Math.max(ymin, xmin, ymax, xmax) <= 1.05 ? 1 : 1000;
    const nx1 = clamp01(xmin / scale - pad);
    const ny1 = clamp01(ymin / scale - pad);
    const nx2 = clamp01(xmax / scale + pad);
    const ny2 = clamp01(ymax / scale + pad);
    const nw = nx2 - nx1;
    const nh = ny2 - ny1;

    // Reject degenerate or overly massive boxes (>35% of frame area) that would blur main content
    if (nw < 0.01 || nh < 0.01 || nw * nh > 0.35) continue;

    const label = String(item.label || 'AI Watermark').slice(0, 40);
    const inEdge = isEdgeOrCornerBox(nx1, ny1, nw, nh);
    const isNamedBrand = namedWatermarkRe.test(label);

    // Reject ambiguous interior scene detections (lights, UI cards, laptops, chairs, bokeh)
    if (!inEdge && !(isNamedBrand && conf >= 0.86)) continue;

    perFrame.push({
      frameIndex: frameIdx,
      timestamp: Number(frames[frameIdx]?.timestamp ?? 0),
      x: +nx1.toFixed(4),
      y: +ny1.toFixed(4),
      w: +nw.toFixed(4),
      h: +nh.toFixed(4),
      label,
      confidence: +Math.min(1, Math.max(0, conf)).toFixed(2)
    });
  }

  if (perFrame.length === 0) return [];

  // Single image or single frame: deduplicate overlapping boxes on the same frame
    if (frames.length <= 1) {
      const merged = [];
      for (const box of perFrame.sort((a, b) => b.confidence - a.confidence)) {
        const existing = merged.find(m => boxIoU(m, box) >= 0.35);
        if (existing) {
          const rx2 = Math.max(existing.x + existing.w, box.x + box.w);
          const ry2 = Math.max(existing.y + existing.h, box.y + box.h);
          existing.x = +Math.min(existing.x, box.x).toFixed(4);
          existing.y = +Math.min(existing.y, box.y).toFixed(4);
          existing.w = +(rx2 - existing.x).toFixed(4);
          existing.h = +(ry2 - existing.y).toFixed(4);
          existing.confidence = Math.max(existing.confidence, box.confidence);
        } else {
          merged.push({
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            label: box.label,
            confidence: box.confidence,
            aiDetected: true,
            startTime: 0,
            endTime: Infinity
          });
        }
      }
      return merged.slice(0, 3);
    }

  // Multi-frame video: cluster spatially consistent detections across frames
  const clusters = [];
  for (const box of perFrame) {
    const cx = box.x + box.w * 0.5;
    const cy = box.y + box.h * 0.5;
    const match = clusters.find(c => {
      const mcx = c.x + c.w * 0.5;
      const mcy = c.y + c.h * 0.5;
      const dist = Math.hypot(cx - mcx, cy - mcy);
      return boxIoU(c, box) >= 0.25 || dist < 0.065;
    });

    if (match) {
      const rx2 = Math.max(match.x + match.w, box.x + box.w);
      const ry2 = Math.max(match.y + match.h, box.y + box.h);
      match.x = +Math.min(match.x, box.x).toFixed(4);
      match.y = +Math.min(match.y, box.y).toFixed(4);
      match.w = +(rx2 - match.x).toFixed(4);
      match.h = +(ry2 - match.y).toFixed(4);
      match.confidence = Math.max(match.confidence, box.confidence);
      match.frameIndices.add(box.frameIndex);
      match.timestamps.push(box.timestamp);
      match.members.push(box);
    } else {
      clusters.push({
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        label: box.label,
        confidence: box.confidence,
        frameIndices: new Set([box.frameIndex]),
        timestamps: [box.timestamp],
        members: [box]
      });
    }
  }

  // Keep persistent multi-frame clusters; for 3+ frames, discard isolated 1-frame hallucinations
  // (allow high-confidence named moving watermarks or 2-frame pairs where switching happens once per frame)
  const sortedTimestamps = frames.map(f => Number(f.timestamp ?? 0)).sort((a, b) => a - b);
  const hasPersistentCluster = clusters.some(c => c.frameIndices.size >= 2);
  const filteredClusters = clusters.filter((c) => {
    if (c.frameIndices.size >= 2) return true;
    if (frames.length <= 2) return c.confidence >= 0.78;
    // In a 3+ frame video: if another cluster is genuinely persistent across frames, drop 1-frame noise
    if (hasPersistentCluster) {
      return namedWatermarkRe.test(c.label || '') && c.confidence >= 0.90 && isEdgeOrCornerBox(c.x, c.y, c.w, c.h);
    }
    return c.confidence >= 0.88 && isEdgeOrCornerBox(c.x, c.y, c.w, c.h);
  });

  return filteredClusters
    .sort((a, b) => (b.frameIndices.size - a.frameIndices.size) || (b.confidence - a.confidence))
    .slice(0, 3)
    .map(c => {
      const boxList = c.members || [c];
      const median = (arr) => {
        const s = [...arr].sort((x, y) => x - y);
        const m = Math.floor(s.length / 2);
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
      };
      const mx1 = +median(boxList.map(b => b.x)).toFixed(4);
      const my1 = +median(boxList.map(b => b.y)).toFixed(4);
      const mx2 = +median(boxList.map(b => b.x + b.w)).toFixed(4);
      const my2 = +median(boxList.map(b => b.y + b.h)).toFixed(4);
      const mw = +Math.max(0.01, mx2 - mx1).toFixed(4);
      const mh = +Math.max(0.01, my2 - my1).toFixed(4);

      const isStaticAcrossVideo = c.frameIndices.size >= Math.max(2, Math.ceil(frames.length * 0.4)) || clusters.length === 1;
      if (isStaticAcrossVideo) {
        return {
          x: mx1,
          y: my1,
          w: mw,
          h: mh,
          label: c.label,
          confidence: c.confidence,
          aiDetected: true,
          startTime: 0,
          endTime: Infinity
        };
      }

      const fIndices = [...c.frameIndices].sort((a, b) => a - b);
      const firstIdx = fIndices[0];
      const lastIdx = fIndices[fIndices.length - 1];
      const firstTs = Number(frames[firstIdx]?.timestamp ?? 0);
      const lastTs = Number(frames[lastIdx]?.timestamp ?? firstTs);
      const prevTs = firstIdx > 0 ? sortedTimestamps[firstIdx - 1] : 0;
      const nextTs = lastIdx < sortedTimestamps.length - 1 ? sortedTimestamps[lastIdx + 1] : Infinity;
      const startTime = firstIdx === 0 ? 0 : +((prevTs + firstTs) * 0.5).toFixed(2);
      const endTime = nextTs === Infinity ? Infinity : +((lastTs + nextTs) * 0.5).toFixed(2);

      return {
        x: mx1,
        y: my1,
        w: mw,
        h: mh,
        label: c.label,
        confidence: c.confidence,
        aiDetected: true,
        startTime,
        endTime
      };
    })
    .sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
}

function buildDetectionPrompt(mediaType, frameCount) {
  return [
    `You are a precision computer-vision watermark detector analyzing ${frameCount} ${mediaType === 'video' ? 'chronological video frames' : 'image'} (frameIndex 0 to ${frameCount - 1}).`,
    mediaType === 'video'
      ? 'VIDEO RULE: Inspect EVERY frame (0 through ' + (frameCount - 1) + ') and report ONLY real overlaid watermarks that clearly sit on top of the frame. Do NOT invent extra detections on moving furniture, lighting, or scene text.'
      : '',
    'Task: Locate ONLY overlaid watermarks or AI generator corner stamps placed on top of the visual media.',
    'Common examples to detect:',
    '- Google Gemini / Imagen 4-point sparkle icon (✦) or "Imagen" / "Veo" text badge in a corner (including faint, semi-transparent grey/white 4-point stars over furniture, phones, or shadows)',
    '- OpenAI Sora / ChatGPT watermark, Runway, Kling, Luma, Pika, Hailuo, Midjourney, Meta AI, Grok, Higgsfield',
    '- Social/editor overlays: TikTok logo + @handle, CapCut, Reels, YouTube Shorts, Canva, stock photo watermarks (Shutterstock, Getty, iStock, Adobe Stock, Freepik)',
    '- Corner "AI Generated" / "Made with AI" badges near outer frame edges/corners',
    'STRICT EXCLUSIONS — DO NOT mark:',
    '- Ad headlines, marketing text, UI mockups on laptops/phones, glowing 3D badges/holograms (e.g. "0% TRANSACTION FEES"), lamps, window light/glare, sparkles/bokeh inside the scene, furniture, faces, or objects.',
    '- NEVER return duplicate or speculative "watermark" boxes in the middle of a scene when a clean corner watermark (like the bottom-right Gemini sparkle) is present.',
    'Coordinate format: Return PIXEL-TIGHT bounding boxes using [ymin, xmin, ymax, xmax] normalized to 0..1000 (where 0 is top/left and 1000 is bottom/right).',
    'STRICT TIGHTNESS RULES:',
    '- Hug ONLY the exact outermost visible pixels/tips/strokes of the watermark glyph, sparkle, or text with ZERO extra empty background margin.',
    '- Do NOT include nearby scene captions, edges, or blank corner space inside the box.',
    '- Small corner icons like the Google Gemini 4-point sparkle (✦) are very compact (usually 25–65 units wide and tall out of 1000); keep their box tight around the star tips.',
    'If there is NO visible watermark, return {"watermarks": []}.'
  ].filter(Boolean).join('\n');
}

async function runGeminiDetection(apiKey, mediaType, frames) {
  const client = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  const prompt = buildDetectionPrompt(mediaType, frames.length);
  const input = [
    { type: 'text', text: prompt },
    ...frames.map((f) => ({
      type: 'image',
      data: f.data,
      mime_type: f.mimeType
    }))
  ];

  const modelsToTry = PRIMARY_MODEL === FALLBACK_MODEL
    ? [PRIMARY_MODEL]
    : [PRIMARY_MODEL, FALLBACK_MODEL];

  let lastErr = null;
  for (const model of modelsToTry) {
    try {
      const interaction = await client.interactions.create({
        model,
        store: false,
        input,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: DETECTION_SCHEMA
        }
      });

      const text = interaction.output_text || '{}';
      const parsed = JSON.parse(text);
      const boxes = normalizeAndMergeDetections(parsed.watermarks || [], frames);
      return { model, boxes };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error('Gemini watermark detection failed.');
}

/**
 * Reusable programmatic AI watermark detection for other server modules (e.g., /api/scrub?watermark=auto).
 * @param {'image'|'video'} mediaType
 * @param {Array<{ data: string, mimeType: string, timestamp?: number }>} frames
 * @returns {Promise<{ aiAvailable: boolean, model: string|null, boxes: Array<Object> }>}
 */
export async function detectWatermarksFromFrames(mediaType, frames) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return { aiAvailable: false, model: null, boxes: [] };
  }
  const { model, boxes } = await runGeminiDetection(apiKey, mediaType, frames);
  return { aiAvailable: true, model, boxes };
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  const aiAvailable = Boolean(getGeminiApiKey());
  return Response.json(
    {
      ok: true,
      aiAvailable,
      model: aiAvailable ? PRIMARY_MODEL : null
    },
    { status: 200, headers: CORS_HEADERS }
  );
}

export async function POST(request) {
  const startMs = Date.now();
  try {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
      return Response.json(
        {
          ok: true,
          aiAvailable: false,
          boxes: [],
          reason: 'GEMINI_API_KEY is not configured in environment.'
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON request body.' }, { status: 400, headers: CORS_HEADERS });
    }

    const mediaType = body?.mediaType === 'video' ? 'video' : 'image';
    let rawFrames = [];

    if (Array.isArray(body?.frames) && body.frames.length > 0) {
      rawFrames = body.frames.slice(0, 12);
    } else if (typeof body?.image === 'string' && body.image.trim()) {
      rawFrames = [{ data: body.image, mimeType: body.mimeType || 'image/jpeg', timestamp: 0 }];
    }

    if (rawFrames.length === 0) {
      return Response.json({ error: 'Missing "frames" array or "image" base64 payload.' }, { status: 400, headers: CORS_HEADERS });
    }

    const frames = rawFrames
      .map((f) => ({
        data: stripDataUrlPrefix(f?.data || ''),
        mimeType: String(f?.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase(),
        timestamp: Number(f?.timestamp ?? 0)
      }))
      .filter((f) => f.data.length > 0);

    if (frames.length === 0) {
      return Response.json({ error: 'No valid image frame data provided.' }, { status: 400, headers: CORS_HEADERS });
    }

    const { model, boxes } = await runGeminiDetection(apiKey, mediaType, frames);

    return Response.json(
      {
        ok: true,
        aiAvailable: true,
        model,
        boxes,
        elapsedMs: Date.now() - startMs
      },
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (err) {
    console.error('[/api/detect-watermark] Error:', err);
    return Response.json(
      {
        ok: false,
        aiAvailable: Boolean(getGeminiApiKey()),
        error: err.message || 'AI watermark detection failed.',
        boxes: []
      },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
