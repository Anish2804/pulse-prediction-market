# syntax=docker/dockerfile:1
# Multi-stage build: one stage compiles everything; `server` and `web` are the runnable targets.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Build-time only: where the browser client connects (public value, not a secret).
ARG VITE_PULSE_SERVER_URL=ws://localhost:8787/ws
ENV VITE_PULSE_SERVER_URL=${VITE_PULSE_SERVER_URL}
RUN npm run build:server && npx vite build --outDir dist-web

# ── API / WebSocket server ────────────────────────────────────────────────────────────────
FROM node:24-slim AS server
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist-server ./dist-server
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist-server/main.js"]

# ── Static web client ─────────────────────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS web
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build /app/dist-web /usr/share/nginx/html
EXPOSE 80
