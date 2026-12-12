# Image for Render (or any Docker host). Edited for Render in December 2026.
# NOT BUILT HERE: Docker could not run where this was edited, so the first Render build is the first real test.
# Check /healthz after the first deploy. See docs/DEPLOY-RENDER.md.
FROM node:22-bookworm-slim

# poppler (PDF text and page images) and tesseract (OCR) are required. ImageMagick is what v0.6.0 uses to turn,
# straighten and clean phone photos before OCR; without it PDFs still work but photos are read as they come.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng imagemagick \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# The app runs as this user (uid 10001). /data is where documents and users live: mount a persistent disk there.
# There is deliberately no "USER app" line: the entry point starts as root only to hand /data to this user
# (a fresh Render disk is owned by root), and then drops to it before the app starts.
RUN useradd --create-home --uid 10001 app && mkdir -p /data && chown app:app /data

ENV NODE_ENV=production DATA_DIR=/data HOST=0.0.0.0 PORT=8080 TRUST_PROXY=1
EXPOSE 8080
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# With HOST=0.0.0.0 the server refuses to start until at least one user exists. The entry point creates the first
# admin from ADMIN_EMAIL and ADMIN_PASSWORD when there are no users. Or create one by hand:
#   docker run --rm -it -v logistics-data:/data <image> node scripts/users.js add you@example.com admin
ENTRYPOINT ["sh", "/app/scripts/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
