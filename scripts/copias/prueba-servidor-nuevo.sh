#!/usr/bin/env bash
#
# Restauración completa en un servidor nuevo, con los programas de verdad: el
# panel de Skyway y su Traefik (los de este repositorio), un proyecto con una
# base PostgreSQL y una web que la lee, y, con --mailway, Mailway instalado con
# su instalador y un buzón con un mensaje. Hace una copia en un S3 local, borra
# el servidor entero (contenedores, volúmenes, imágenes, redes, código y
# configuración), corta la restauración en tres momentos, la termina con
# restaurar.sh, la repite desde cero y comprueba la web, la base y el buzón.
# Mide cada tramo.
#
#   sudo bash scripts/copias/prueba-servidor-nuevo.sh [--mailway <carpeta del repositorio de Mailway>]
#
# prueba-real.sh recorre muchos más casos, pero con un panel y un correo
# simulados. Esta comprueba lo que allí se da por supuesto: que Skyway y
# Mailway arrancan de verdad con lo que sale de la copia.
#
# Todo es de prueba y nada sale de la máquina. Usa los nombres y puertos
# reales (skyway, mailway-mail, 80, 443, 25…): no se ejecuta si ya existen
# contenedores con esos nombres que no sean de una prueba anterior.
# COPIAS_PRUEBA_CONSERVAR=1 lo deja todo en marcha al terminar.
set -euo pipefail

[[ "$(id -u)" == 0 ]] || { printf 'Ejecútala como root («sudo bash %s»): las copias lo exigen.\n' "$0" >&2; exit 2; }

# Los instaladores y las copias leen estas variables: con una heredada
# (SKYWAY_URL, SKYWAY_TOKEN…) la prueba hablaría con un servidor de verdad.
while IFS= read -r v; do unset "$v"; done < <(compgen -e | grep -E '^(SKYWAY|MAILWAY|STALWART|CLOUDFLARE|LETSENCRYPT|COMPOSE)_' || true)
export SKYWAY_URL=http://127.0.0.1:4000

RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
REPO_MAILWAY=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mailway) REPO_MAILWAY="$(cd "${2:?Indica la carpeta de Mailway}" && pwd)"; shift;;
    *) printf 'Opción desconocida: %s\n' "$1" >&2; exit 2;;
  esac
  shift
done

IMG_S3='versity/versitygw:v1.8.0'
IMG_AWS="${COPIAS_IMAGEN_AWS:-amazon/aws-cli:2.37.4}"
IMG_PG='postgres:16.10-alpine3.22'
IMG_NODE='node:22.24.0-alpine'
IMG_HTTP='busybox:stable'
PUERTO_S3=7071
PUERTO_GIT=7074
PANEL="$SKYWAY_URL"
DOMINIO=prueba.test
WEB_HOST="web.$DOMINIO"
MAILWAY_HOST="mailway.$DOMINIO"
BUZON="ana.nandu_pruebas@$DOMINIO"
CLAVE_BUZON='clave del buzón: ñ€"1'
IP_ANTES=203.0.113.10
IP_DESPUES=203.0.113.20
# Tablas de la base de prueba: la normal y una con nombre, texto y tamaño extremos.
FILAS=5000
MARCA=/var/tmp/skyway-prueba-servidor-nuevo

TMP="$(mktemp -d "${TMPDIR:-/tmp}/copias-servidor.XXXXXX")"
SRV="$TMP/srv"
export COPIAS_CONFIG_DIR="$TMP/etc" COPIAS_ESTADO_DIR="$TMP/var" COPIAS_SYSTEMD_DIR="$TMP/systemd"
export COPIAS_SIN_SYSTEMD=1 COPIAS_VOLUMEN_CACHE=copias-prueba-cache NO_COLOR=1

