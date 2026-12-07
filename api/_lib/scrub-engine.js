/**
 * GhostMeta AI — Vercel Serverless Scrubbing Engine
 *
 * Pure Node.js serverless pipeline (zero DOM / Canvas / Docker dependencies):
 *  1. Lossless binary ArrayBuffer scrubbing (C2PA, EXIF, XMP, IPTC, AI prompts, MP4 uuid/udta/meta)
 *  2. MP4 header duration patching (mvhd, tkhd, mdhd) to fix 00:00:00 duration bugs
 *  3. Sharp image deep scrub (anti-SynthID micro-noise + sharpen + <4 MB bounding)
 *  4. Sharp Gemini corner watermark (✦) detection & harmonic boundary inpainting
 */

import sharp from 'sharp';
import { JPEGCleaner } from '../../js/cleaners/jpeg-cleaner.js';
import { PNGCleaner } from '../../js/cleaners/png-cleaner.js';
import { WebPCleaner } from '../../js/cleaners/webp-cleaner.js';
import { MP4Cleaner } from '../../js/cleaners/mp4-cleaner.js';
import { WebMCleaner } from '../../js/cleaners/webm-cleaner.js';
import { detectWatermarksFromFrames } from '../detect-watermark.js';

export const MAX_VERCEL_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB target (under Vercel 4.5 MB limit)
export const MAX_REMOTE_FETCH_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap for remote URL fetches

export const MIME_MAP = {
  'image/jpeg':      { ext: 'jpg',  cleaner: JPEGCleaner, isImage: true,  isVideo: false },
  'image/png':       { ext: 'png',  cleaner: PNGCleaner,  isImage: true,  isVideo: false },
  'image/webp':      { ext: 'webp', cleaner: WebPCleaner, isImage: true,  isVideo: false },
  'video/mp4':       { ext: 'mp4',  cleaner: MP4Cleaner,  isImage: false, isVideo: true  },
  'video/quicktime': { ext: 'mov',  cleaner: MP4Cleaner,  isImage: false, isVideo: true  },
  'video/webm':      { ext: 'webm', cleaner: WebMCleaner, isImage: false, isVideo: true  }
};

const EXT_TO_MIME = {
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.webp': 'image/webp',
  '.mp4':  'video/mp4',
  '.m4v':  'video/mp4',
  '.mov':  'video/quicktime',
  '.webm': 'video/webm'
};

/**
 * Detect media MIME type from binary magic bytes, falling back to declared MIME or filename extension.
 * Essential when automation tools or Google Drive return "application/octet-stream".
 * @param {Uint8Array|Buffer} bytes
 * @param {string} [declaredMime]
 * @param {string} [filename]
 * @returns {string|null}
 */
export function detectMediaMime(bytes, declaredMime = '', filename = '') {
  if (bytes && bytes.length >= 12) {
    // JPEG: FF D8 FF
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      return 'image/jpeg';
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
      bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
    ) {
      return 'image/png';
    }
    // WebP: RIFF....WEBP
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    // MP4 / MOV: ....ftyp
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'qt  ') return 'video/quicktime';
      return 'video/mp4';
    }
    // WebM / Matroska: 1A 45 DF A3
    if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
      return 'video/webm';
    }
  }

  const normalizedMime = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (normalizedMime === 'image/jpg') return 'image/jpeg';
  if (MIME_MAP[normalizedMime]) return normalizedMime;

  const cleanName = String(filename || '').split('?')[0].toLowerCase();
  const dotIdx = cleanName.lastIndexOf('.');
  if (dotIdx !== -1) {
    const ext = cleanName.slice(dotIdx);
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }

  return null;
}

/**
 * Inspect MP4/MOV container boxes (mvhd, tkhd, mdhd, stts) to detect 00:00:00 duration bugs
 * and compute the true duration in seconds when any header box has duration === 0.
 *
 * @param {Uint8Array} bytes
 * @returns {{ needsPatch: boolean, durationSeconds: number }}
 */
