# Versiones exactas de las imágenes base (como la de Traefik en
# docker-compose.yml): una versión nueva llega como un PR de Dependabot que ha
# pasado la CI, y el servidor la aplica con `skyway update`. Con una etiqueta
# flotante (node:22-alpine) se compilaría con la imagen que hubiera en la caché
# del servidor, sin probar y sin renovarse nunca: `docker compose up --build`
# solo descarga las imágenes que faltan. Las tres etapas, con la misma.

# ---------- build: compila la web y el servidor ----------
FROM node:22.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
# --ignore-scripts: ningún paquete ejecuta código suyo al instalarse, así que uno
# manipulado no puede tocar la imagen en ese momento. No hace falta compilar nada:
# better-sqlite3 trae dentro su binario para Alpine (amd64 y arm64), comprobado por
# package-lock.json, y esbuild (vite) llega como paquete opcional.
# ssh2 (de dockerode) se queda sin su acelerador nativo: aquí Docker va por el socket.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY server server
COPY web web
RUN npm run build

# ---------- prod-deps: solo dependencias de producción del servidor ----------
FROM node:22.24.0-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN npm ci -w server --omit=dev --ignore-scripts --no-audit --no-fund
# Falla aquí, y no al arrancar, si una versión futura vuelve a necesitar compilarse.
RUN node -e "new (require('better-sqlite3'))(':memory:').exec('select 1')"

# ---------- runtime ----------
FROM node:22.24.0-alpine
# docker-cli para builds/pulls contra el socket del host (buildx: el CLI
# moderno construye con BuildKit y sin ese plugin `docker build` falla en
# seco); git para clonar repos.
RUN apk add --no-cache docker-cli docker-cli-buildx git curl bash ca-certificates

# Nixpacks (builds sin Dockerfile, como Railway): acaba en el contenedor que
# controla Docker, así que va con versión fija y con la huella de cada binario.
# Si la huella no coincide, la imagen no se construye. Si no se puede descargar
# (sin red), Skyway sigue funcionando y lo indica en Ajustes → Sistema y al
# terminar `skyway update`. Para subirla: cambia los tres valores a la vez; la
# huella sale en la página de la versión en GitHub (Dependabot no la propone).
# Se descarga el binario musl de las releases: el install.sh oficial invoca
# `tar "" -xzf` y el tar de busybox lo rechaza.
ARG NIXPACKS_VERSION=1.41.0
ARG NIXPACKS_SHA256_AMD64=0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6
ARG NIXPACKS_SHA256_ARM64=912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) t=x86_64-unknown-linux-musl; huella="$NIXPACKS_SHA256_AMD64" ;; \
      aarch64) t=aarch64-unknown-linux-musl; huella="$NIXPACKS_SHA256_ARM64" ;; \
      *) echo "AVISO: no hay nixpacks para $(uname -m)"; exit 0 ;; \
    esac; \
    if curl -fsSL --retry 3 --retry-delay 2 -o /tmp/nixpacks.tgz "https://github.com/railwayapp/nixpacks/releases/download/v${NIXPACKS_VERSION}/nixpacks-v${NIXPACKS_VERSION}-${t}.tar.gz"; then \
      echo "$huella  /tmp/nixpacks.tgz" | sha256sum -c - \
        || { echo "ERROR: la huella de nixpacks ${NIXPACKS_VERSION} no coincide: no se instala" >&2; exit 1; }; \
      tar -xzf /tmp/nixpacks.tgz -C /usr/local/bin nixpacks; \
      nixpacks --version; \
    else \
      echo "AVISO: nixpacks no se ha podido descargar: los repos sin Dockerfile no se podrán construir (se ve en Ajustes → Sistema)"; \
    fi; \
    rm -f /tmp/nixpacks.tgz

WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    WEB_DIST=/app/web/dist \
    PORT=4000

COPY package.json ./
COPY server/package.json server/
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/web/dist web/dist
# Lo que reparte y usa el medidor (docs/ANALITICA.md).
COPY server/medicion server/medicion
COPY server/cookies server/cookies
# Las imágenes inventadas de la prueba de `cambiosweb.ts`.
COPY server/pruebas server/pruebas

# La clave del servidor SFTP (`skyway-sftp` corre sin privilegios): el volumen
# nuevo hereda este propietario.
RUN mkdir -p /claves && chown node:node /claves

VOLUME /data
EXPOSE 4000
CMD ["node", "server/dist/index.js"]
