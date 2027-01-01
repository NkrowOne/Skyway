# shellcheck shell=bash
# Dos servidores de prueba, para las pruebas de los traslados (prueba-mudanza.sh y
# prueba-mudanza-correo.sh). Cada uno es un contenedor con su propio Docker, su
# dirección y sus puertos, y dentro lleva el Skyway y el Traefik de este repositorio.
# Fuera quedan un S3, un servidor de repositorios y un doble de Cloudflare que
# responde como «api.cloudflare.com».
#
# Se carga con «source» y monta lo de fuera. Nada sale de la máquina, salvo las
# imágenes que haya que descargar. ENSAYO y SUBRED separan una prueba de otra: las
# dos pueden correr a la vez en la misma máquina.

[[ "$(id -u)" == 0 ]] || { printf 'Ejecútala como root («sudo bash %s»).\n' "$0" >&2; exit 2; }
# Con una variable heredada (SKYWAY_URL, SKYWAY_TOKEN…) la prueba hablaría con un servidor de verdad.
while IFS= read -r v; do unset "$v"; done < <(compgen -e | grep -E '^(SKYWAY|MAILWAY|CLOUDFLARE|LETSENCRYPT|COMPOSE)_' || true)

RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
IMG_S3='versity/versitygw:v1.8.0'
IMG_PG='postgres:16.10-alpine3.22'
IMG_NODE='node:22.24.0-alpine'
IMG_HTTP='busybox:stable'
IMG_WEB='nginx:stable-alpine'
IMG_COPIAS='alpine:3.22.2'
IMG_DOCKER='docker:29-dind'
IMG_RESTIC='restic/restic:0.19.1'
IMG_TRAEFIK="$(sed -n 's/^ *image: *\(traefik:.*\)$/\1/p' "$RAIZ/docker-compose.yml" | head -n 1)"
IMG_SERVIDOR=skyway-prueba-mudanza
ENSAYO="${ENSAYO:-mudanza}"
SUBRED="${SUBRED:-10.88.0}"
RED="skyway-prueba-$ENSAYO"
IP_S3=$SUBRED.5 IP_CF=$SUBRED.6 IP_GIT=$SUBRED.7
# Lo que sigue lo usan también las pruebas que cargan este fichero.
# shellcheck disable=SC2034
IP_ANTES=$SUBRED.10 IP_DESPUES=$SUBRED.20
A="$ENSAYO-antes" D="$ENSAYO-despues" S3="$ENSAYO-s3" CF="$ENSAYO-cf" REPOS="$ENSAYO-git"
# shellcheck disable=SC2034
TOKEN_CF='token-de-prueba-de-cloudflare-1234567890'
# shellcheck disable=SC2034
ZONA=prueba.test
# Otras imágenes que necesita la prueba dentro de los servidores.
IMAGENES=(${IMAGENES[@]+"${IMAGENES[@]}"})

