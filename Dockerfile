# NOT YET BUILT OR RUN: written from the Debian package names and Node's documentation, but Docker was not
# available where this code was developed. Build it once and check /healthz before relying on it.
FROM node:22-bookworm-slim

# poppler (PDF text and page images) and tesseract (OCR) are the only system tools the app needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# Run as a normal user. /data is where documents and users live: mount a persistent volume there.
RUN useradd --create-home --uid 10001 app && mkdir -p /data && chown app:app /data
USER app

ENV NODE_ENV=production DATA_DIR=/data HOST=0.0.0.0 PORT=8080 TRUST_PROXY=1
EXPOSE 8080
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# With HOST=0.0.0.0 the server refuses to start until at least one user exists. Create one first:
#   docker run --rm -it -v logistics-data:/data <image> node scripts/users.js add you@example.com admin
CMD ["node", "src/server.js"]
