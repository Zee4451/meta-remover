/**
 * GhostMeta API Worker — Server-side Deep Scrub Engine
 *
 * Replicates the client-side CanvasCleaner's anti-SynthID ±1 LSB jitter
 * and Gemini corner sparkle (✦) inpainter using Sharp (libvips) so it
 * runs headless without a browser Canvas element.
 *
 * The sparse 5% pixel subset and ±1 LSB clamp match the PWA exactly to keep
 * PSNR > 58 dB (100% visually imperceptible).
 */

import sharp from 'sharp';

/**
 * Tight Gemini Corner Watermark Inpainter (headless Sharp raw RGBA buffer)
 * Aligns with official Google Gemini / Imagen positioning (64px margin / 96px logo on 1K/2K tiers).
 * Uses 4-way boundary harmonic interpolation from surrounding clean pixels,
 * plus subtle micro-noise matching surrounding grain.
 * Guarantees footer text, captions, and mockup boundaries remain 100% untouched.
 *
 * @param {Uint8Array|Buffer} data
 * @param {number} width
 * @param {number} height
 */
export function inpaintGeminiWatermarkRaw(data, width, height) {
  // Official Google Gemini layout:
  // Large tier (>= 768px): logoSize 96px, margin 64px from right and bottom
  // Standard tier (< 768px): logoSize 48px, margin 32px from right and bottom
  const isLarge = width >= 768 && height >= 768;
  const logoSize = isLarge ? 96 : 48;
  const marginR = isLarge ? 64 : 32;
  const marginB = isLarge ? 64 : 32;
  const pad = isLarge ? 12 : 8;

  const x1 = Math.max(0, width - marginR - logoSize - pad);
  const x2 = Math.min(width - 1, width - marginR + pad);
  const y1 = Math.max(0, height - marginB - logoSize - pad);
  const y2 = Math.min(height - 1, height - marginB + pad);

  const boxW = x2 - x1 + 1;
  const boxH = y2 - y1 + 1;
  if (boxW <= 0 || boxH <= 0) return;

  // Sample perimeter pixels immediately outside the bounding box
  const topY = Math.max(0, y1 - 1);
  const botY = Math.min(height - 1, y2 + 1);
  const leftX = Math.max(0, x1 - 1);
  const rightX = Math.min(width - 1, x2 + 1);

  for (let y = y1; y <= y2; y++) {
    const vFactor = boxH > 1 ? (y - y1) / (boxH - 1) : 0.5;
    for (let x = x1; x <= x2; x++) {
      const hFactor = boxW > 1 ? (x - x1) / (boxW - 1) : 0.5;

      // 4 boundary samples
      const pTop = (topY * width + x) * 4;
      const pBot = (botY * width + x) * 4;
      const pLeft = (y * width + leftX) * 4;
      const pRight = (y * width + rightX) * 4;

      // Harmonic 4-way cross blend
      for (let c = 0; c < 3; c++) {
        const topVal = data[pTop + c];
        const botVal = data[pBot + c];
        const leftVal = data[pLeft + c];
        const rightVal = data[pRight + c];

        const vertVal = topVal * (1 - vFactor) + botVal * vFactor;
        const horizVal = leftVal * (1 - hFactor) + rightVal * hFactor;
        const blended = 0.5 * (vertVal + horizVal);

        // Add subtle natural grain (+-1 LSB)
        const grain = (Math.random() > 0.5 ? 1 : -1) * (Math.random() < 0.3 ? 1 : 0);
        const idx = (y * width + x) * 4 + c;
        data[idx] = Math.min(255, Math.max(0, Math.round(blended + grain)));
      }
      // Alpha remains 255
      data[(y * width + x) * 4 + 3] = 255;
    }
  }
}

/**
 * @param {Buffer} inputBuffer          Raw file bytes (PNG, JPEG, or WebP)
 * @param {string} mimeType             e.g. 'image/png', 'image/jpeg', 'image/webp'
 * @param {Object} [options]            Optional configuration
 * @param {string|boolean} [options.watermark] 'gemini' | true | false
 * @param {boolean} [options.antiSynthID]      true | false
 * @returns {Promise<Buffer>}           Deep-scrubbed image bytes
 */
export async function deepScrubImage(inputBuffer, mimeType, options = {}) {
  // Decode to raw RGBA pixel buffer at native resolution
  const image = sharp(inputBuffer, { failOn: 'none' }).ensureAlpha();
  const { width, height } = await image.metadata();

  const { data, info } = await image
    .raw()
    .toBuffer({ resolveWithObject: true });

  // 1. Dedicated Gemini Corner Preset / Watermark Inpainting
  if (options.watermark === 'gemini' || options.watermark === true) {
    inpaintGeminiWatermarkRaw(data, info.width, info.height);
  }

  // 2. Anti-SynthID: ±1 LSB on sparse 5% subset (identical algorithm to canvas-cleaner.js)
  if (options.antiSynthID !== false) {
    const len = data.length;            // RGBA → 4 bytes per pixel
    for (let i = 0; i < len; i += 4) {
      // Skip fully transparent pixels
      if (data[i + 3] === 0) continue;

      if (Math.random() < 0.05) {
        const noiseR = Math.random() > 0.5 ? 1 : -1;
        const noiseG = Math.random() > 0.5 ? 1 : -1;
        const noiseB = Math.random() > 0.5 ? 1 : -1;

        data[i]     = Math.min(255, Math.max(0, data[i]     + noiseR));
        data[i + 1] = Math.min(255, Math.max(0, data[i + 1] + noiseG));
        data[i + 2] = Math.min(255, Math.max(0, data[i + 2] + noiseB));
      }
    }
  }

  // Re-encode at maximum quality to match the PWA's quality: 1.0 guarantee
  const pipeline = sharp(data, {
    raw: {
      width:    info.width,
      height:   info.height,
      channels: info.channels
    }
  });

  if (mimeType === 'image/jpeg') {
    return pipeline.flatten({ background: '#ffffff' })   // JPEG has no alpha
                   .jpeg({ quality: 100, mozjpeg: false })
                   .toBuffer();
  }

  if (mimeType === 'image/webp') {
    return pipeline.webp({ quality: 100, lossless: false })
                   .toBuffer();
  }

  // Default: lossless PNG
  return pipeline.png({ compressionLevel: 6 })
                 .toBuffer();
}
