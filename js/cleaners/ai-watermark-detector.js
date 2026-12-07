/**
 * GhostMeta AI — AI Watermark Auto-Detector (Image & Video)
 *
 * Two-tier detection pipeline:
 *  1. Primary: Gemini Vision API (/api/detect-watermark) when GEMINI_API_KEY is configured on server.
 *     Accurately locates Gemini sparkles, Veo, Sora, Runway, Kling, TikTok, stock & text watermarks
 *     anywhere in images or sampled video keyframes with semantic understanding.
 *  2. Fallback: Upgraded local multi-corner & video temporal-persistence CV detector when offline
 *     or when no server API key is configured (0 network uploads, 100% client-side).
 */

let _capabilityCache = null;

export class AIWatermarkDetector {
  /**
   * Probe GET /api/detect-watermark once per session to check if Gemini Vision is available.
   * Never sends media bytes if aiAvailable is false or endpoint is absent.
   * @returns {Promise<{ aiAvailable: boolean, model: string|null }>}
   */
  static async getCapability() {
    if (_capabilityCache !== null) return _capabilityCache;

    try {
      const res = await fetch('/api/detect-watermark', {
        method: 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) {
        _capabilityCache = { aiAvailable: false, model: null };
        return _capabilityCache;
      }
      const data = await res.json();
      _capabilityCache = {
        aiAvailable: Boolean(data && data.ok && data.aiAvailable),
        model: data?.model || null
      };
      return _capabilityCache;
    } catch {
      _capabilityCache = { aiAvailable: false, model: null };
      return _capabilityCache;
    }
  }

  /** Reset cached capability (useful for tests). */
  static resetCapabilityCache() {
    _capabilityCache = null;
  }

  /**
   * Detect watermarks from a File/Blob (image or video).
   * @param {File|Blob} file
   * @param {Object} [options]
   * @param {boolean} [options.forceLocal=false]
   * @returns {Promise<{ source: 'gemini-ai'|'local-cv'|'none', model?: string|null, boxes: Array<Object> }>}
   */
  static async detectForFile(file, options = {}) {
    if (!file) return { source: 'none', boxes: [] };
    const isVideo = file.type?.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name || '');
    const isImage = file.type?.startsWith('image/') || /\.(jpg|jpeg|png|webp|avif|gif)$/i.test(file.name || '');
    if (!isImage && !isVideo) return { source: 'none', boxes: [] };

    const mediaType = isVideo ? 'video' : 'image';
    const frames = isVideo
      ? await this.extractVideoFramesFromFile(file)
      : await this.extractImageFrameFromFile(file);

    if (!frames || frames.length === 0) {
      return { source: 'none', boxes: [] };
    }

    return this.detectFromFrames(mediaType, frames, options);
  }

  /**
   * Detect watermarks directly from an active DOM <img> or <video> element (e.g. inside ROI modal).
   * @param {HTMLImageElement|HTMLVideoElement} mediaEl
   * @param {Object} [options]
   * @returns {Promise<{ source: 'gemini-ai'|'local-cv'|'none', model?: string|null, boxes: Array<Object> }>}
   */
  static async detectFromMediaElement(mediaEl, options = {}) {
    if (!mediaEl) return { source: 'none', boxes: [] };
    const isVideo = mediaEl.tagName === 'VIDEO';
    const mediaType = isVideo ? 'video' : 'image';

    const frames = isVideo
      ? await this.extractVideoFramesFromElement(mediaEl)
      : this.captureElementFrames(mediaEl, [0]);

    if (!frames || frames.length === 0) {
      return { source: 'none', boxes: [] };
    }

    return this.detectFromFrames(mediaType, frames, options);
  }