export function inspectMp4Duration(bytes) {
  const len = bytes.length;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let mvhdZero = false;
  let tkhdZero = false;
  let mdhdZero = false;
  let mvhdSeconds = 0;
  let maxMdhdSeconds = 0;
  let maxSttsSeconds = 0;

  let currentMediaTimescale = 0;

  function readBoxSize(pos, limit) {
    if (pos + 8 > limit) return null;
    let boxSize = view.getUint32(pos, false);
    let headerSize = 8;
    if (boxSize === 0) {
      boxSize = limit - pos;
    } else if (boxSize === 1) {
      if (pos + 16 > limit) return null;
      const high = view.getUint32(pos + 8, false);
      const low = view.getUint32(pos + 12, false);
      boxSize = high * 4294967296 + low;
      headerSize = 16;
    }
    if (boxSize < headerSize || pos + boxSize > limit || Number.isNaN(boxSize)) return null;
    return { boxSize, headerSize };
  }

  function walk(start, end) {
    let cur = start;
    while (cur + 8 <= end) {
      const dims = readBoxSize(cur, end);
      if (!dims) break;
      const { boxSize, headerSize } = dims;
      const boxType = String.fromCharCode(
        bytes[cur + 4], bytes[cur + 5], bytes[cur + 6], bytes[cur + 7]
      );

      if (boxType === 'mvhd' && cur + 28 <= cur + boxSize) {
        const v = bytes[cur + 8];
        if (v === 0 && cur + 28 <= cur + boxSize) {
          const ts = view.getUint32(cur + 20, false);
          const dur = view.getUint32(cur + 24, false);
          if (dur === 0) mvhdZero = true;
          else if (ts > 0) mvhdSeconds = dur / ts;
        } else if (v === 1 && cur + 40 <= cur + boxSize) {
          const ts = view.getUint32(cur + 28, false);
          const dur = view.getUint32(cur + 32, false) * 4294967296 + view.getUint32(cur + 36, false);
          if (dur === 0) mvhdZero = true;
          else if (ts > 0) mvhdSeconds = dur / ts;
        }
      } else if (boxType === 'tkhd' && cur + 32 <= cur + boxSize) {
        const v = bytes[cur + 8];
        if (v === 0 && cur + 32 <= cur + boxSize) {
          const dur = view.getUint32(cur + 28, false);
          if (dur === 0) tkhdZero = true;
        } else if (v === 1 && cur + 40 <= cur + boxSize) {
          const dur = view.getUint32(cur + 32, false) * 4294967296 + view.getUint32(cur + 36, false);
          if (dur === 0) tkhdZero = true;
        }
      } else if (boxType === 'mdhd' && cur + 28 <= cur + boxSize) {
        const v = bytes[cur + 8];
        if (v === 0 && cur + 28 <= cur + boxSize) {
          const ts = view.getUint32(cur + 20, false);
          const dur = view.getUint32(cur + 24, false);
          if (ts > 0) currentMediaTimescale = ts;
          if (dur === 0) mdhdZero = true;
          else if (ts > 0) maxMdhdSeconds = Math.max(maxMdhdSeconds, dur / ts);
        } else if (v === 1 && cur + 40 <= cur + boxSize) {
          const ts = view.getUint32(cur + 28, false);
          const dur = view.getUint32(cur + 32, false) * 4294967296 + view.getUint32(cur + 36, false);
          if (ts > 0) currentMediaTimescale = ts;
          if (dur === 0) mdhdZero = true;
          else if (ts > 0) maxMdhdSeconds = Math.max(maxMdhdSeconds, dur / ts);
        }
      } else if (boxType === 'stts' && cur + 16 <= cur + boxSize && currentMediaTimescale > 0) {
        const entryCount = view.getUint32(cur + 12, false);
        let totalTicks = 0;
        for (let i = 0; i < entryCount; i++) {
          const entryPos = cur + 16 + i * 8;
          if (entryPos + 8 > cur + boxSize) break;
          const sampleCount = view.getUint32(entryPos, false);
          const sampleDelta = view.getUint32(entryPos + 4, false);
          totalTicks += sampleCount * sampleDelta;
        }
        if (totalTicks > 0) {
          maxSttsSeconds = Math.max(maxSttsSeconds, totalTicks / currentMediaTimescale);
        }
      }

      if (boxType === 'trak') {
        currentMediaTimescale = 0;
      }

      if (boxType === 'moov' || boxType === 'trak' || boxType === 'mdia' || boxType === 'minf' || boxType === 'stbl') {
        walk(cur + headerSize, cur + boxSize);
      }

      cur += boxSize;
    }
  }

  walk(0, len);

  const needsPatch = mvhdZero || tkhdZero || mdhdZero;
  const durationSeconds = mvhdSeconds || maxMdhdSeconds || maxSttsSeconds || 0;
  return { needsPatch, durationSeconds };
}