FALLOS=0
PASOS=0
bien() { PASOS=$((PASOS + 1)); printf '  ✓ %s\n' "$*"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  ✗ %s\n' "$*" >&2; }
comprobar() { local d="$1"; shift; if "$@" >/dev/null; then bien "$d"; else mal "$d"; fi; }
igual() { if [[ "$2" == "$3" ]]; then bien "$1"; else mal "$1 (esperado: $2; hay: $3)"; fi; }
seccion() { printf '\n== %s ==\n' "$*"; }
abortar() { printf '\n%s\n' "$*" >&2; exit 1; }

# ---------- limpieza ----------

# Borra «el servidor»: todo lo que Skyway y Mailway dejan en Docker. Lo de fuera
# (el S3 y el servidor de repositorios) se queda.
borrar_servidor() {
  local v
  docker ps -aq --filter label=skyway.managed=true | xargs -r docker rm -fv >/dev/null 2>&1 || true
  # Por la etiqueta de Compose: un servicio nuevo de Skyway no hay que añadirlo aquí.
  docker ps -aq --filter label=com.docker.compose.project=skyway | xargs -r docker rm -fv >/dev/null 2>&1 || true
  docker ps -aq --filter name='^/mailway-.*$' | xargs -r docker rm -fv >/dev/null 2>&1 || true
  docker network ls -q --filter name='^(skyway|mailway|deploy)' | xargs -r docker network rm >/dev/null 2>&1 || true
  while IFS= read -r v; do docker volume rm -f "$v" >/dev/null 2>&1 || true; done \
    < <(docker volume ls -q | grep -E '^(skyway[_-]|mailway[_-]|deploy_|copias-prueba-cache$)' || true)
  docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E '^(skyway/|skyway-)' | xargs -r docker image rm -f >/dev/null 2>&1 || true
}

al_salir() {
  local codigo=$?
  if [[ -n "${PID_GIT:-}" ]]; then kill "$PID_GIT" 2>/dev/null || true; fi
  if [[ -n "${COPIAS_PRUEBA_CONSERVAR:-}" ]]; then printf 'Conservado en %s\n' "$TMP"; return "$codigo"; fi
  borrar_servidor
  docker rm -fv copias-prueba-s3 >/dev/null 2>&1 || true
  # El instalador de Mailway deja su orden enlazada a la carpeta de la prueba.
  if [[ "$(readlink /usr/local/bin/mailway 2>/dev/null)" == "$TMP"/* ]]; then rm -f /usr/local/bin/mailway; fi
  rm -rf "$TMP" "$MARCA"
  return "$codigo"
}

if [[ ! -e "$MARCA" ]]; then
  c="$({ docker ps -a --filter label=com.docker.compose.project=skyway --format '{{.Names}}'; docker ps -a --filter name='^/(skyway.*|mailway-.*)$' --format '{{.Names}}'; } | sort -u | paste -sd ' ')"
  if [[ -n "$c" ]]; then abortar "Ya hay contenedores que no son de esta prueba ($c): no se ejecuta aquí."; fi
fi
touch "$MARCA"
borrar_servidor
docker rm -fv copias-prueba-s3 >/dev/null 2>&1 || true
trap al_salir EXIT

# ---------- ayudas ----------

GALLETAS="$TMP/galletas"
# api <método> <ruta> [cuerpo JSON]: el panel de Skyway con la sesión de la administración.
api() {
  local m="$1" r="$2"; shift 2
  curl -sS --noproxy '*' -m 60 -b "$GALLETAS" -c "$GALLETAS" -X "$m" ${1:+-H 'Content-Type: application/json' -d "$1"} "$PANEL/api$r"
}
esperar() {
  local plazo="$1" i; shift
  for ((i = 0; i < plazo; i++)); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 1; done
  return 1
}
panel_en_marcha() { curl -fsS --noproxy '*' -m 3 "$PANEL/api/health"; }
# Todos los servicios del docker-compose.yml, y ninguno con su comprobación en rojo.
skyway_completo() {
  local compose=(docker compose --project-directory "$SRV/Skyway")
  [[ "$("${compose[@]}" config --services | sort)" == "$("${compose[@]}" ps --status running --format '{{.Service}}' | sort)" ]] || return 1
  ! grep -qE 'unhealthy|starting' <<< "$("${compose[@]}" ps --format '{{.Health}}')"
}
# esperar_despliegue <id> <segundos>: si falla, enseña el final de su registro.
esperar_despliegue() {
  local i d
  for ((i = 0; i < $2; i++)); do
    d="$(api GET "/deployments/$1")"
    case "$(jq -r '.deployment.status' <<< "$d")" in
      success) return 0;;
      failed|canceled) break;;
    esac
    sleep 1
  done
  jq -r '.deployment.logs' <<< "$d" | tail -n 15 >&2
  return 1
}
# La web por su dominio, a través de Traefik (sin HTTPS: aquí no hay Let's Encrypt).
web() { curl -sS --noproxy '*' -m 20 --resolve "$WEB_HOST:80:127.0.0.1" "http://$WEB_HOST$1"; }
web_responde() { [[ "$(web /salud)" == ok ]]; }
sql() { docker exec -i "$(docker ps -q --filter "label=skyway.service=$SVC_BASE" | head -n 1)" psql -U skyway -d skyway -tAq -c "$1"; }
huella_base() {
  sql "select md5(string_agg(t::text, '|' order by id)) from clientes t"
  sql "select count(*), md5(string_agg(md5(\"Dato ñ\"), '' order by \"Id\")) from \"Tabla con espacios y ñ\""
}
huella_ficheros() {
  docker run --rm -v "$VOL_WEB:/v:ro" "$IMG_HTTP" sh -c 'cd /v && find . -type f -print0 | sort -z | xargs -0 sha256sum; find . -exec stat -c "%n %a %u:%g %F" {} + | sort' | sha256sum
}

# El buzón, por IMAP con su dirección y su contraseña, como un programa de correo.
imap() { curl -ksS --noproxy '*' -m 60 -u "$BUZON:$CLAVE_BUZON" "$@"; }
huella_buzon() {
  local i
  for i in 1 2 3; do imap "imaps://127.0.0.1/INBOX;MAILINDEX=$i" | sha256sum; done
}
buzon_abre() { imap "imaps://127.0.0.1/INBOX;MAILINDEX=1"; }
# mailway_api <método> <ruta> [cuerpo JSON]: el panel de Mailway por su dominio. La
# cookie se pasa a mano: es solo para HTTPS.
mailway_api() {
  curl -sS --noproxy '*' -m 60 -X "$1" -H "Host: $MAILWAY_HOST" -H "Origin: http://$MAILWAY_HOST" -H "Cookie: ${COOKIE_MAILWAY:-}" \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "${@:4}" "http://127.0.0.1/api$2"
}
mailway_en_marcha() { [[ "$(mailway_api GET /health | jq -r '.ok')" == true ]]; }
entrar_en_mailway() {
  COOKIE_MAILWAY="$(mailway_api POST /auth/login "$(jq -cn --arg c "$CLAVE_MAILWAY" --arg e "admin@$DOMINIO" '{email: $e, password: $c}')" -D - -o /dev/null \
    | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\);.*/\1/p')"
  [[ -n "$COOKIE_MAILWAY" ]]
}

# ---------- lo que está fuera del servidor ----------

seccion "Fuera del servidor: S3 y repositorios"
for i in "$IMG_S3" "$IMG_AWS" "$IMG_PG" "$IMG_NODE" "$IMG_HTTP" restic/restic:0.19.1; do
  docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null
done
mkdir -p "$TMP/s3/datos" "$TMP/s3/versiones" "$TMP/repos" "$SRV"
docker run -d --name copias-prueba-s3 --network host -v "$TMP/s3:/s3" \
  -e ROOT_ACCESS_KEY=clave-prueba -e ROOT_SECRET_KEY=secreto-prueba-123 \
  "$IMG_S3" --port ":$PUERTO_S3" posix --versioning-dir /s3/versiones /s3/datos >/dev/null
esperar 30 curl -sS --noproxy '*' "http://127.0.0.1:$PUERTO_S3" || abortar "El S3 local no arranca."
docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api create-bucket --bucket copias --object-lock-enabled-for-bucket >/dev/null

# Un repositorio con lo que hay en la carpeta de trabajo, también lo que aún no tiene commit.
repo_de_carpeta() {
  local origen="$1" destino="$2" obra="$TMP/obra"
  rm -rf "$obra" && mkdir -p "$obra"
  ( cd "$origen" && git -c safe.directory="$origen" ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do
      if [[ -e "$f" ]]; then printf '%s\0' "$f"; fi; done | tar --null -T - -cf - ) | tar -xf - -C "$obra"
  publicar_repo "$obra" "$destino"
}
publicar_repo() {
  git -C "$1" init -q -b main
  git -C "$1" add -A
  git -C "$1" -c user.email=prueba@prueba.test -c user.name=PRUEBA commit -qm 'PRUEBA'
  git clone -q --bare "$1" "$TMP/repos/$2"
}

# La web de prueba: enseña lo que lee de la base y de su volumen.
mkdir -p "$TMP/web"
cat > "$TMP/web/web.js" <<'JS'
const http = require('node:http');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const sql = 'select count(*) from clientes';
http.createServer((req, res) => {
  if (req.url === '/salud') return res.end('ok');
  execFile('psql', [process.env.DATABASE_URL, '-tAc', sql], (err, salida) => {
    const nota = fs.existsSync('/datos/nota.txt') ? fs.readFileSync('/datos/nota.txt', 'utf8').trim() : 'sin nota';
    res.statusCode = err ? 500 : 200;
    res.end(`PRUEBA clientes=${err ? 'error' : salida.trim()} nota=${nota}`);
  });
}).listen(process.env.PORT || 3000);
JS
cat > "$TMP/web/Dockerfile" <<DOCKERFILE
FROM $IMG_NODE AS node
FROM $IMG_PG
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY web.js /web.js
ENTRYPOINT []
CMD ["node", "/web.js"]
DOCKERFILE
publicar_repo "$TMP/web" web.git
repo_de_carpeta "$RAIZ" skyway.git
if [[ -n "$REPO_MAILWAY" ]]; then repo_de_carpeta "$REPO_MAILWAY" mailway.git; fi
git daemon --reuseaddr --export-all --base-path="$TMP/repos" --port="$PUERTO_GIT" "$TMP/repos" >/dev/null 2>&1 &
PID_GIT=$!
bien "S3 con bloqueo de objetos y repositorios"

# ---------- el servidor de antes ----------

seccion "Servidor de antes: Skyway"
git clone -q "$TMP/repos/skyway.git" "$SRV/Skyway"
printf 'SKYWAY_DOMAIN=panel-skyway.%s\nLETSENCRYPT_EMAIL=\n' "$DOMINIO" > "$SRV/Skyway/.env"
# Sin resolver nombres de fuera, nada sale de la máquina (Let's Encrypt, tarifas
# de IA…). De paso, comprueba que los ajustes locales de Compose van en la copia.
cat > "$SRV/Skyway/docker-compose.override.yml" <<'YAML'
services:
  skyway:
    dns: ["127.0.0.1"]
  traefik:
    dns: ["127.0.0.1"]
YAML
COMMIT_SKYWAY="$(git -C "$SRV/Skyway" rev-parse HEAD)"
instalar_skyway() { ( cd "$SRV/Skyway" && docker compose up -d --build ) > "$TMP/skyway.log" 2>&1; }
puertos_ocupados() { ss -Htanp '( sport = :80 or sport = :443 )'; }
puertos_libres() { [[ -z "$(puertos_ocupados)" ]]; }
if ! instalar_skyway; then
  tail -n 30 "$TMP/skyway.log" >&2
  grep -q 'address already in use' "$TMP/skyway.log" || abortar "Skyway no se ha instalado."
  # Las máquinas de la CI son compartidas: otro programa puede tener un momento
  # el 80 o el 443. Se deja dicho cuál es y se reintenta una vez.
  printf 'Puerto ocupado por un programa ajeno a la prueba:\n%s\n' "$(puertos_ocupados)" >&2
  esperar 60 puertos_libres || abortar "Los puertos 80 y 443 siguen ocupados: la prueba no puede empezar."
  instalar_skyway || { tail -n 30 "$TMP/skyway.log" >&2; abortar "Skyway no se ha instalado."; }
fi
esperar 120 panel_en_marcha || abortar "El panel de Skyway no responde."
GIT_LOCAL="git://$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' skyway-edge):$PUERTO_GIT"
api POST /auth/setup "{\"email\":\"admin@$DOMINIO\",\"password\":\"prueba-Larga-123\"}" | jq -e '.user.id' >/dev/null || abortar "No se ha creado la cuenta de administración."
comprobar "Skyway, con todos sus servicios en marcha" esperar 90 skyway_completo

PRJ="$(api POST /projects '{"name":"PRUEBA Peluquería Ñandú & Hijos"}' | jq -r '.project.id')"
R="$(api POST "/projects/$PRJ/services" '{"type":"database","template":"postgres","version":"16.10-alpine3.22","name":"Base de datos"}')"
SVC_BASE="$(jq -r '.service.id' <<< "$R")"
esperar_despliegue "$(jq -r '.deployment.id' <<< "$R")" 180 || abortar "La base no se ha desplegado: $R"
# shellcheck disable=SC2016 # la referencia la resuelve Skyway al desplegar
CADENA='${{Base de datos.DATABASE_URL}}'
R="$(api POST "/projects/$PRJ/services" "$(jq -cn --arg h "$WEB_HOST" --arg c "$CADENA" --arg r "$GIT_LOCAL/web.git" \
  '{type: "git", name: "Web", repoUrl: $r, branch: "main", port: 3000, domains: [$h], autoDeploy: false, env: {DATABASE_URL: $c}}')")"
SVC_WEB="$(jq -r '.service.id' <<< "$R")"
api PATCH "/services/$SVC_WEB" '{"config":{"volumes":[{"containerPath":"/datos"}],"healthcheckPath":"/salud"}}' >/dev/null
DEP="$(api POST "/services/$SVC_WEB/deploy" '{}' | jq -r '.deployment.id')"
esperar_despliegue "$DEP" 300 || abortar "La web no se ha desplegado."
VOL_WEB="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/datos"}}{{.Name}}{{end}}{{end}}' "$(docker ps -q --filter "label=skyway.service=$SVC_WEB" | head -n 1)")"

# Datos: unos normales y otros extremos (nombres con espacios y tildes, texto
# con comillas y emoji, un nombre de fichero con salto de línea, un enlace, un
# fichero de otro usuario y 64 MB que no se comprimen).
sql "create table clientes (id serial primary key, nombre text, alta timestamptz);
  insert into clientes (nombre, alta) select 'PRUEBA ' || g || ' ñ € 😀 '' \" \\ ' || repeat('x', g % 90), now() from generate_series(1, $FILAS) g;
  create table \"Tabla con espacios y ñ\" (\"Id\" bigserial primary key, \"Dato ñ\" bytea);
  insert into \"Tabla con espacios y ñ\" (\"Dato ñ\")
    select decode(string_agg(md5(random()::text), ''), 'hex') from generate_series(1, 4194304) t group by t % 1024" >/dev/null
docker run --rm -v "$VOL_WEB:/v" "$IMG_HTTP" sh -c 'cd /v && echo original > nota.txt && mkdir -p "carpeta con espacios/ñandú" \
  && printf raro > "carpeta con espacios/ñandú/$(printf "salto\nde línea")" && : > vacio && ln -s nota.txt enlace \
  && head -c 67108864 /dev/urandom > grande.bin && chown 1234:4321 grande.bin && chmod 600 grande.bin'
esperar 60 web_responde || abortar "La web no responde por su dominio."
BASE_ANTES="$(huella_base)"
FICHEROS_ANTES="$(huella_ficheros)"
igual "La web lee la base y su volumen" "PRUEBA clientes=$FILAS nota=original" "$(web /)"

if [[ -n "$REPO_MAILWAY" ]]; then
  seccion "Servidor de antes: Mailway y un buzón"
  git clone -q "$TMP/repos/mailway.git" "$SRV/Mailway"
  export MAILWAY_ESPERA_DNS=0
  MAILWAY_DOMINIO="$DOMINIO" MAILWAY_PANEL_HOST="$MAILWAY_HOST" LETSENCRYPT_EMAIL="admin@$DOMINIO" MAILWAY_IP="$IP_ANTES" \
    MAILWAY_REPO="$GIT_LOCAL/mailway.git" bash "$SRV/Mailway/deploy/instalar.sh" --sin-cloudflare > "$TMP/mailway.log" 2>&1 < /dev/null \
    || { tail -n 30 "$TMP/mailway.log" >&2; abortar "Mailway no se ha instalado."; }
  CLAVE_MAILWAY="$(sed -n 's/^ *Contraseña: *//p' "$TMP/mailway.log")"
  if [[ -z "$CLAVE_MAILWAY" ]] || ! esperar 60 mailway_en_marcha || ! entrar_en_mailway; then
    tail -n 60 "$TMP/mailway.log" >&2; abortar "No se entra en el panel de Mailway."
  fi
  PLAN="$(mailway_api GET /plans | jq -r '.plans[0].id')"
  CLIENTE="$(mailway_api POST /clients "{\"name\":\"PRUEBA\",\"planId\":\"$PLAN\"}" | jq -r '.client.id')"
  DOM="$(mailway_api POST /domains "{\"domain\":\"$DOMINIO\",\"clientId\":\"$CLIENTE\"}" | jq -r '.domain.id')"
  # La propiedad se comprueba en el DNS público, y este dominio no existe: se da por comprobada.
  docker exec skyway-mailway-panel node -e 'const B = require("better-sqlite3"); new B("/data/mailway.db").prepare("update domains set owner_verified_at = ? where id = ?").run(Date.now(), process.argv[1])' "$DOM"
  R="$(mailway_api POST /mailboxes "$(jq -cn --arg d "$DOM" --arg l "${BUZON%@*}" --arg p "$CLAVE_BUZON" '{domainId: $d, localPart: $l, displayName: "Ana Ñandú PRUEBA", password: $p}')")"
  igual "Buzón creado en Mailway" "$BUZON" "$(jq -r '.mailbox.email // .error' <<< "$R")"
  # Tres mensajes: uno normal, uno con el asunto y el cuerpo en UTF-8 sin codificar y otro con un adjunto de 15 MB.
  cabecera() { printf 'From: PRUEBA <origen@%s>\r\nTo: <%s>\r\nSubject: %s\r\nDate: Tue, 22 Dec 2026 20:00:00 +0000\r\nMessage-ID: <%s@%s>\r\nMIME-Version: 1.0\r\n' "$DOMINIO" "$BUZON" "$1" "$2" "$DOMINIO"; }
  { cabecera 'PRUEBA 1' uno; printf '\r\nMensaje de prueba.\r\n'; } > "$TMP/m1.eml"
  { cabecera "PRUEBA ñ € 😀 $(printf 'x%.0s' $(seq 1 700))" dos; printf 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nPiñón, 1 €\r\n'; } > "$TMP/m2.eml"
  { cabecera 'PRUEBA 3' tres; printf 'Content-Type: application/octet-stream; name="adjunto.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n'
    head -c 15728640 /dev/urandom | base64 -w 76 | sed 's/$/\r/'; } > "$TMP/m3.eml"
  for i in 1 2 3; do imap -T "$TMP/m$i.eml" imaps://127.0.0.1/INBOX || mal "El mensaje $i no se guarda en el buzón"; done
  BUZON_ANTES="$(huella_buzon)"
  igual "El buzón devuelve los tres mensajes tal cual" "$(for i in 1 2 3; do sha256sum < "$TMP/m$i.eml"; done)" "$BUZON_ANTES"
fi

# ---------- copia ----------

COPIAS="$SRV/Skyway/scripts/copias/copias.sh"
mkdir -p "$COPIAS_CONFIG_DIR"
cat > "$COPIAS_CONFIG_DIR/config" <<CONFIG
S3_ENDPOINT=http://127.0.0.1:$PUERTO_S3
S3_REGION=us-east-1
S3_BUCKET=copias
S3_PREFIJO=servidor-prueba
S3_ESTILO=path
RETENCION_DIARIAS=1
RETENCION_SEMANALES=1
RETENCION_MENSUALES=1
HORA=03:30
MAILWAY_DIR=$SRV/Mailway
PAUSA_MAXIMA=120
CONFIG
printf 'AWS_ACCESS_KEY_ID=clave-prueba\nAWS_SECRET_ACCESS_KEY=secreto-prueba-123\n' > "$COPIAS_CONFIG_DIR/s3.env"
printf 'contrasena-de-prueba-larga-123\n' > "$COPIAS_CONFIG_DIR/contrasena"
chmod 600 "$COPIAS_CONFIG_DIR"/*
cat > "$TMP/datos.txt" <<DATOS
S3_ENDPOINT=http://127.0.0.1:$PUERTO_S3
S3_REGION=us-east-1
S3_BUCKET=copias
S3_PREFIJO=servidor-prueba
S3_ACCESS_KEY=clave-prueba
S3_SECRET_KEY=secreto-prueba-123
CONTRASENA=contrasena-de-prueba-larga-123
DATOS

seccion "Copia externa"
t0=$SECONDS
if bash "$COPIAS" copia > "$TMP/copia.log" 2>&1; then bien "Copia hecha en $((SECONDS - t0)) s"; else tail -n 40 "$TMP/copia.log" >&2; abortar "La copia ha fallado."; fi

seccion "Servidor borrado"
borrar_servidor
cp "$SRV/Skyway/scripts/copias/restaurar.sh" "$TMP/restaurar.sh"
rm -rf "${SRV:?}" "${COPIAS_CONFIG_DIR:?}" "${COPIAS_ESTADO_DIR:?}"
mkdir -p "$SRV"
igual "No queda ningún volumen, contenedor ni imagen de Skyway o Mailway" 0 "$({ docker volume ls -q; docker ps -a --format '{{.Names}}'; docker image ls --format '{{.Repository}}'; } | grep -cE '^(skyway|mailway)' || true)"

# ---------- restaurar ----------

RESTAURAR=(bash "$TMP/restaurar.sh" --datos "$TMP/datos.txt" --ip "$IP_DESPUES" -y)

# Un corte de corriente: el proceso y sus contenedores desaparecen de golpe.
empezar_restauracion() { setsid "${RESTAURAR[@]}" > "$TMP/restaurar-cortada.log" 2>&1 < /dev/null & PID_CORTE=$!; }
cortar() {
  kill -9 -- "-$PID_CORTE" 2>/dev/null || true
  wait "$PID_CORTE" 2>/dev/null || true
  docker ps -q --filter ancestor=restic/restic:0.19.1 | xargs -r docker kill >/dev/null 2>&1 || true
}
# llega_a <texto>: espera a que la restauración lo escriba; si termina antes, falla.
llega_a() {
  local i
  for ((i = 0; i < 300; i++)); do
    if grep -q -- "$1" "$TMP/restaurar-cortada.log"; then return 0; fi
    kill -0 "$PID_CORTE" 2>/dev/null || break
    sleep 1
  done
  tail -n 30 "$TMP/restaurar-cortada.log" >&2
  return 1
}
restaurados() { grep -c 'Volumen .* restaurado' "$TMP/restaurar-cortada.log"; }
hay_restaurados() { (( $(restaurados) >= $1 )); }

# restaurar_entero <descripción>: con el segundo en que empieza cada paso.
restaurar_entero() {
  local t0=$SECONDS avisos
  if "${RESTAURAR[@]}" 2>&1 < /dev/null | while IFS= read -r l; do printf '%4d s  %s\n' $((SECONDS - t0)) "$l"; done > "$TMP/restaurar.log"; then
    bien "$1, en $((SECONDS - t0)) s"
  else
    tail -n 40 "$TMP/restaurar.log" >&2; mal "$1"
  fi
  grep -E ' s  [1-7]/7 ' "$TMP/restaurar.log" | sed 's/^/  /' || true
  avisos="$(grep -E '^ *[0-9]+ s +(!|✗)' "$TMP/restaurar.log" | grep -vE 'No se ha podido consultar git:|Este servidor ya tiene Skyway en marcha' || true)"
  igual "Sin avisos inesperados" '' "$avisos"
}

comprobar_servidor() {
  comprobar "El panel de Skyway responde" esperar 60 panel_en_marcha
  comprobar "Todos los servicios de Skyway están en marcha" esperar 90 skyway_completo
  igual "Se entra en el panel con la misma sesión" "admin@$DOMINIO" "$(api GET /auth/me | jq -r '.user.email')"
  comprobar "Los ajustes locales de Compose vuelven" test -s "$SRV/Skyway/docker-compose.override.yml"
  igual "El código queda en su commit y sin cambios" "$COMMIT_SKYWAY" "$(git -C "$SRV/Skyway" rev-parse HEAD)$(git -C "$SRV/Skyway" status --porcelain --untracked-files=no)"
  comprobar "La web responde por su dominio" esperar 60 web_responde
  igual "La web lee la base y su volumen" "PRUEBA clientes=$FILAS nota=original" "$(web /)"
  igual "La base es idéntica" "$BASE_ANTES" "$(huella_base)"
  igual "Los ficheros de la web son idénticos (nombres, dueños y permisos)" "$FICHEROS_ANTES" "$(huella_ficheros)"
  [[ -n "$REPO_MAILWAY" ]] || return 0
  comprobar "El panel de Mailway responde por su dominio" esperar 120 mailway_en_marcha
  comprobar "Se entra en el panel de Mailway con la misma contraseña" entrar_en_mailway
  igual "El buzón sigue en el panel de Mailway" "$BUZON" "$(mailway_api GET /mailboxes | jq -r '.mailboxes[0].email')"
  comprobar "El buzón se abre con su contraseña" esperar 120 buzon_abre
  igual "Los tres mensajes son idénticos" "$BUZON_ANTES" "$(huella_buzon)"
}

seccion "Restauración cortada tres veces"
# 1. Mientras se recupera el código: git deja un repositorio sin terminar.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/git" <<GIT
#!/usr/bin/env bash
if [[ "\$1" == clone ]]; then $(command -v git) init -q "\${@: -1}"; kill -9 "\$PPID"; exit 1; fi
exec $(command -v git) "\$@"
GIT
chmod 755 "$TMP/bin/git"
PATH="$TMP/bin:$PATH" "${RESTAURAR[@]}" > "$TMP/restaurar-cortada.log" 2>&1 < /dev/null || true
comprobar "Corte mientras se recupera el código" grep -q '1/7' "$TMP/restaurar-cortada.log"
# 2. En los volúmenes, después de que el almacén de las copias se caiga y vuelva.
empezar_restauracion
if llega_a '3/7'; then
  esperar 120 hay_restaurados 1 || true
  docker stop -t 0 copias-prueba-s3 >/dev/null; sleep 15; docker start copias-prueba-s3 >/dev/null
  antes="$(restaurados)"
  comprobar "Con el almacén caído 15 s, continúa al volver" esperar 180 hay_restaurados $((antes + 1))
else
  mal "No llega a los volúmenes tras el primer corte"
fi
cortar
bien "Corte en los volúmenes, con $(restaurados) terminados"
comprobar "Skyway no ha arrancado con datos a medias" test -z "$(docker ps -q --filter name='^/skyway$')"
# 3. Con Skyway ya en marcha, mientras se despliegan los servicios.
empezar_restauracion
comprobar "Corte mientras se despliegan los servicios" llega_a 'Bases de datos…'
cortar
restaurar_entero "La restauración siguiente termina bien"
comprobar_servidor

seccion "Restauración limpia, en un servidor vacío"
borrar_servidor
rm -rf "${SRV:?}" "${COPIAS_CONFIG_DIR:?}" "${COPIAS_ESTADO_DIR:?}"
mkdir -p "$SRV"
# Sin la caché de compilación, como en una máquina recién instalada (necesita red).
if [[ -n "${COPIAS_PRUEBA_SIN_CACHE:-}" ]]; then docker builder prune -af >/dev/null 2>&1 || true; fi
restaurar_entero "restaurar.sh termina bien"
comprobar_servidor

printf '\n%d comprobaciones, %d fallos\n' "$((PASOS + FALLOS))" "$FALLOS"
(( FALLOS == 0 ))