TMP="$(mktemp -d "${TMPDIR:-/tmp}/$ENSAYO.XXXXXX")"
FALLOS=0
PASOS=0
# Otros contenedores de la prueba que hay que retirar al terminar.
FUERA=(${FUERA[@]+"${FUERA[@]}"})
bien() { PASOS=$((PASOS + 1)); printf '  ✓ %s\n' "$*"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  ✗ %s\n' "$*" >&2; }
comprobar() { local d="$1"; shift; if "$@" >/dev/null; then bien "$d"; else mal "$d"; fi; }
igual() { if [[ "$2" == "$3" ]]; then bien "$1"; else mal "$1 (esperado: $2; hay: $3)"; fi; }
seccion() { printf '\n== %s ==\n' "$*"; }
abortar() { printf '\n%s\n' "$*" >&2; exit 1; }
esperar() {
  local plazo="$1" i; shift
  for ((i = 0; i < plazo; i++)); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 1; done
  return 1
}

limpiar() {
  docker rm -fv "$A" "$D" "$S3" "$CF" "$REPOS" ${FUERA[@]+"${FUERA[@]}"} >/dev/null 2>&1 || true
  docker network rm "$RED" >/dev/null 2>&1 || true
}
al_salir() {
  local codigo=$?
  [[ -z "${PID_SONDA:-}" ]] || kill "$PID_SONDA" 2>/dev/null || true
  if [[ -n "${COPIAS_PRUEBA_CONSERVAR:-}" ]]; then printf 'Conservado en %s\n' "$TMP"; return "$codigo"; fi
  limpiar
  rm -rf "$TMP"
  return "$codigo"
}
limpiar
trap al_salir EXIT

# ---------- ayudas ----------

# en <servidor> <orden…>: la ejecuta dentro de ese servidor.
en() { local s="$1"; shift; docker exec -i "$s" "$@"; }
# api <servidor> <método> <ruta> [cuerpo JSON]: su panel, con la sesión de la administración.
api() {
  en "$1" curl -sS -m 60 -b /root/galletas -c /root/galletas -X "$2" ${4:+-H 'Content-Type: application/json' -d "$4"} "http://127.0.0.1:4000/api$3"
}
panel_en_marcha() { en "$1" curl -fsS -m 3 http://127.0.0.1:4000/api/health; }
esperar_despliegue() {
  local i d
  for ((i = 0; i < $3; i++)); do
    d="$(api "$1" GET "/deployments/$2")"
    case "$(jq -r '.deployment.status' <<< "$d")" in
      success) return 0;;
      failed|canceled) break;;
    esac
    sleep 1
  done
  jq -r '.deployment.logs' <<< "$d" | tail -n 15 >&2
  return 1
}
# mudanza <servidor> <orden…>: `skyway mudanza` en ese servidor, sin preguntas.
mudanza() {
  local s="$1"; shift
  en "$s" env NO_COLOR=1 COPIAS_SIN_SYSTEMD=1 COPIAS_MUDANZA_PAUSA=1 bash /root/Skyway/scripts/copias/copias.sh mudanza "$@" -y
}

# copia <servidor>: una copia externa completa.
copia() { en "$1" env NO_COLOR=1 COPIAS_SIN_SYSTEMD=1 bash /root/Skyway/scripts/copias/copias.sh copia; }
no() { ! "$@"; }

cf() { curl -sS --noproxy '*' -m 10 -X "$1" ${3:+-d "$3"} "http://$IP_CF$2"; }
# La dirección que da el DNS para un nombre, como la vería un visitante.
dns_de() { cf GET /registros | jq -r --arg n "$1" '[.[] | select(.name == $n and .type == "A") | .content] | join(",")'; }
# visita <nombre> [ruta]: la web por su nombre, en el servidor que diga el DNS.
visita() { visita_en "$(dns_de "$1")" "$@"; }
visita_en() { curl -ksS --noproxy '*' -m 5 --resolve "$2:443:$1" "https://$2${3:-/}" "${@:4}" 2>/dev/null; }
servicio() { en "$1" docker ps -q --filter "label=skyway.service=$2" | head -n 1; }
en_marcha() { [[ -n "$(servicio "$1" "$2")" ]]; }

# ---------- lo que está fuera de los servidores ----------

seccion "Fuera de los servidores: S3, repositorios y DNS"
for i in "$IMG_S3" "$IMG_PG" "$IMG_NODE" "$IMG_HTTP" "$IMG_WEB" "$IMG_COPIAS" "$IMG_DOCKER" "$IMG_RESTIC" "$IMG_TRAEFIK" ${IMAGENES[@]+"${IMAGENES[@]}"}; do
  docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null