/**
 * Harmonic boundary inpainting for a rectangular box [x1..x2, y1..y2] in a raw RGBA buffer.
 * Uses only clean perimeter pixels that actually lie outside the box so edge-flush corners
 * never sample inside the watermark region.
 *
 * @param {Uint8Array|Buffer} data
 * @param {number} width
 * @param {number} height
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 */
function harmonicInpaintBox(data, width, height, x1, y1, x2, y2) {
  const bx1 = Math.max(0, Math.min(width - 1, Math.round(x1)));
  const by1 = Math.max(0, Math.min(height - 1, Math.round(y1)));
  const bx2 = Math.max(0, Math.min(width - 1, Math.round(x2)));
  const by2 = Math.max(0, Math.min(height - 1, Math.round(y2)));
  if (bx2 < bx1 || by2 < by1) return;

  const hasTop = by1 > 0;
  const hasBot = by2 < height - 1;
  const hasLeft = bx1 > 0;
  const hasRight = bx2 < width - 1;

  if (!hasTop && !hasBot && !hasLeft && !hasRight) return;

  const topY = by1 - 1;
  const botY = by2 + 1;
  const leftX = bx1 - 1;
  const rightX = bx2 + 1;

  for (let y = by1; y <= by2; y++) {
    const dTop = y - topY;
    const dBot = botY - y;
    for (let x = bx1; x <= bx2; x++) {
      const dLeft = x - leftX;
      const dRight = rightX - x;

      const samples = [];
      if (hasTop) samples.push({ idx: (topY * width + x) * 4, w: 1 / Math.max(1, dTop) });
      if (hasBot) samples.push({ idx: (botY * width + x) * 4, w: 1 / Math.max(1, dBot) });
      if (hasLeft) samples.push({ idx: (y * width + leftX) * 4, w: 1 / Math.max(1, dLeft) });
      if (hasRight) samples.push({ idx: (y * width + rightX) * 4, w: 1 / Math.max(1, dRight) });

      let wSum = 0;
      for (let s = 0; s < samples.length; s++) wSum += samples[s].w;

      const outIdx = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        for (let s = 0; s < samples.length; s++) {
          acc += data[samples[s].idx + c] * samples[s].w;
        }
        const blended = acc / wSum;
        const grain = (Math.random() > 0.5 ? 1 : -1) * (Math.random() < 0.35 ? 1 : 0);
        data[outIdx + c] = Math.min(255, Math.max(0, Math.round(blended + grain)));
      }
      data[outIdx + 3] = 255;
    }
  }
}

/**
 * Detect whether a Gemini 4-point sparkle (✦) exists in the bottom-right ROI.
 * Returns a tight bounding box around the detected sparkle, or null if not confidently detected.
 *
 * @param {Uint8Array|Buffer} data
 * @param {number} width
 * @param {number} height
 * @returns {{ x1: number, y1: number, x2: number, y2: number } | null}
 */
