FROM node:22-slim

WORKDIR /app

# Copy package files first (layer caching)
COPY api-worker/package.json api-worker/package-lock.json* ./api-worker/

# Install production deps for the API worker
WORKDIR /app/api-worker
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev

# Copy the shared JS cleaners (zero-DOM binary parsers)
WORKDIR /app
COPY js/cleaners/ ./js/cleaners/

# Copy the API worker source
COPY api-worker/ ./api-worker/

WORKDIR /app/api-worker

# Default env
ENV PORT=4100
ENV MAX_FILE_MB=500

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://localhost:4100/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
