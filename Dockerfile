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

# Nixpacks (builds sin Dockerfile, como Railway). Best-effort: si falla,
# Skyway sigue funcionando y lo indica en Ajustes → Sistema. Se descarga el
# binario musl directamente de las releases: el install.sh oficial invoca
# `tar "" -xzf` (argumento vacío) y el tar de busybox lo rechaza, así que en
# Alpine ese script no funciona nunca. La versión sale del Cargo.toml del
# repo (mismo mecanismo que usa el instalador oficial), salvo que se fije con
# `--build-arg NIXPACKS_VERSION=1.x.y` para builds reproducibles. Si falla,
# `skyway update` lo avisa al terminar.
ARG NIXPACKS_VERSION=
RUN set -x; \
    case "$(uname -m)" in x86_64) t=x86_64-unknown-linux-musl ;; aarch64) t=aarch64-unknown-linux-musl ;; *) t= ;; esac; \
    ver="${NIXPACKS_VERSION:-$(curl -fsSL --retry 3 https://raw.githubusercontent.com/railwayapp/nixpacks/master/Cargo.toml | sed -n 's/^version = "\(.*\)"/\1/p' | head -1)}"; \
    if [ -n "$t" ] && [ -n "$ver" ]; then \
      for i in 1 2 3; do \
        curl -fL --retry 3 --retry-delay 2 -o /tmp/nixpacks.tgz "https://github.com/railwayapp/nixpacks/releases/download/v${ver}/nixpacks-v${ver}-${t}.tar.gz" \
        && tar -xzf /tmp/nixpacks.tgz -C /usr/local/bin && break; \
        echo "intento $i de instalar nixpacks falló"; sleep 2; \
      done; \
      rm -f /tmp/nixpacks.tgz; \
    fi; \
    nixpacks --version \
    || echo "AVISO: nixpacks no instalado: los repos sin Dockerfile no se podrán construir (se ve en Ajustes → Sistema)"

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

VOLUME /data
EXPOSE 4000
CMD ["node", "server/dist/index.js"]