  /**
   * Core pipeline given extracted canvas frames.
   * Combines multi-frame Gemini Vision with pixel-level CV & temporal consensus for maximum accuracy.
   */
  static async detectFromFrames(mediaType, frames, options = {}) {
    const localBoxes = this.detectLocalCV(mediaType, frames);

    if (!options.forceLocal) {
      const cap = await this.getCapability();
      if (cap.aiAvailable) {
        try {
          const payload = {
            mediaType,
            frames: frames.slice(0, 12).map((f) => ({
              data: f.base64,
              mimeType: 'image/jpeg',
              timestamp: f.timestamp
            }))
          };
          const res = await fetch('/api/detect-watermark', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(25000)
          });

          if (res.ok) {
            const json = await res.json();
            if (json.ok && json.aiAvailable) {
              const rawBoxes = Array.isArray(json.boxes) ? json.boxes : [];
              const boxes = this.tightenDetectedBoxes(rawBoxes, frames);

              // Consensus fallback: rescue ONLY the single strongest verified star/static video overlay if Vision missed it
              const rescuedLocal = localBoxes.filter((lb) => (lb.confidence || 0) >= 0.74);
              if (boxes.length === 0 && rescuedLocal.length > 0) {
                return {
                  source: 'gemini-ai',
                  model: json.model || cap.model,
                  boxes: rescuedLocal.slice(0, 1)
                };
              }

              return {
                source: 'gemini-ai',
                model: json.model || cap.model,
                boxes
              };
            }
          }
        } catch (err) {
          console.warn('[AIWatermarkDetector] Server AI call failed, using local CV fallback:', err?.message);
        }
      }
    }

