# GhostMeta API Worker

Headless scrubbing microservice for **GhostMeta AI** — strips C2PA, SynthID, EXIF, XMP, IPTC, and AI provenance metadata from images and videos via a single HTTP endpoint.

Designed to run alongside self-hosted **n8n** (or any automation platform) with no browser required and no Vercel body-size / timeout limits.

## Quick Start

```bash
cd api-worker
npm install
npm start          # → http://localhost:4100
```

## API

### `GET /health`
Returns `{ "status": "ok", "service": "ghostmeta-api-worker" }`.

### `POST /api/scrub`
Scrubs a single file and returns the cleaned binary.

| Parameter | Location | Required | Description |
|-----------|----------|----------|-------------|
| `file` | `multipart/form-data` body field | ✅ | The image or video to clean |
| `mode` | query string or body | ❌ | `lossless` (default) or `deep` |
| `x-api-key` | header | ❌* | Required if `GHOSTMETA_API_KEY` env var is set |

**Supported types:** PNG, JPEG, WebP, MP4, MOV, WebM

**Example (curl):**
```bash
curl -X POST http://localhost:4100/api/scrub \
  -F "file=@my-image.png" \
  -o cleaned.png
```

**Deep scrub mode (anti-SynthID jitter):**
```bash
curl -X POST "http://localhost:4100/api/scrub?mode=deep" \
  -F "file=@ai-generated.jpg" \
  -o cleaned.jpg
```

**With API key:**
```bash
curl -X POST http://localhost:4100/api/scrub \
  -H "x-api-key: YOUR_SECRET_KEY" \
  -F "file=@photo.png" \
  -o cleaned.png
```

## Docker

```bash
# Build from repo root
docker build -f api-worker/Dockerfile -t ghostmeta-api .

# Run
docker run -d -p 4100:4100 \
  -e GHOSTMETA_API_KEY=your-secret \
  -e MAX_FILE_MB=500 \
  --name ghostmeta-api \
  ghostmeta-api
```

## n8n Integration

In your n8n workflow, use an **HTTP Request** node:
- **Method:** POST
- **URL:** `http://ghostmeta-api:4100/api/scrub`
- **Body Content Type:** Multipart Form Data
- **Body Parameters:** `file` → Binary Data (from previous node)
- **Headers:** `x-api-key: YOUR_SECRET_KEY`
- **Response Format:** File

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `4100` | Listen port |
| `GHOSTMETA_API_KEY` | _(empty)_ | If set, all requests require `x-api-key` header |
| `MAX_FILE_MB` | `500` | Maximum upload size in MiB |

## Tests

```bash
cd api-worker
npm test     # runs test-scrub.mjs (39 automated checks)
```
