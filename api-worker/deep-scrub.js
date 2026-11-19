/**
 * GhostMeta API Worker — Server-side Deep Scrub Engine
 *
 * Replicates the client-side CanvasCleaner's anti-SynthID ±1 LSB jitter
 * using Sharp (libvips) so it runs headless without a browser Canvas element.
 *
 * The sparse 5% pixel subset and ±1 LSB clamp match the PWA exactly to keep
 * PSNR > 58 dB (100% visually imperceptible).
 */

import sharp from 'sharp';

/**
 * @param {Buffer} inputBuffer   Raw file bytes (PNG, JPEG, or WebP)
 * @param {string} mimeType      e.g. 'image/png', 'image/jpeg', 'image/webp'
 * @returns {Promise<Buffer>}    Deep-scrubbed image bytes
 */
export async function deepScrubImage(inputBuffer, mimeType) {
  // Decode to raw RGBA pixel buffer at native resolution
  const image = sharp(inputBuffer, { failOn: 'none' }).ensureAlpha();
  const { width, height } = await image.metadata();

  const { data, info } = await image
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Anti-SynthID: ±1 LSB on sparse 5% subset (identical algorithm to canvas-cleaner.js)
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