    return {
      source: 'local-cv',
      model: null,
      boxes: localBoxes
    };
  }

  static _boxIoU(a, b) {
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
   * Capture scaled JPEG frame from an image File/Blob.
   */
  static extractImageFrameFromFile(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      const timer = setTimeout(() => {
        URL.revokeObjectURL(url);
        resolve([]);
      }, 5000);

      img.onload = () => {
        clearTimeout(timer);
        const frames = (img.naturalWidth >= 48 && img.naturalHeight >= 48)
          ? this.captureElementFrames(img, [0])
          : [];
        URL.revokeObjectURL(url);
        resolve(frames);
      };

      img.onerror = () => {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
        resolve([]);
      };

      img.src = url;
    });
  }

  /**
   * Extract up to 3 representative frames from a video File/Blob without disturbing UI video elements.
   */
  static extractVideoFramesFromFile(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';

      let settled = false;
      const done = (frames) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.pause();
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
        resolve(frames);
      };

      const timer = setTimeout(() => done([]), 6500);

      video.onloadeddata = async () => {
        try {
          const vw = video.videoWidth || 0;
          const vh = video.videoHeight || 0;
          if (vw < 48 || vh < 48) {
            done([]);
            return;
          }
          const frames = await this.extractVideoFramesFromElement(video);
          done(frames);
        } catch {
          done([]);
        }
      };

      video.onerror = () => done([]);
      video.src = url;
    });
  }

  /**
   * Seek and capture dense chronological keyframes across the video (up to 10 frames)
   * so static and moving watermarks are caught reliably across the entire timeline.
   */
  static async extractVideoFramesFromElement(video) {
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw < 48 || vh < 48) return [];

    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const prevTime = video.currentTime || 0;
    const wasPaused = video.paused;
    if (!wasPaused) video.pause();

    let sampleTimes = [0];
    if (dur > 0.4) {
      const count = dur <= 2.0 ? 5 : (dur <= 5.0 ? 7 : (dur <= 12.0 ? 9 : 10));
      const minT = Math.min(0.15, dur * 0.04);
      const maxT = Math.max(minT, dur * 0.95);
      sampleTimes = [];
      for (let i = 0; i < count; i++) {
        const frac = count > 1 ? i / (count - 1) : 0;
        sampleTimes.push(+(minT + (maxT - minT) * frac).toFixed(2));
      }
    }

    const frames = [];
    for (const t of sampleTimes) {
      if (dur > 0.2) {
        await new Promise((res) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(seekTimer);
            video.removeEventListener('seeked', finish);
            res();
          };
          const seekTimer = setTimeout(finish, 1200);
          video.addEventListener('seeked', finish, { once: true });
          try {
            video.currentTime = Math.min(dur - 0.04, Math.max(0, t));
          } catch {
            finish();
          }
        });
      }
      const captured = this.captureElementFrames(video, [t], { maxDim: 768, quality: 0.80 });
      if (captured.length > 0) frames.push(captured[0]);
    }

    // Restore video position
    if (dur > 0.2) {
      try {
        video.currentTime = prevTime;
      } catch { /* ignore */ }
    }

    return frames;
  }

  /**
   * Render an <img> or <video> into a scaled canvas and return base64 JPEG + ImageData.
   */
  static captureElementFrames(mediaEl, timestamps = [0], { maxDim = 1024, quality = 0.86 } = {}) {
    const natW = mediaEl.videoWidth || mediaEl.naturalWidth || 0;
    const natH = mediaEl.videoHeight || mediaEl.naturalHeight || 0;
    if (natW < 32 || natH < 32) return [];

    const scale = Math.min(1, maxDim / Math.max(natW, natH));
    const w = Math.max(32, Math.round(natW * scale));
    const h = Math.max(32, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(mediaEl, 0, 0, w, h);

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.split(',')[1] || '';
    const imageData = ctx.getImageData(0, 0, w, h);

    return [{
      timestamp: timestamps[0] ?? 0,
      width: w,
      height: h,
      base64,
      imageData
    }];
  }

  /**
   * Upgraded local multi-corner + all-frame video consensus detector.
   * For videos, scans ALL sampled frames and selects only spatially consistent watermark(s)
   * across frames so transient scene edges (furniture/phones/lights) are ignored.
   */
  static detectLocalCV(mediaType, frames) {
    if (!frames || frames.length === 0) return [];
    const validFrames = frames.filter(f => f?.imageData && f.imageData.width >= 96 && f.imageData.height >= 96);
    if (validFrames.length === 0) return [];

    // Single image: return only the top-ranked verified corner watermark
    if (mediaType !== 'video' || validFrames.length <= 1) {
      const { data, width, height } = validFrames[0].imageData;
      return this._scanAllCorners(data, width, height).slice(0, 1);
    }

    // Multi-frame video: scan EVERY sampled frame and require cross-frame spatial consensus
    const allHits = [];
    for (let fi = 0; fi < validFrames.length; fi++) {
      const { data, width, height } = validFrames[fi].imageData;
      const cornerBoxes = this._scanAllCorners(data, width, height);
      for (const box of cornerBoxes) {
        allHits.push({ ...box, frameIndex: fi });
      }
    }

    const clusters = [];
    for (const hit of allHits) {
      const cx = hit.x + hit.w * 0.5;
      const cy = hit.y + hit.h * 0.5;
      const match = clusters.find((c) => {
        const mcx = c.x + c.w * 0.5;
        const mcy = c.y + c.h * 0.5;
        return this._boxIoU(c, hit) >= 0.25 || Math.hypot(cx - mcx, cy - mcy) < 0.045;
      });
      if (match) {
        match.frameIndices.add(hit.frameIndex);
        match.members.push(hit);
        match.maxScore = Math.max(match.maxScore, hit.rawScore || 0);
        match.totalScore += (hit.rawScore || 0);
      } else {
        clusters.push({
          ...hit,
          frameIndices: new Set([hit.frameIndex]),
          members: [hit],
          maxScore: hit.rawScore || 0,
          totalScore: hit.rawScore || 0
        });
      }
    }

    const minHits = Math.min(validFrames.length, Math.max(2, Math.ceil(validFrames.length * 0.35)));
    const median = (arr) => {
      const s = [...arr].sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
    };

    const persistentStars = clusters
      .filter((c) => c.frameIndices.size >= minHits)
      .map((c) => {
        const hitRatio = c.frameIndices.size / validFrames.length;
        const isBottomRight = (c.x + c.w * 0.5) >= 0.72 && (c.y + c.h * 0.5) >= 0.72;
        const avgScore = c.totalScore / c.members.length;
        const consensusScore = avgScore * (0.6 + hitRatio * 0.8) * (isBottomRight ? 1.15 : 1.0);
        const mx = +median(c.members.map(m => m.x)).toFixed(4);
        const my = +median(c.members.map(m => m.y)).toFixed(4);
        const mx2 = +median(c.members.map(m => m.x + m.w)).toFixed(4);
        const my2 = +median(c.members.map(m => m.y + m.h)).toFixed(4);
        return {
          x: mx,
          y: my,
          w: +Math.max(0.01, mx2 - mx).toFixed(4),
          h: +Math.max(0.01, my2 - my).toFixed(4),
          label: c.label,
          confidence: +Math.min(0.97, 0.58 + (avgScore / 130) * 0.5 + hitRatio * 0.28).toFixed(2),
          aiDetected: false,
          startTime: 0,
          endTime: Infinity,
          _consensusScore: consensusScore
        };
      })
      .sort((a, b) => b._consensusScore - a._consensusScore);

    if (persistentStars.length > 0) {
      const { _consensusScore, ...winner } = persistentStars[0];
      return [winner];
    }

    // Fallback to temporal static overlay only when no multi-frame corner star matched
    const temporalBoxes = this._detectTemporalVideoWatermarks(validFrames);
    return temporalBoxes.sort((a, b) => (b.confidence || 0) - (a.confidence || 0)).slice(0, 1);
  }

  /**
   * Compare multiple video frames to find static high-edge watermark overlays along outer perimeter bands.
   */
  static _detectTemporalVideoWatermarks(frames) {
    const f0 = frames[0].imageData;
    const w = f0.width;
    const h = f0.height;
    const sameSizeFrames = frames.filter(f => f.imageData && f.imageData.width === w && f.imageData.height === h);
    if (sameSizeFrames.length < 2 || w < 80 || h < 80) return [];

    // Compute global motion to avoid flagging completely frozen/static videos
    let motionSum = 0;
    let motionSamples = 0;
    const d0 = sameSizeFrames[0].imageData.data;
    const dLast = sameSizeFrames[sameSizeFrames.length - 1].imageData.data;
    for (let y = 0; y < h; y += 8) {
      for (let x = 0; x < w; x += 8) {
        const p = (y * w + x) * 4;
        motionSum += Math.abs(d0[p] - dLast[p]) + Math.abs(d0[p + 1] - dLast[p + 1]) + Math.abs(d0[p + 2] - dLast[p + 2]);
        motionSamples += 3;
      }
    }
    const globalMotion = motionSamples > 0 ? motionSum / motionSamples : 0;
    if (globalMotion < 5.5) return []; // Static image/video cannot separate foreground overlay from background

    // Analyze corner regions (top-left, top-right, bottom-left, bottom-right) for temporally static sharp overlays
    const cornerW = Math.round(w * 0.26);
    const cornerH = Math.round(h * 0.20);
    const regions = [
      { name: 'Bottom-Right Video Overlay', rx: w - cornerW, ry: h - cornerH, rw: cornerW, rh: cornerH },
      { name: 'Bottom-Left Video Overlay', rx: 0, ry: h - cornerH, rw: cornerW, rh: cornerH },
      { name: 'Top-Right Video Overlay', rx: w - cornerW, ry: 0, rw: cornerW, rh: cornerH },
      { name: 'Top-Left Video Overlay', rx: 0, ry: 0, rw: cornerW, rh: cornerH }
    ];

    const found = [];
    for (const reg of regions) {
      let minX = reg.rw, minY = reg.rh, maxX = -1, maxY = -1;
      let staticEdgeCount = 0;

      for (let y = 2; y < reg.rh - 2; y += 2) {
        for (let x = 2; x < reg.rw - 2; x += 2) {
          const gx = reg.rx + x;
          const gy = reg.ry + y;
          const p = (gy * w + gx) * 4;

          // Spatial edge in frame 0
          const pRight = (gy * w + (gx + 2)) * 4;
          const pDown = ((gy + 2) * w + gx) * 4;
          const lum = 0.299 * d0[p] + 0.587 * d0[p + 1] + 0.114 * d0[p + 2];
          const lumR = 0.299 * d0[pRight] + 0.587 * d0[pRight + 1] + 0.114 * d0[pRight + 2];
          const lumD = 0.299 * d0[pDown] + 0.587 * d0[pDown + 1] + 0.114 * d0[pDown + 2];
          const edge = Math.abs(lum - lumR) + Math.abs(lum - lumD);
          if (edge < 24) continue;

          // Check temporal persistence across at least 65% of sampled frames (handles brief flashes/compression)
          let staticMatchCount = 0;
          const totalOtherFrames = sameSizeFrames.length - 1;
          for (let f = 1; f < sameSizeFrames.length; f++) {
            const df = sameSizeFrames[f].imageData.data;
            const diff = (
              Math.abs(d0[p] - df[p]) +
              Math.abs(d0[p + 1] - df[p + 1]) +
              Math.abs(d0[p + 2] - df[p + 2])
            ) / 3;
            if (diff < 12) staticMatchCount++;
          }

          if (totalOtherFrames > 0 && (staticMatchCount / totalOtherFrames) >= 0.65) {
            staticEdgeCount++;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (staticEdgeCount >= 14 && maxX > minX && maxY > minY) {
        const pad = 10;
        const bx = Math.max(0, reg.rx + minX - pad) / w;
        const by = Math.max(0, reg.ry + minY - pad) / h;
        const bw = Math.min(1 - bx, (maxX - minX + pad * 2) / w);
        const bh = Math.min(1 - by, (maxY - minY + pad * 2) / h);
        if (bw >= 0.025 && bh >= 0.025 && bw * bh <= 0.16) {
          found.push({
            x: +bx.toFixed(4),
            y: +by.toFixed(4),
            w: +bw.toFixed(4),
            h: +bh.toFixed(4),
            label: reg.name,
            confidence: 0.78,
            aiDetected: false,
            startTime: 0,
            endTime: Infinity
          });
        }
      }
    }

    return found;
  }

  /**
   * Scan all 4 corners for bright OR dark 4-point Gemini/Imagen sparkles using the unified star snap detector.
   */
  static _scanAllCorners(data, width, height) {
    if (width < 96 || height < 96) return [];

    const scanW = Math.max(64, Math.min(width, Math.round(width * 0.24)));
    const scanH = Math.max(64, Math.min(height, Math.round(height * 0.24)));
    const maxCornerRadius = Math.max(16, Math.round(Math.min(width, height) * 0.042));

    const corners = [
      { label: 'Bottom-Right Watermark', sx: width - scanW, sy: height - scanH, bonus: 1.12 },
      { label: 'Bottom-Left Watermark', sx: 0, sy: height - scanH, bonus: 1.0 },
      { label: 'Top-Right Watermark', sx: width - scanW, sy: 0, bonus: 1.0 },
      { label: 'Top-Left Watermark', sx: 0, sy: 0, bonus: 1.0 }
    ];

    const results = [];
    for (const c of corners) {
      const snap = this._snapBoxTo4PointStar(data, width, height, c.sx, c.sy, scanW, scanH, {
        minScore: 18.0,
        minContrast: 7.5,
        minTipContrast: 5.0,
        maxRadius: maxCornerRadius
      });
      if (snap) {
        const weightedScore = snap.score * c.bonus;
        results.push({
          x: +(snap.xPx / width).toFixed(4),
          y: +(snap.yPx / height).toFixed(4),
          w: +(snap.wPx / width).toFixed(4),
          h: +(snap.hPx / height).toFixed(4),
          label: c.label,
          confidence: +Math.min(0.95, 0.58 + weightedScore / 130).toFixed(2),
          rawScore: weightedScore,
          aiDetected: false,
          startTime: 0,
          endTime: Infinity
        });
      }
    }

    return results.sort((a, b) => (b.rawScore || 0) - (a.rawScore || 0));
  }

  /**
   * Refine coarse AI-detected bounding boxes so they tightly hug the actual visible watermark glyph/sparkle
   * across any matching video frames instead of covering empty margins or nearby scene elements.
   */
  static tightenDetectedBoxes(boxes, frames) {
    if (!Array.isArray(boxes) || boxes.length === 0) return [];
    const validFrames = (frames || []).filter(f => f?.imageData && f.imageData.width >= 96 && f.imageData.height >= 96);
    if (validFrames.length === 0) return boxes;

    return boxes.map((box) => {
      const bStart = box.startTime ?? 0;
      const bEnd = box.endTime ?? Infinity;
      const windowFrames = validFrames.filter(f => (f.timestamp ?? 0) >= bStart && (f.timestamp ?? 0) <= bEnd);
      const pool = windowFrames.length > 0 ? windowFrames : validFrames;
      const sampleFrames = pool.length <= 3
        ? pool
        : [pool[0], pool[Math.floor(pool.length / 2)], pool[pool.length - 1]];

      const ref = sampleFrames[0].imageData;
      const rw = Math.round((box.w || 0) * ref.width);
      const rh = Math.round((box.h || 0) * ref.height);
      if (rw < 18 || rh < 18) return box;

      const labelStr = String(box.label || '');
      const isCompact = rw <= ref.width * 0.30 && rh <= ref.height * 0.30;
      const mayBeStar = isCompact || /gemini|sparkle|star|imagen/i.test(labelStr);

      if (mayBeStar) {
        let bestSnap = null;
        let bestImgW = ref.width;
        let bestImgH = ref.height;
        for (const f of sampleFrames) {
          const { data, width, height } = f.imageData;
          const rx = Math.max(0, Math.round((box.x || 0) * width));
          const ry = Math.max(0, Math.round((box.y || 0) * height));
          const cw = Math.min(width - rx, Math.round((box.w || 0) * width));
          const ch = Math.min(height - ry, Math.round((box.h || 0) * height));
          if (cw < 18 || ch < 18) continue;

          const starSnap = this._snapBoxTo4PointStar(data, width, height, rx, ry, cw, ch);
          if (starSnap && (!bestSnap || starSnap.score > bestSnap.score)) {
            const origArea = cw * ch;
            const tightArea = starSnap.wPx * starSnap.hPx;
            if (tightArea > 0 && tightArea < origArea * 0.85) {
              bestSnap = starSnap;
              bestImgW = width;
              bestImgH = height;
            }
          }
        }
        if (bestSnap) {
          return {
            ...box,
            x: +(bestSnap.xPx / bestImgW).toFixed(4),
            y: +(bestSnap.yPx / bestImgH).toFixed(4),
            w: +(bestSnap.wPx / bestImgW).toFixed(4),
            h: +(bestSnap.hPx / bestImgH).toFixed(4)
          };
        }
      }

      // Trim excess blank padding inside oversized non-star boxes using primary matching frame
      const { data, width, height } = ref;
      const rx = Math.max(0, Math.round((box.x || 0) * width));
      const ry = Math.max(0, Math.round((box.y || 0) * height));
      const clampedW = Math.min(width - rx, rw);
      const clampedH = Math.min(height - ry, rh);
      const isOversized = (clampedW * clampedH) / (width * height) > 0.008 || (clampedW > 56 && clampedH > 56);
      if (isOversized && clampedW >= 28 && clampedH >= 28) {
        const trimmed = this._trimQuietMargins(data, width, height, rx, ry, clampedW, clampedH);
        if (trimmed) {
          return {
            ...box,
            x: +(trimmed.xPx / width).toFixed(4),
            y: +(trimmed.yPx / height).toFixed(4),
            w: +(trimmed.wPx / width).toFixed(4),
            h: +(trimmed.hPx / height).toFixed(4)
          };
        }
      }

      return box;
    });
  }

  /**
   * Find a bright or dark 4-point sparkle watermark inside an ROI and measure its tight bounds.
   */
  static _snapBoxTo4PointStar(data, imgW, imgH, rx, ry, rw, rh, opts = {}) {
    const minScoreThreshold = opts.minScore ?? 13.5;
    const minContrast = opts.minContrast ?? 5.5;
    const minTipContrast = opts.minTipContrast ?? 4.2;
    const maxRadiusLimit = opts.maxRadius ?? 44;

    const padSearch = 4;
    const sx = Math.max(0, rx - padSearch);
    const sy = Math.max(0, ry - padSearch);
    const sw = Math.min(imgW - sx, rw + padSearch * 2);
    const sh = Math.min(imgH - sy, rh + padSearch * 2);
    const minSide = Math.min(sw, sh);
    if (minSide < 18) return null;

    const total = sw * sh;
    const lum = new Float32Array(total);
    const sat = new Float32Array(total);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const p = ((sy + y) * imgW + (sx + x)) * 4;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const idx = y * sw + x;
        lum[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
        sat[idx] = Math.max(r, g, b) - Math.min(r, g, b);
      }
    }

    const minR = Math.max(5, Math.round(minSide * 0.09));
    const maxR = Math.min(maxRadiusLimit, Math.round(minSide * 0.45));
    const testRadii = [];
    for (let r = minR; r <= maxR; r += (r < 16 ? 2 : 4)) testRadii.push(r);
    if (testRadii.length === 0) return null;

    let bestScore = 0;
    let best = null;

    for (const R of testRadii) {
      const outerR = Math.round(R * 1.4);
      const margin = outerR + 1;
      if (sw <= margin * 2 || sh <= margin * 2) continue;

      for (let y = margin; y < sh - margin; y += 2) {
        for (let x = margin; x < sw - margin; x += 2) {
          if (sat[y * sw + x] > 55) continue;

          let inSum = 0, inCnt = 0, outSum = 0, outCnt = 0;
          const step = R <= 12 ? 1 : 2;
          for (let dy = -outerR; dy <= outerR; dy += step) {
            for (let dx = -outerR; dx <= outerR; dx += step) {
              const nx = Math.abs(dx) / R;
              const ny = Math.abs(dy) / R;
              const norm = Math.sqrt(nx) + Math.sqrt(ny);
              const idx = (y + dy) * sw + (x + dx);
              if (norm <= 1.0) {
                inSum += lum[idx];
                inCnt++;
              } else if (nx * nx + ny * ny <= 1.55) {
                outSum += lum[idx];
                outCnt++;
              }
            }
          }
          if (inCnt < 4 || outCnt < 6) continue;

          const contrast = (inSum / inCnt) - (outSum / outCnt);
          const absContrast = Math.abs(contrast);
          if (absContrast < minContrast) continue;

          const sign = contrast >= 0 ? 1 : -1;
          const tipY1 = lum[(y - R) * sw + x];
          const tipY2 = lum[(y + R) * sw + x];
          const tipX1 = lum[y * sw + (x - R)];
          const tipX2 = lum[y * sw + (x + R)];
          const avgTips = (tipY1 + tipY2 + tipX1 + tipX2) * 0.25;

          const diagD = Math.max(2, Math.round(R * 0.65));
          const avgDiag = (
            lum[(y - diagD) * sw + (x - diagD)] +
            lum[(y - diagD) * sw + (x + diagD)] +
            lum[(y + diagD) * sw + (x - diagD)] +
            lum[(y + diagD) * sw + (x + diagD)]
          ) * 0.25;

          const signedTipContrast = (avgTips - avgDiag) * sign;
          const tipDiffs = [
            (tipY1 - avgDiag) * sign,
            (tipY2 - avgDiag) * sign,
            (tipX1 - avgDiag) * sign,
            (tipX2 - avgDiag) * sign
          ];
          const strongTips = tipDiffs.filter(d => d > 2.2).length;
          const minTipDiff = Math.min(...tipDiffs);
          const asym = Math.max(Math.abs(tipX1 - tipX2), Math.abs(tipY1 - tipY2));
          if (signedTipContrast > minTipContrast && strongTips >= 3 && minTipDiff > -8.0 && asym < Math.max(22, absContrast * 2.1)) {
            const score = (absContrast * 1.2 + signedTipContrast * 1.7) - asym * 0.55;
            if (score > bestScore && score > minScoreThreshold) {
              bestScore = score;
              best = { lx: x, ly: y, r: R, sign, outBg: outSum / outCnt };
            }
          }
        }
      }
    }

    if (!best) return null;

    // Measure exact outer tip extent so box hugs ONLY the star tips (+ ~20% anti-alias feather)
    const centerDiff = Math.abs(lum[best.ly * sw + best.lx] - best.outBg);
    const minTipDiff = Math.max(3.5, centerDiff * 0.20);
    const maxProbe = Math.min(Math.round(best.r * 1.35), Math.floor(minSide * 0.48));
    let tipRadius = best.r;
    for (let d = Math.max(4, Math.round(best.r * 0.65)); d <= maxProbe; d++) {
      const dirs = [
        [best.lx + d, best.ly],
        [best.lx - d, best.ly],
        [best.lx, best.ly + d],
        [best.lx, best.ly - d]
      ];
      let hits = 0;
      for (const [px, py] of dirs) {
        if (px >= 0 && px < sw && py >= 0 && py < sh) {
          if ((lum[py * sw + px] - best.outBg) * best.sign >= minTipDiff) hits++;
        }
      }
      if (hits >= 2) tipRadius = d;
    }

    const feather = Math.max(3, Math.round(tipRadius * 0.22));
    const halfSpan = tipRadius + feather;
    const cx = sx + best.lx;
    const cy = sy + best.ly;
    const xPx = Math.max(0, cx - halfSpan);
    const yPx = Math.max(0, cy - halfSpan);
    const wPx = Math.max(14, Math.min(imgW - xPx, halfSpan * 2));
    const hPx = Math.max(14, Math.min(imgH - yPx, halfSpan * 2));
    return { xPx, yPx, wPx, hPx, score: bestScore };
  }

  /**
   * Trim quiet background padding around non-star watermarks using local high-pass activity.
   */
  static _trimQuietMargins(data, imgW, imgH, rx, ry, rw, rh) {
    if (rw < 28 || rh < 28) return null;
    const rowEnergy = new Float32Array(rh);
    const colEnergy = new Float32Array(rw);
    const d = 3;

    const getLum = (gx, gy) => {
      const p = (gy * imgW + gx) * 4;
      return 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    };

    for (let y = d; y < rh - d; y++) {
      for (let x = d; x < rw - d; x++) {
        const gx = rx + x;
        const gy = ry + y;
        const c = getLum(gx, gy);
        const avg = (getLum(gx - d, gy) + getLum(gx + d, gy) + getLum(gx, gy - d) + getLum(gx, gy + d)) * 0.25;
        const hp = Math.abs(c - avg);
        if (hp > 7) {
          rowEnergy[y] += hp;
          colEnergy[x] += hp;
        }
      }
    }

    let maxRow = 0, maxCol = 0;
    for (let y = 0; y < rh; y++) if (rowEnergy[y] > maxRow) maxRow = rowEnergy[y];
    for (let x = 0; x < rw; x++) if (colEnergy[x] > maxCol) maxCol = colEnergy[x];
    if (maxRow < 35 || maxCol < 35) return null;

    const rowThresh = maxRow * 0.16;
    const colThresh = maxCol * 0.16;
    let top = 0, bottom = rh - 1, left = 0, right = rw - 1;
    while (top < bottom && rowEnergy[top] < rowThresh) top++;
    while (bottom > top && rowEnergy[bottom] < rowThresh) bottom--;
    while (left < right && colEnergy[left] < colThresh) left++;
    while (right > left && colEnergy[right] < colThresh) right--;

    const pad = 4;
    top = Math.max(0, top - pad);
    left = Math.max(0, left - pad);
    bottom = Math.min(rh - 1, bottom + pad);
    right = Math.min(rw - 1, right + pad);

    const newW = right - left + 1;
    const newH = bottom - top + 1;
    if (newW < 20 || newH < 20) return null;
    if (newW * newH >= rw * rh * 0.85 || newW < rw * 0.32 || newH < rh * 0.32) return null;

    return { xPx: rx + left, yPx: ry + top, wPx: newW, hPx: newH };
  }
}
