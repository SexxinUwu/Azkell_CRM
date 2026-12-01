# AZKELL FLEET — imagen de producción (Coolify: Build Pack "Dockerfile", puerto 3000)
# Un solo contenedor: server.js entrega la versión actual en / y la app nueva compilada en /app.
#
# Se usa la imagen oficial de Node (Debian, glibc) y no Nixpacks: con Nixpacks, npm no instala
# los binarios nativos de Linux que necesita Vite 8 (rolldown) y además trae Node 22.11 (< 22.12).

FROM node:22-bookworm-slim AS base
WORKDIR /app

# ─── 1. Compilar la app nueva ────────────────────────────────
FROM base AS build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build:app
# Sitios públicos: azkell.com (cartera) y fleet.azkell.com (producto). Salen en dist/sitios.
RUN npm run build:sitios
# Pantalla de TV (/tv). Sale en dist/tv-app.
RUN npm run build:tv

# ─── 2. Imagen final ─────────────────────────────────────────
FROM base AS run
ENV NODE_ENV=production
# Chromium del sistema para el PDF de la OT (puppeteer-core no descarga navegador)
ENV CHROME_PATH=/usr/bin/chromium
# curl: para el healthcheck de Coolify
# LibreOffice (solo los módulos que hacen falta): conversiones de Herramientas PDF (Word, PowerPoint y Excel ↔ PDF).
# Las fuentes Carlito y Caladea reemplazan a Calibri y Cambria con las mismas medidas, para que el PDF salga igual que el documento.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates chromium fonts-liberation \
    libreoffice-writer libreoffice-calc libreoffice-impress libreoffice-draw fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea \
  && rm -rf /var/lib/apt/lists/*
# Voz natural del asistente: Piper (síntesis local, gratis) con la voz es_MX-claude (alta calidad). Ver services/voz_piper.js.
# Si faltara, el asistente usa la voz del navegador.
RUN mkdir -p /opt/piper/voces \
  && curl -fsSL https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz | tar -xz -C /opt \
  && curl -fsSL -o /opt/piper/voces/es_MX-claude-high.onnx https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_MX/claude/high/es_MX-claude-high.onnx \
  && curl -fsSL -o /opt/piper/voces/es_MX-claude-high.onnx.json https://huggingface.co/rhasspy/piper-voices/resolve/main/es/es_MX/claude/high/es_MX-claude-high.onnx.json
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev
COPY . .
COPY --from=build /app/dist ./dist

EXPOSE 3000
HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=4 \
  CMD curl -fsS http://localhost:${PORT:-3000}/api/ping || exit 1

CMD ["npm", "start"]