function detectGeminiSparkleBox(data, width, height) {
  if (width < 96 || height < 96) return null;

  const roiW = Math.min(width, Math.max(72, Math.round(width * 0.2)));
  const roiH = Math.min(height, Math.max(72, Math.round(height * 0.2)));
  const rx = width - roiW;
  const ry = height - roiH;

  const lum = new Float32Array(roiW * roiH);
  const sat = new Float32Array(roiW * roiH);
  for (let j = 0; j < roiH; j++) {
    for (let i = 0; i < roiW; i++) {
      const p = ((ry + j) * width + (rx + i)) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const idx = j * roiW + i;
      lum[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
      sat[idx] = Math.max(r, g, b) - Math.min(r, g, b);
    }
  }

  const candidateRadii = [12, 16, 20, 24, 32, 40, 48].filter(r => r * 2.2 <= Math.min(roiW, roiH));
  let bestScore = 0;
  let bestCenter = null;
  let bestR = 24;

  for (const R of candidateRadii) {
    const outerR = Math.round(R * 1.25);
    const step = R >= 24 ? 3 : 2;
    for (let cy = outerR; cy < roiH - outerR; cy += step) {
      for (let cx = outerR; cx < roiW - outerR; cx += step) {
        const centerSat = sat[cy * roiW + cx];
        if (centerSat > 48) continue;

        let starSum = 0;
        let starCnt = 0;
        let starSatSum = 0;
        let bgSum = 0;
        let bgCnt = 0;

        for (let dy = -outerR; dy <= outerR; dy += 2) {
          for (let dx = -outerR; dx <= outerR; dx += 2) {
            const nx = Math.abs(dx) / R;
            const ny = Math.abs(dy) / R;
            const idx = (cy + dy) * roiW + (cx + dx);
            const astroid = Math.sqrt(nx) + Math.sqrt(ny);

            if (astroid <= 1.0) {
              starSum += lum[idx];
              starSatSum += sat[idx];
              starCnt++;
            } else if (nx * nx + ny * ny <= 1.56) {
              bgSum += lum[idx];
              bgCnt++;
            }
          }
        }

        if (starCnt < 6 || bgCnt < 8) continue;
        const meanStar = starSum / starCnt;
        const meanBg = bgSum / bgCnt;
        const meanSat = starSatSum / starCnt;
        const contrast = Math.abs(meanStar - meanBg);
        const neutralBonus = Math.max(0.2, 1.0 - meanSat / 65);
        const score = contrast * neutralBonus;

        if (contrast >= 12 && meanSat <= 42 && score > bestScore) {
          bestScore = score;
          bestCenter = { x: rx + cx, y: ry + cy };
          bestR = R;
        }
      }
    }
  }

  if (!bestCenter || bestScore < 14) return null;

  // Measure star center vs diagonal background luminance so we expand past all 4 star tips
  const cIdx = (bestCenter.y * width + bestCenter.x) * 4;
  const starLum = 0.299 * data[cIdx] + 0.587 * data[cIdx + 1] + 0.114 * data[cIdx + 2];
  const diagD = Math.min(48, Math.round(bestR * 1.25) + 4);
  let diagSum = 0;
  let diagCnt = 0;
  for (const [ox, oy] of [[-diagD, -diagD], [diagD, -diagD], [-diagD, diagD], [diagD, diagD]]) {
    const px = bestCenter.x + ox;
    const py = bestCenter.y + oy;
    if (px >= 0 && px < width && py >= 0 && py < height) {
      const idx = (py * width + px) * 4;
      diagSum += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      diagCnt++;
    }
  }
  const bgLum = diagCnt > 0 ? diagSum / diagCnt : starLum;
  const midLumThresh = Math.abs(starLum - bgLum) * 0.45;

  const isStarPixel = (px, py) => {
    const idx = (py * width + px) * 4;
    const r = data[idx], g = data[idx + 1], b = data[idx + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const s = Math.max(r, g, b) - Math.min(r, g, b);
    return s <= 48 && Math.abs(l - bgLum) > midLumThresh;
  };

  let pad = Math.round(bestR * 1.25) + 6;
  let x1 = Math.max(0, bestCenter.x - pad);
  let y1 = Math.max(0, bestCenter.y - pad);
  let x2 = Math.min(width - 1, bestCenter.x + pad);
  let y2 = Math.min(height - 1, bestCenter.y + pad);

  const maxBoxSpan = Math.round(Math.min(width, height) * 0.22);
  const expandEdge = (checkLine) => {
    for (let step = 0; step < maxBoxSpan; step++) {
      if (!checkLine()) break;
    }
  };

  expandEdge(() => {
    if (y1 <= 1 || (y2 - y1) >= maxBoxSpan) return false;
    for (let x = x1; x <= x2; x += 2) {
      if (isStarPixel(x, y1 - 1)) { y1 = Math.max(0, y1 - 2); return true; }
    }
    return false;
  });
  expandEdge(() => {
    if (y2 >= height - 2 || (y2 - y1) >= maxBoxSpan) return false;
    for (let x = x1; x <= x2; x += 2) {
      if (isStarPixel(x, y2 + 1)) { y2 = Math.min(height - 1, y2 + 2); return true; }
    }
    return false;
  });
  expandEdge(() => {
    if (x1 <= 1 || (x2 - x1) >= maxBoxSpan) return false;
    for (let y = y1; y <= y2; y += 2) {
      if (isStarPixel(x1 - 1, y)) { x1 = Math.max(0, x1 - 2); return true; }
    }
    return false;
  });
  expandEdge(() => {
    if (x2 >= width - 2 || (x2 - x1) >= maxBoxSpan) return false;
    for (let y = y1; y <= y2; y += 2) {
      if (isStarPixel(x2 + 1, y)) { x2 = Math.min(width - 1, x2 + 2); return true; }
    }
    return false;
  });

  // Extra 4px anti-aliasing halo margin
  return {
    x1: Math.max(0, x1 - 4),
    y1: Math.max(0, y1 - 4),
    x2: Math.min(width - 1, x2 + 4),
    y2: Math.min(height - 1, y2 + 4)
  };
}

/**
 * Cleanly remove the bottom-right Gemini corner watermark (✦).
 * First tries precise astroid detection inside the bottom-right ROI;
 * if not triggered, falls back to the bottom-right ~7% width/height corner region.
 *
 * @param {Uint8Array|Buffer} data
 * @param {number} width
 * @param {number} height
 */
export function inpaintGeminiCorner(data, width, height) {
  if (width < 16 || height < 16) return;

  const detectedBox = detectGeminiSparkleBox(data, width, height);
  if (detectedBox) {
    harmonicInpaintBox(data, width, height, detectedBox.x1, detectedBox.y1, detectedBox.x2, detectedBox.y2);
    return;
  }

  // Fallback: bottom-right ~7% width/height corner region
  const cornerW = Math.max(8, Math.round(width * 0.07));
  const cornerH = Math.max(8, Math.round(height * 0.07));
  harmonicInpaintBox(
    data,
    width,
    height,
    width - cornerW,
    height - cornerH,
    width - 1,
    height - 1
  );
}

/**
 * Apply imperceptible ±1-2 LSB micro-noise on a sparse ~8% pixel subset to disrupt SynthID.
 * @param {Uint8Array|Buffer} data
 */
function applyAntiSynthIdNoise(data) {
  const len = data.length;
  for (let i = 0; i < len; i += 4) {
    if (data[i + 3] === 0) continue;
    if (Math.random() < 0.08) {
      const nR = Math.random() > 0.5 ? 1 : -1;
      const nG = Math.random() > 0.5 ? 1 : -1;
      const nB = Math.random() > 0.5 ? 1 : -1;
      data[i]     = Math.min(255, Math.max(0, data[i] + nR));
      data[i + 1] = Math.min(255, Math.max(0, data[i + 1] + nG));
      data[i + 2] = Math.min(255, Math.max(0, data[i + 2] + nB));
    }
  }
}

/**
 * Encode raw RGBA pixel buffer to target MIME format with zero metadata and < 4 MB output guarantee.
 *
 * @param {Uint8Array|Buffer} rawData
 * @param {number} width
 * @param {number} height
 * @param {string} mimeType
 * @param {boolean} isDeep
 * @returns {Promise<Buffer>}
 */
async function encodeBoundedImage(rawData, width, height, mimeType, isDeep) {
  const encodeOnce = async (srcBuffer, w, h, opts = {}) => {
    let pipe = sharp(srcBuffer, {
      raw: { width: w, height: h, channels: 4 }
    });

    if (isDeep && w >= 8 && h >= 8) {
      pipe = pipe.sharpen({ sigma: 0.45 });
    }

    if (mimeType === 'image/jpeg') {
      return pipe
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: opts.quality ?? 92, mozjpeg: true })
        .toBuffer();
    }

    if (mimeType === 'image/webp') {
      return pipe
        .webp({ quality: opts.quality ?? 92 })
        .toBuffer();
    }

    return pipe
      .png({
        compressionLevel: opts.compressionLevel ?? 9,
        palette: opts.palette ?? false,
        quality: opts.quality ?? 90
      })
      .toBuffer();
  };

  let out = await encodeOnce(rawData, width, height);

  if (out.length <= MAX_VERCEL_OUTPUT_BYTES) {
    return out;
  }

  // Step 1: Compress further while preserving native dimensions
  if (mimeType === 'image/jpeg' || mimeType === 'image/webp') {
    for (const quality of [85, 78, 70, 60]) {
      out = await encodeOnce(rawData, width, height, { quality });
      if (out.length <= MAX_VERCEL_OUTPUT_BYTES) return out;
    }
  } else {
    // PNG palette quantization preserves crispness while slashing size
    for (const quality of [90, 80, 70]) {
      out = await encodeOnce(rawData, width, height, { compressionLevel: 9, palette: true, quality });
      if (out.length <= MAX_VERCEL_OUTPUT_BYTES) return out;
    }
  }

  // Step 2: Proportional downscale fallback for massive images to guarantee < 4 MB
  let scale = Math.sqrt((MAX_VERCEL_OUTPUT_BYTES * 0.85) / out.length);
  for (let attempt = 0; attempt < 3 && out.length > MAX_VERCEL_OUTPUT_BYTES; attempt++) {
    const newW = Math.max(16, Math.round(width * scale));
    const newH = Math.max(16, Math.round(height * scale));
    let resizedPipe = sharp(rawData, {
      raw: { width, height, channels: 4 }
    }).resize(newW, newH, { fit: 'inside' });

    if (isDeep && newW >= 8 && newH >= 8) {
      resizedPipe = resizedPipe.sharpen({ sigma: 0.45 });
    }

    if (mimeType === 'image/jpeg') {
      out = await resizedPipe.flatten({ background: '#ffffff' }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    } else if (mimeType === 'image/webp') {
      out = await resizedPipe.webp({ quality: 82 }).toBuffer();
    } else {
      out = await resizedPipe.png({ compressionLevel: 9, palette: true, quality: 85 }).toBuffer();
    }
    scale *= 0.8;
  }

  return out;
}

/**
 * Full server-side scrub pipeline for images and videos.
 *
 * @param {Buffer|Uint8Array} inputBuffer
 * @param {string} mimeType
 * @param {Object} options
 * @param {'lossless'|'deep'} [options.mode='lossless']
 * @param {'auto'|'gemini'|null} [options.watermark=null]
 * @param {number|null} [options.durationSeconds=null]
 * @returns {Promise<{ buffer: Buffer, ext: string, contentType: string, modeUsed: string, watermarkRemoved: boolean, watermarkMode: string, mp4DurationPatched: boolean }>}
 */
export async function scrubMediaBuffer(inputBuffer, mimeType, options = {}) {
  const entry = MIME_MAP[mimeType];
  if (!entry) {
    throw new Error(`Unsupported media type: ${mimeType}`);
  }

  const isDeep = options.mode === 'deep';
  const removeAutoAI = options.watermark === 'auto';
  const removeGemini = options.watermark === 'gemini';

  // Step 1: Image Sharp path when deep scrub or AI/Gemini watermark removal is requested
  if (entry.isImage && (isDeep || removeAutoAI || removeGemini)) {
    const { data, info } = await sharp(Buffer.from(inputBuffer), { failOn: 'none' })
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let watermarkRemoved = false;
    let watermarkMode = 'none';

    if (removeAutoAI) {
      let aiHandled = false;
      try {
        const previewScale = Math.min(1, 1024 / Math.max(info.width, info.height));
        const pw = Math.max(32, Math.round(info.width * previewScale));
        const ph = Math.max(32, Math.round(info.height * previewScale));
        const previewJpg = await sharp(data, {
          raw: { width: info.width, height: info.height, channels: 4 }
        })
          .resize(pw, ph, { fit: 'inside' })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 86 })
          .toBuffer();

        const aiResult = await detectWatermarksFromFrames('image', [{
          data: previewJpg.toString('base64'),
          mimeType: 'image/jpeg',
          timestamp: 0
        }]);

        if (aiResult.aiAvailable) {
          aiHandled = true;
          const sparkleBox = (aiResult.boxes.length > 0 && (info.width >= 32 && info.height >= 32))
            ? detectGeminiSparkleBox(data, info.width, info.height)
            : null;
          for (const box of aiResult.boxes) {
            let x1 = box.x * info.width;
            let y1 = box.y * info.height;
            let x2 = (box.x + box.w) * info.width;
            let y2 = (box.y + box.h) * info.height;

            // If Gemini returned an oversized corner box around a tiny 4-point star, snap to pixel-tight sparkle bounds
            if (sparkleBox && /gemini|sparkle|star|imagen/i.test(box.label || '')) {
              const cx = (sparkleBox.x1 + sparkleBox.x2) * 0.5;
              const cy = (sparkleBox.y1 + sparkleBox.y2) * 0.5;
              if (cx >= x1 - 12 && cx <= x2 + 12 && cy >= y1 - 12 && cy <= y2 + 12) {
                const sArea = (sparkleBox.x2 - sparkleBox.x1) * (sparkleBox.y2 - sparkleBox.y1);
                const aiArea = (x2 - x1) * (y2 - y1);
                if (sArea > 0 && sArea < aiArea) {
                  x1 = sparkleBox.x1;
                  y1 = sparkleBox.y1;
                  x2 = sparkleBox.x2;
                  y2 = sparkleBox.y2;
                }
              }
            }

            harmonicInpaintBox(data, info.width, info.height, x1, y1, x2, y2);
          }
          if (aiResult.boxes.length > 0) {
            watermarkRemoved = true;
            watermarkMode = `ai-auto(${aiResult.boxes.length})`;
          }
        }
      } catch (err) {
        console.warn('[/api/scrub] AI watermark auto-detection fallback:', err?.message);
      }

      if (!aiHandled) {
        const detectedBox = detectGeminiSparkleBox(data, info.width, info.height);
        if (detectedBox) {
          harmonicInpaintBox(data, info.width, info.height, detectedBox.x1, detectedBox.y1, detectedBox.x2, detectedBox.y2);
          watermarkRemoved = true;
          watermarkMode = 'sparkle-fallback';
        }
      }
    } else if (removeGemini) {
      inpaintGeminiCorner(data, info.width, info.height);
      watermarkRemoved = true;
      watermarkMode = 'gemini-removed';
    }

    if (isDeep) {
      applyAntiSynthIdNoise(data);
    }

    const encoded = await encodeBoundedImage(data, info.width, info.height, mimeType, isDeep);
    // Pass Sharp output through lossless binary stripper to guarantee 0 metadata chunks
    const finalBytes = entry.cleaner.clean(encoded, { keepICC: false });

    return {
      buffer: Buffer.from(finalBytes),
      ext: entry.ext,
      contentType: mimeType,
      modeUsed: isDeep ? 'deep' : 'lossless+watermark',
      watermarkRemoved,
      watermarkMode,
      mp4DurationPatched: false
    };
  }

  // Step 2: Lossless binary container scrub (images in lossless mode, or videos)
  let cleanedBytes;
  let mp4DurationPatched = false;

  if (entry.cleaner === WebMCleaner) {
    cleanedBytes = new Uint8Array(inputBuffer);
    if (options.durationSeconds && options.durationSeconds > 0) {
      cleanedBytes = WebMCleaner.patchDuration(cleanedBytes, options.durationSeconds);
    }
  } else if (entry.cleaner === MP4Cleaner) {
    cleanedBytes = MP4Cleaner.clean(inputBuffer);
    const { needsPatch, durationSeconds } = inspectMp4Duration(cleanedBytes);
    const targetDuration = options.durationSeconds && options.durationSeconds > 0
      ? options.durationSeconds
      : (needsPatch ? durationSeconds : 0);

    if (targetDuration > 0 && (needsPatch || (options.durationSeconds && options.durationSeconds > 0))) {
      cleanedBytes = MP4Cleaner.patchDuration(cleanedBytes, targetDuration);
      mp4DurationPatched = true;
    }
  } else {
    cleanedBytes = entry.cleaner.clean(inputBuffer, { keepICC: false });
  }

  return {
    buffer: Buffer.from(cleanedBytes),
    ext: entry.ext,
    contentType: mimeType,
    modeUsed: isDeep ? 'deep-lossless-fallback' : 'lossless',
    watermarkRemoved: false,
    watermarkMode: 'none',
    mp4DurationPatched
  };
}