done
# Un servidor: Ubuntu con lo que pide el instalador y su propio Docker.
docker build -q --network host -t "$IMG_SERVIDOR" - > /dev/null <<DOCKERFILE || abortar "No se ha construido la imagen de los servidores."
FROM $IMG_DOCKER AS docker
FROM ubuntu:24.04
RUN apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends ca-certificates curl git iproute2 iptables jq openssl procps python3 util-linux >/dev/null && rm -rf /var/lib/apt/lists/*
COPY --from=docker /usr/local/bin/ /usr/local/bin/
COPY --from=docker /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
VOLUME /var/lib/docker
CMD ["dind", "dockerd"]
DOCKERFILE
if [[ -z "${MUDANZA_IMAGEN_SKYWAY:-}" ]]; then
  MUDANZA_IMAGEN_SKYWAY=skyway-prueba-mudanza-panel
  docker build -q -t "$MUDANZA_IMAGEN_SKYWAY" "$RAIZ" >/dev/null || abortar "No se ha construido la imagen de Skyway."
fi
docker network create --subnet "$SUBRED.0/24" "$RED" >/dev/null

mkdir -p "$TMP/s3/datos/copias" "$TMP/s3/datos/copias-despues" "$TMP/s3/versiones" "$TMP/repos" "$TMP/cf"
docker run -d --name "$S3" --network "$RED" --ip "$IP_S3" -v "$TMP/s3:/s3" \
  -e ROOT_ACCESS_KEY=clave-prueba -e ROOT_SECRET_KEY=secreto-prueba-123 "$IMG_S3" --port :7071 posix /s3/datos >/dev/null

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=PRUEBA' -addext keyUsage=critical,keyCertSign,cRLSign -keyout "$TMP/cf/ca.key" -out "$TMP/cf/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj '/CN=api.cloudflare.com' -keyout "$TMP/cf/cf.key" -out "$TMP/cf/cf.csr" 2>/dev/null
openssl x509 -req -in "$TMP/cf/cf.csr" -CA "$TMP/cf/ca.crt" -CAkey "$TMP/cf/ca.key" -CAcreateserial -days 2 \
  -extfile <(printf 'subjectAltName=DNS:api.cloudflare.com') -out "$TMP/cf/cf.crt" 2>/dev/null
docker run -d --name "$CF" --network "$RED" --ip "$IP_CF" -v "$TMP/cf:/cf:ro" \
  -v "$RAIZ/server/test/cloudflarefake.ts:/doble/cloudflarefake.ts:ro" -v "$RAIZ/scripts/copias/cloudflare-de-prueba.mjs:/doble/servidor.mjs:ro" \
  "$IMG_NODE" node /doble/servidor.mjs /doble/cloudflarefake.ts /cf/cf.crt /cf/cf.key >/dev/null
esperar 20 cf GET /registros || { docker logs "$CF" | tail -n 5 >&2; abortar "El doble de Cloudflare no arranca."; }
publicar_repo() {
  git -C "$1" init -q -b main
  git -C "$1" add -A
  git -C "$1" -c user.email=prueba@prueba.test -c user.name=PRUEBA commit -qm 'PRUEBA'
  git clone -q --bare "$1" "$TMP/repos/$2"
}
# Lo que hay en la carpeta de trabajo, también lo que aún no tiene commit.
copiar_repo() {
  mkdir -p "$2"
  ( cd "$1" && git -c safe.directory="$1" ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do
      if [[ -f "$f" ]]; then printf '%s\0' "$f"; fi; done | tar --null -T - -cf - ) | tar -xf - -C "$2"
}
copiar_repo "$RAIZ" "$TMP/skyway"
publicar_repo "$TMP/skyway" skyway.git
docker run -d --name "$REPOS" --network "$RED" --ip "$IP_GIT" -v "$TMP/repos:/repos:ro" "$IMG_SERVIDOR" \
  git -c safe.directory='*' daemon --reuseaddr --export-all --base-path=/repos /repos >/dev/null
bien "S3, repositorios y DNS de prueba"

# ---------- los dos servidores ----------

# servidor_vacio <nombre> <IP>: con su Docker y las imágenes descargadas, nada más.
# /run, en memoria como en un servidor de verdad: así vuelve también de un corte de corriente.
servidor_vacio() {
  local s="$1"
  docker run -d --privileged --tmpfs /run --name "$s" --hostname "$s" --network "$RED" --ip "$2" ${OPCIONES_SERVIDOR[@]+"${OPCIONES_SERVIDOR[@]}"} "$IMG_SERVIDOR" >/dev/null
  esperar 60 en "$s" docker info || return 1
  docker save "$MUDANZA_IMAGEN_SKYWAY" "$IMG_PG" "$IMG_NODE" "$IMG_HTTP" "$IMG_WEB" "$IMG_COPIAS" "$IMG_RESTIC" "$IMG_TRAEFIK" ${IMAGENES[@]+"${IMAGENES[@]}"} | en "$s" docker load -q >/dev/null || return 1
  en "$s" docker tag "$MUDANZA_IMAGEN_SKYWAY" skyway-skyway
  en "$s" docker tag "$MUDANZA_IMAGEN_SKYWAY" skyway-medidor
  en "$s" docker tag "$MUDANZA_IMAGEN_SKYWAY" skyway-sftp
  en "$s" tee /root/ca.crt < "$TMP/cf/ca.crt" >/dev/null
  # El extractor de Mailway comprueba el certificado con las autoridades de su imagen.
  # Sin la de prueba, cada instalación esperaría 150 s que con uno de verdad no espera.
  local i
  for i in ${IMAGENES[@]+"${IMAGENES[@]}"}; do
    [[ "$i" != python:* ]] || printf 'FROM %s\nCOPY ca.crt /tmp/ca.crt\nRUN cat /tmp/ca.crt >> /etc/ssl/certs/ca-certificates.crt\n' "$i" \
      | en "$s" docker build -q --network none -t "$i" -f - /root >/dev/null || return 1
  done
}
# servidor <nombre> <IP> <nombre del panel>: además, con su Skyway.
servidor() {
  local s="$1"
  servidor_vacio "$s" "$2" || return 1
  en "$s" git clone -q "git://$IP_GIT/skyway.git" /root/Skyway || return 1
  printf 'SKYWAY_DOMAIN=%s\nLETSENCRYPT_EMAIL=\n' "$3" | en "$s" tee /root/Skyway/.env >/dev/null
  # Con la imagen ya construida y el DNS de la prueba, nada sale de la máquina. Cloudflare es el doble.
  en "$s" tee /root/Skyway/docker-compose.override.yml >/dev/null <<YAML
services:
  skyway:
    build: !reset null
    image: skyway-skyway
    dns: ["$IP_CF"]
    extra_hosts: ["api.cloudflare.com:$IP_CF"]
    environment:
      NODE_EXTRA_CA_CERTS: /ca-prueba.crt
    volumes: ["/root/ca.crt:/ca-prueba.crt:ro"]
  medidor:
    build: !reset null
    image: skyway-medidor
  sftp:
    build: !reset null
    image: skyway-sftp
  traefik:
    dns: ["$IP_CF"]
YAML
  en "$s" bash -c 'cd /root/Skyway && docker compose up -d' >/dev/null 2>&1 || return 1
  esperar 120 panel_en_marcha "$s" || return 1
  api "$s" POST /auth/setup '{"email":"admin@prueba.test","password":"prueba-Larga-123"}' | jq -e '.user.id' >/dev/null || return 1
  api "$s" PUT /settings "{\"serverIp\":\"$2\"}" >/dev/null
}
# Las copias del servidor de antes: las que ya tiene cualquier Skyway en producción.
configurar_copias() {
  en "$1" bash -c 'mkdir -p /etc/skyway-copias && chmod 700 /etc/skyway-copias'
  printf 'S3_ENDPOINT=http://%s:7071\nS3_REGION=us-east-1\nS3_BUCKET=%s\nS3_PREFIJO=%s\nS3_ESTILO=path\nRETENCION_DIARIAS=3\nRETENCION_SEMANALES=1\nRETENCION_MENSUALES=1\nHORA=03:30\nPAUSA_MAXIMA=120\n' \
    "$IP_S3" "$2" "$1" | en "$1" tee /etc/skyway-copias/config >/dev/null
  printf 'AWS_ACCESS_KEY_ID=clave-prueba\nAWS_SECRET_ACCESS_KEY=secreto-prueba-123\n' | en "$1" tee /etc/skyway-copias/s3.env >/dev/null
  printf 'contrasena-de-prueba-larga-%s\n' "$1" | en "$1" tee /etc/skyway-copias/contrasena >/dev/null
  en "$1" chmod 600 /etc/skyway-copias/config /etc/skyway-copias/s3.env /etc/skyway-copias/contrasena
}
# certificar <servidor> <nombre…>: certificados de la autoridad de prueba en su
# Traefik, como los de Let's Encrypt de un servidor en producción.
certificar() {
  local s="$1" n lista='[]'; shift
  for n in "$@"; do
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$n" -keyout "$TMP/cf/$n.key" -out "$TMP/cf/$n.csr" 2>/dev/null
    openssl x509 -req -in "$TMP/cf/$n.csr" -CA "$TMP/cf/ca.crt" -CAkey "$TMP/cf/ca.key" -CAcreateserial -days 80 -extfile <(printf 'subjectAltName=DNS:%s' "$n") -out "$TMP/cf/$n.crt" 2>/dev/null
    lista="$(jq -c --arg n "$n" --arg c "$(base64 -w0 "$TMP/cf/$n.crt")" --arg k "$(base64 -w0 "$TMP/cf/$n.key")" '. + [{domain: {main: $n}, certificate: $c, key: $k, Store: "default"}]' <<< "$lista")"
  done
  jq -n --argjson l "$lista" '{le: {Account: null, Certificates: $l}}' | en "$s" docker exec -i skyway-traefik sh -c 'cat > /letsencrypt/acme.json'
  en "$s" docker restart skyway-traefik >/dev/null
}
# con_certificado <IP> <nombre>: responde por HTTPS y su certificado es el de la autoridad de prueba.
con_certificado() { curl -fsS --noproxy '*' -m 5 -o /dev/null --cacert "$TMP/cf/ca.crt" --resolve "$2:443:$1" "https://$2/" 2>/dev/null; }
datos_de_recuperacion() {
  printf 'S3_ENDPOINT=http://%s:7071\nS3_REGION=us-east-1\nS3_BUCKET=%s\nS3_PREFIJO=%s\nS3_ACCESS_KEY=clave-prueba\nS3_SECRET_KEY=secreto-prueba-123\nCONTRASENA=contrasena-de-prueba-larga-%s\n' \
    "$IP_S3" "$2" "$1" "$1"
}

# ---------- órdenes ----------

# trasladar <de> <a> <IP de destino>: las dos órdenes de $QUE a la vez, en segundo plano.
trasladar() {
  : > "$TMP/pasar.log"; : > "$TMP/recibir.log"
  # «set +e»: una orden que falla también tiene que dejar escrito su código.
  ( set +e; mudanza "$2" recibir "$QUE" --ip "$3" > "$TMP/recibir.log" 2>&1; echo "código $?" >> "$TMP/recibir.log" ) &
  ( set +e; mudanza "$1" pasar "$QUE" --a "$3" > "$TMP/pasar.log" 2>&1; echo "código $?" >> "$TMP/pasar.log" ) &
}
# llega_a <recibir|pasar> <texto> [segundos]: espera a que esa orden lo escriba.
llega_a() {
  local fin=$((SECONDS + ${3:-240}))
  while (( SECONDS < fin )); do
    if grep -q -- "$2" "$TMP/$1.log"; then return 0; fi
    sleep 0.5
  done
  printf 'No llega a «%s»:\n' "$2" >&2; tail -n 25 "$TMP/$1.log" >&2
  return 1
}
termina() { llega_a "$1" '^código ' "${2:-400}" && [[ "$(tail -n 1 "$TMP/$1.log")" == "código ${3:-0}" ]]; }
# cortar <servidor> <señal> <orden>: la orden recibe la señal, como con Ctrl-C (INT) o al cerrar el terminal (HUP).
# Con INT vuelve cuando ha terminado de recoger: hasta entonces, ese servidor no admite otra.
cortar() {
  local pid
  pid="$(en "$1" pgrep -o -f "copias.sh mudanza $3")"
  en "$1" kill "-$2" -- "-$pid"
  [[ "$2" != INT ]] || esperar 120 no en "$1" test -d "/proc/$pid" || mal "  La orden interrumpida no termina"
}
# apagon <servidor>: se va la luz y vuelve. Termina cuando Skyway ya ha encendido lo
# que da por caído (trasreinicio.ts, a los 40 s): lo trasladado no puede estar entre eso.
apagon() {
  docker kill "$1" >/dev/null; docker start "$1" >/dev/null
  if esperar 60 en "$1" docker info && esperar 180 panel_en_marcha "$1"; then sleep 50; else mal "  El servidor no vuelve tras el corte de corriente"; fi
}
