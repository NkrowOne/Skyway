#!/usr/bin/env bash
#
# Prueba real de las copias externas (scripts/copias): Docker de verdad,
# restic de verdad y un S3 local con bloqueo de objetos (versitygw). Simula un
# servidor con Skyway (un panel falso que responde a lo que usan las copias),
# un proyecto con una base PostgreSQL y una web con su volumen, Mailway y un
# volumen suelto. Hace copias, estropea datos y restaura por partes, prepara un
# kit y lo descodifica, atiende una petición del panel, aplica la retención,
# lo borra TODO (contenedores, volúmenes, imágenes, código y configuración) y
# lo vuelve a montar con restaurar.sh, como en un servidor nuevo. Al final,
# configura Backblaze B2 contra un API nativo falso (el S3 sigue siendo el
# local) y recupera el bucket tras un borrado.
#
#   sudo bash scripts/copias/prueba-real.sh   (como root, igual que las copias; necesita Docker y unos minutos)
#
# Usa los nombres que fijan Skyway y Mailway (skyway, skyway-traefik,
# mailway-mail…): no se ejecuta si ya existen contenedores con esos nombres que
# no sean de una prueba anterior.
set -euo pipefail

[[ "$(id -u)" == 0 ]] || { printf 'Ejecútala como root («sudo bash %s»): las copias lo exigen.\n' "$0" >&2; exit 2; }

DIR="$(cd "$(dirname "$0")" && pwd)"
IMG_ALPINE="${COPIAS_IMAGEN_AUX:-alpine:3.22.2}"
IMG_PG='postgres:16.10-alpine3.22'
IMG_S3='versity/versitygw:v1.8.0'
IMG_AWS="${COPIAS_IMAGEN_AWS:-amazon/aws-cli:2.37.4}"
# La imagen del panel falso: alpine con su «node» y sqlite3, para que las
# copias lean las supresiones de una base de verdad (copias.js supresiones).
IMG_PANEL=copias-prueba-skyway:1
PUERTO_S3=7071
PUERTO_API=7072
PUERTO_B2=7073
# Los contenedores que solo hacen «sleep» van con --init: sin él, sleep es el
# proceso 1 y no atiende al SIGTERM, así que cada «docker stop -t 120» de las
# copias agotaba sus dos minutos (18 de los 26 que tardaba esta prueba).
ETIQUETA='copias-prueba-real=1'

TMP="$(mktemp -d "${TMPDIR:-/tmp}/copias-prueba.XXXXXX")"
SRV="$TMP/srv"
export COPIAS_CONFIG_DIR="$TMP/etc"
export COPIAS_ESTADO_DIR="$TMP/var"
export COPIAS_SYSTEMD_DIR="$TMP/systemd"
# Las unidades van a una carpeta temporal que systemd no conoce: nada de
# activarlas (en la CI hay systemd y fallaría «systemctl enable»).
export COPIAS_SIN_SYSTEMD=1
export COPIAS_VOLUMEN_CACHE=copias-prueba-cache
export COPIAS_URL_PANEL="http://127.0.0.1:$PUERTO_API"
# Sin red hacia GitHub en la prueba: los binarios de otros sistemas fallan
# rápido y el kit lleva solo el de Linux, que sale de la imagen.
export COPIAS_URL_RESTIC="http://127.0.0.1:9/no-existe"
export NO_COLOR=1

FALLOS=0
PASOS=0
bien() { PASOS=$((PASOS + 1)); printf '  ✓ %s\n' "$*"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  ✗ %s\n' "$*" >&2; }
# Solo cuenta el código de salida: lo que imprime la orden (el resultado de
# jq -e, el JSON de docker image inspect) ensuciaría el informe. Los errores
# siguen saliendo por stderr.
comprobar() { local d="$1"; shift; if "$@" >/dev/null; then bien "$d"; else mal "$d"; fi; }
seccion() { printf '\n== %s ==\n' "$*"; }

CONTENEDORES=(skyway skyway-traefik skyway-demo-db skyway-demo-web skyway-mailway-panel mailway-mail copias-prueba-s3)
VOLUMENES=(skyway_skyway-data skyway_medicion skyway_traefik-letsencrypt skyway-demo-db-data skyway-demo-web-data skyway-mailway-panel-data mailway-stalwart-data mailway-stalwart-config mailway-mail-certs copias-prueba-suelto copias-prueba-cache)

limpiar() {
  local c v
  for c in "${CONTENEDORES[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker ps -aq --filter "label=$ETIQUETA" | xargs -r docker rm -f >/dev/null 2>&1 || true
  for v in "${VOLUMENES[@]}"; do docker volume rm -f "$v" >/dev/null 2>&1 || true; done
  docker image rm -f skyway/demo-web:prueba01 "$IMG_PANEL" >/dev/null 2>&1 || true
  docker network rm skyway-edge >/dev/null 2>&1 || true
}

al_salir() {
  local codigo=$?
  [[ -n "${PID_API:-}" ]] && kill "$PID_API" 2>/dev/null || true
  [[ -n "${PID_B2:-}" ]] && kill "$PID_B2" 2>/dev/null || true
  if [[ -z "${COPIAS_PRUEBA_CONSERVAR:-}" ]]; then limpiar; rm -rf "$TMP"; else printf 'Conservado en %s\n' "$TMP"; fi
  return "$codigo"
}

for c in skyway skyway-traefik mailway-mail; do
  if docker inspect "$c" >/dev/null 2>&1 && [[ "$(docker inspect -f '{{index .Config.Labels "copias-prueba-real"}}' "$c")" != 1 ]]; then
    printf 'Ya hay un contenedor «%s» que no es de esta prueba: no se ejecuta aquí.\n' "$c" >&2
    exit 2
  fi
done
limpiar
trap al_salir EXIT

seccion "Preparación"
for i in "$IMG_ALPINE" "$IMG_PG" "$IMG_S3" "$IMG_AWS" restic/restic:0.19.1; do
  docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null
done

# S3 local con versiones y bloqueo de objetos.
mkdir -p "$TMP/s3/datos" "$TMP/s3/versiones"
docker run -d --name copias-prueba-s3 --label "$ETIQUETA" --network host -v "$TMP/s3:/s3" \
  -e ROOT_ACCESS_KEY=clave-prueba -e ROOT_SECRET_KEY=secreto-prueba-123 \
  "$IMG_S3" --port ":$PUERTO_S3" posix --versioning-dir /s3/versiones /s3/datos >/dev/null
for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$PUERTO_S3" && break; sleep 1; done
docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api create-bucket --bucket copias --object-lock-enabled-for-bucket >/dev/null
bien "S3 local con bloqueo de objetos"

# Configuración de las copias (la que dejaría «configurar»).
mkdir -p "$COPIAS_CONFIG_DIR"
cat > "$COPIAS_CONFIG_DIR/config" <<EOF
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
EOF
printf 'AWS_ACCESS_KEY_ID=clave-prueba\nAWS_SECRET_ACCESS_KEY=secreto-prueba-123\n' > "$COPIAS_CONFIG_DIR/s3.env"
printf 'contrasena-de-prueba-larga-123\n' > "$COPIAS_CONFIG_DIR/contrasena"
chmod 600 "$COPIAS_CONFIG_DIR"/*
cat > "$TMP/datos.txt" <<EOF
S3_ENDPOINT=http://127.0.0.1:$PUERTO_S3
S3_REGION=us-east-1
S3_BUCKET=copias
S3_PREFIJO=servidor-prueba
S3_ACCESS_KEY=clave-prueba
S3_SECRET_KEY=secreto-prueba-123
CONTRASENA=contrasena-de-prueba-larga-123
EOF

# «Skyway»: un repositorio con su compose y un panel falso que responde como
# el de verdad a las herramientas que usan las copias.
mkdir -p "$SRV/Skyway/falso" "$SRV/Skyway/scripts"
cp -R "$DIR" "$SRV/Skyway/scripts/copias"
printf '{\n  "name": "skyway",\n  "version": "9.9.9"\n}\n' > "$SRV/Skyway/package.json"
printf 'SKYWAY_DOMAIN=panel.prueba.test\nLETSENCRYPT_EMAIL=\n' > "$SRV/Skyway/.env"
cat > "$SRV/Skyway/docker-compose.yml" <<EOF
services:
  skyway:
    image: $IMG_PANEL
    container_name: skyway
    init: true
    command: ["sleep", "infinity"]
    labels: ["$ETIQUETA"]
    networks: [skyway-edge]
    volumes:
      - skyway-data:/data
      - medicion:/medicion
  traefik:
    image: $IMG_ALPINE
    container_name: skyway-traefik
    init: true
    command: ["sleep", "infinity"]
    labels: ["$ETIQUETA"]
    volumes:
      - traefik-letsencrypt:/letsencrypt
networks:
  skyway-edge:
    name: skyway-edge
volumes:
  skyway-data:
  medicion:
  traefik-letsencrypt:
EOF
printf '.env\n' > "$SRV/Skyway/.gitignore"
cat > "$SRV/Skyway/falso/node" <<'EOF'
#!/bin/sh
case "$1" in
  # La comprobación de integridad de la restauración de prueba: la imagen de
  # verdad la hace con better-sqlite3; aquí, con sqlite3 sobre el mismo fichero
  # restaurado. Sin ella la restauración de prueba no se da por buena.
  -e)
    case "$2" in *integrity_check*) exec sqlite3 -readonly /p/skyway.db 'pragma integrity_check';; esac
    exit 1;;
  server/dist/tools/copias.js)
    case "$2" in
      # Lanzado aparte (docker run, con DATA_DIR) hace de panel que no puede
      # leer su base: la copia con el panel parado deduce lo que hay de Docker.
      inventario) [ -z "${DATA_DIR:-}" ] || exit 1; cat /data/inventario.json;;
      supresiones)
        [ -f "$3" ] || { echo '[]'; exit 0; }
        if [ -n "$(sqlite3 "$3" "select 1 from sqlite_master where type = 'table' and name = 'supresiones'")" ]; then
          filas="$(sqlite3 -json "$3" 'select * from supresiones order by created_at')"; echo "${filas:-[]}"
        else
          echo '[]'
        fi;;
      base) sqlite3 "$DATA_DIR/skyway.db" ".backup $3";;
      # Cómo se descargan de GitHub lo prueba server/test/copias-repositorios.test.ts.
      repositorio)
        case "$3" in
          svc_00000000000000eb|Prueba/herramientas) cat /data/codigo.bundle;;
          svc_0000000000000a11) echo 'Su código no se guarda en la copia.' >&2; exit 3;;
          *) head -c 200 /data/codigo.bundle; echo 'No se ha podido descargar el repositorio: no responde.' >&2; exit 1;;
        esac;;
      repuntar)
        echo "$*" >> /data/repuntar.log
        aplicado=false; case "$*" in *"--aplicar si"*) aplicado=true;; esac
        printf '{"ok":true,"aplicado":%s,"serverIp":{"antes":"%s","despues":"%s","cambia":true},"cloudflare":{"configurado":false,"error":null,"registros":[]}}\n' "$aplicado" "$4" "$6";;
      *) exit 1;;
    esac;;
  server/dist/tools/token.js)
    case "$2" in
      crear) echo '{"id":"tok_prueba","token":"sky_prueba"}';;
      revocar) echo '{"ok":true,"revoked":true}';;
    esac;;
  server/dist/tools/aviso.js) echo "$*" >> /data/avisos.log; echo '{"ok":true,"channels":[],"failures":[]}';;
  *) exit 1;;
esac
EOF
chmod 755 "$SRV/Skyway/falso/node"
printf 'FROM %s\nRUN apk add --no-cache sqlite\nCOPY node /usr/local/bin/node\n' "$IMG_ALPINE" \
  | docker build -q -t "$IMG_PANEL" -f - "$SRV/Skyway/falso" >/dev/null || mal "No se ha podido construir la imagen del panel falso"
( cd "$SRV/Skyway" && git init -q -b main && git add -A && git -c user.email=p@p -c user.name=p commit -qm "Skyway de prueba" \
  && git remote add origin https://origen.invalid/Skyway.git && git update-ref refs/remotes/origin/main HEAD && git branch -q --set-upstream-to=origin/main main )
COMMIT_SKYWAY="$(git -C "$SRV/Skyway" rev-parse HEAD)"

# «Mailway»: su deploy/copias.sh responde con el formato del de verdad.
mkdir -p "$SRV/Mailway/deploy"
printf '{\n  "name": "mailway",\n  "version": "8.8.8"\n}\n' > "$SRV/Mailway/package.json"
printf 'MAIL_HOSTNAME=mail.prueba.test\nMAILWAY_SECRET=secreto-de-mailway-que-no-debe-salir\n' > "$SRV/Mailway/deploy/.env"
# Otro fichero con estado, fuera de los volúmenes y de git, como el registro
# antiguo del motor: Mailway lo elimina por su fecha, así que tiene que volver igual.
REGISTRO_MW="$SRV/Mailway/deploy/.registros-motor/mailway-motor-20260101-000000.log.gz"
( umask 077; mkdir -p "$(dirname "$REGISTRO_MW")"; printf 'registro del motor\n' | gzip -c > "$REGISTRO_MW" )
touch -d '2026-01-01 00:00:00Z' "$REGISTRO_MW"
cat > "$SRV/Mailway/deploy/copias.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
case "${1:-}" in
  inventario)
    printf '{"formato":1,"producto":"mailway","version":"8.8.8","raiz":"%s","git":{"commit":null,"rama":null,"origen":null},"instalacion":"skyway","env":"%s/deploy/.env","ficheros":["%s/deploy/.env","%s/deploy/.registros-motor/mailway-motor-20260101-000000.log.gz"],"motor":{"serie":"0.16","imagen":"alpine","contenedor":"mailway-mail"},"panel":{"contenedor":"skyway-mailway-panel","volumen":null},"contenedores":["mailway-mail"],"volumenes":[{"nombre":"mailway-stalwart-data","rol":"motor-datos","descripcion":"Correo","consistencia":"parar","contenedores":["mailway-mail"]},{"nombre":"mailway-stalwart-config","rol":"motor-config","descripcion":"Arranque","consistencia":"parar","contenedores":["mailway-mail"]}],"ignorados":[{"nombre":"mailway-mail-certs","motivo":"Se regenera."}]}\n' "$RAIZ" "$RAIZ" "$RAIZ" "$RAIZ";;
  parar) docker stop mailway-mail >/dev/null; echo parar >> /tmp/copias-prueba-mailway.log;;
  arrancar) docker start mailway-mail >/dev/null; echo arrancar >> /tmp/copias-prueba-mailway.log;;
  reaplicar)
    shift
    docker start mailway-mail >/dev/null 2>&1 || docker run -d --init --name mailway-mail --label copias-prueba-real=1 -v mailway-stalwart-data:/datos -v mailway-stalwart-config:/config -v mailway-mail-certs:/certs alpine:3.22.2 sleep infinity >/dev/null
    echo "reaplicar $*" >> /tmp/copias-prueba-mailway.log;;
  almacen)
    en_marcha="$(docker inspect -f '{{.State.Running}}' mailway-mail)"
    echo "almacen $2 motor=$en_marcha" >> /tmp/copias-prueba-mailway.log
    [[ "$2" == "$(cat /tmp/copias-prueba-falla 2>/dev/null)" ]] && { echo "Error: fallo de prueba" >&2; exit 1; }
    if [[ "$2" == "$(cat /tmp/copias-prueba-cuelga 2>/dev/null)" ]]; then
      docker run --rm --init --name mailway-almacen --label copias-prueba-real=1 -v mailway-stalwart-data:/datos alpine:3.22.2 sleep 600 >/dev/null
    fi
    case "$2" in
      preparar) touch "$RAIZ/deploy/.almacen-pendiente";;
      terminar) rm -f "$RAIZ/deploy/.almacen-pendiente";;
    esac;;
esac
EOF
chmod 755 "$SRV/Mailway/deploy/copias.sh"
printf 'deploy/.env\ndeploy/.almacen-pendiente\ndeploy/.registros-motor/\n' > "$SRV/Mailway/.gitignore"
( cd "$SRV/Mailway" && git init -q -b main && git add -A && git -c user.email=p@p -c user.name=p commit -qm "Mailway de prueba" \
  && git remote add origin https://origen.invalid/Mailway.git && git update-ref refs/remotes/origin/main HEAD && git branch -q --set-upstream-to=origin/main main )
rm -f /tmp/copias-prueba-mailway.log
estado_registro_mw() { sha256sum < "$REGISTRO_MW" && stat -c '%Y %a' "$REGISTRO_MW" "$(dirname "$REGISTRO_MW")" | sed '2s/^[0-9]* //'; }
REGISTRO_MW_ANTES="$(estado_registro_mw)"
registro_mw_igual() { [[ "$(estado_registro_mw)" == "$REGISTRO_MW_ANTES" ]]; }

( cd "$SRV/Skyway" && docker compose up -d >/dev/null 2>&1 )
DATOS="$(docker volume inspect -f '{{.Mountpoint}}' skyway_skyway-data)"
python3 - "$DATOS/skyway.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1]); db.execute("create table proyectos (id text, nombre text)")
db.execute("insert into proyectos values ('prj_0000000000000001', 'Demo')"); db.commit(); db.close()
PY
mkdir -p "$DATOS/builds/dep_temporal" "$DATOS/backups"
# Una clave de cifrado del panel, como servers.key: la restauración de prueba
# comprueba que viaja en la copia.
head -c 32 /dev/urandom > "$DATOS/servers.key"
echo "clon temporal" > "$DATOS/builds/dep_temporal/fichero"
cat > "$DATOS/inventario.json" <<'EOF'
{"formato":1,"producto":"skyway","version":"9.9.9","ajustes":{"serverIp":"203.0.113.10","serverIpv6":null,"rootDomain":"prueba.test","cloudflare":false},
 "proyectos":[{"id":"prj_0000000000000001","nombre":"Demo","slug":"demo","cliente":null,"servicios":[
  {"id":"svc_00000000000000db","nombre":"Base de datos","slug":"db","tipo":"database","plantilla":"postgres","versionPlantilla":"16","detenido":false,
   "contenedores":["skyway-demo-db"],"volumenes":["skyway-demo-db-data"],
   "volcado":{"orden":"pg_dump -U skyway -d skyway --no-owner --no-acl","restaurar":"psql -U skyway -d skyway -q -v ON_ERROR_STOP=0","extension":"sql.gz"},
   "despliegue":null,"imagen":null},
  {"id":"svc_00000000000000eb","nombre":"Web","slug":"web","tipo":"git","plantilla":null,"versionPlantilla":null,"detenido":false,
   "contenedores":["skyway-demo-web"],"volumenes":["skyway-demo-web-data"],"volcado":null,
   "despliegue":{"id":"dep_00000000000000eb","imagen":"skyway/demo-web:prueba01","commit":"COMMIT_WEB"},"imagen":null,"repositorio":"Prueba/demo-web"}]},
  {"id":"prj_0000000000000002","nombre":"Mailway","slug":"mailway","cliente":null,"servicios":[
  {"id":"svc_0000000000000a11","nombre":"Panel","slug":"panel","tipo":"git","plantilla":null,"versionPlantilla":null,"detenido":false,
   "contenedores":["skyway-mailway-panel"],"volumenes":["skyway-mailway-panel-data"],"volcado":null,"despliegue":null,"imagen":null,"repositorio":"Cliente/su-web"}]}],
 "repositorios":["Prueba/herramientas","Prueba/no-responde"]}
EOF
# El código de la web, con dos commits y una etiqueta: lo que sacaría el panel.
git init -q -b main "$TMP/codigo"
( cd "$TMP/codigo" && echo uno > web.txt && git add -A && git -c user.email=p@p -c user.name=p commit -qm uno \
  && echo dos > web.txt && git -c user.email=p@p -c user.name=p commit -qam dos && git tag v1 \
  && git bundle create --quiet "$DATOS/codigo.bundle" --all )
COMMIT_WEB="$(git -C "$TMP/codigo" rev-parse HEAD)"
sed -i "s/COMMIT_WEB/$COMMIT_WEB/" "$DATOS/inventario.json"
docker run --rm -v skyway_traefik-letsencrypt:/l "$IMG_ALPINE" sh -c 'echo "{\"le\":\"certificados\"}" > /l/acme.json; chmod 600 /l/acme.json'

docker run --rm -v skyway_medicion:/m "$IMG_ALPINE" sh -c 'echo permisos > /m/medicion.db; echo recorridos > /m/recorridos.db; echo wal > /m/recorridos.db-wal'

# Proyecto «Demo»: la base y la web, como las crearía Skyway.
crear_bd() {
  docker run -d --name skyway-demo-db --label "$ETIQUETA" --label skyway.managed=true --label skyway.project=prj_0000000000000001 \
    --label skyway.service=svc_00000000000000db --network skyway-edge \
    -e POSTGRES_USER=skyway -e POSTGRES_PASSWORD=clave-bd -e POSTGRES_DB=skyway \
    -v skyway-demo-db-data:/var/lib/postgresql/data "$IMG_PG" >/dev/null
}
crear_web() {
  docker run -d --init --name skyway-demo-web --label "$ETIQUETA" --label skyway.managed=true --label skyway.project=prj_0000000000000001 \
    --label skyway.service=svc_00000000000000eb -v skyway-demo-web-data:/datos skyway/demo-web:prueba01 sleep infinity >/dev/null
}
sql() { docker exec skyway-demo-db psql -U skyway -d skyway -tAq -c "$1"; }
esperar_pg() {
  local i
  for i in $(seq 1 60); do
    if docker exec skyway-demo-db pg_isready -U skyway -d skyway -q 2>/dev/null && sleep 1 && docker exec skyway-demo-db pg_isready -U skyway -d skyway -q 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
docker tag "$IMG_ALPINE" skyway/demo-web:prueba01
crear_bd; crear_web
esperar_pg
sql "create table clientes (id serial primary key, nombre text); insert into clientes (nombre) select 'cliente ' || g from generate_series(1, 250) g;"
docker exec skyway-demo-web sh -c 'mkdir -p /datos/subidas && echo "factura original" > /datos/subidas/factura.pdf && echo "logo" > /datos/logo.png'
docker run -d --init --name mailway-mail --label "$ETIQUETA" -v mailway-stalwart-data:/datos -v mailway-stalwart-config:/config -v mailway-mail-certs:/certs "$IMG_ALPINE" sleep infinity >/dev/null
docker run -d --init --name skyway-mailway-panel --label "$ETIQUETA" --label skyway.managed=true --label skyway.project=prj_0000000000000002 \
  --label skyway.service=svc_0000000000000a11 -v skyway-mailway-panel-data:/data "$IMG_ALPINE" sleep infinity >/dev/null
docker exec skyway-mailway-panel sh -c 'echo "base del panel de mailway" > /data/mailway.db; echo clave > /data/.secret'
docker exec mailway-mail sh -c 'mkdir -p /datos/buzones && echo "correo de ana" > /datos/buzones/ana.eml; echo cert > /certs/mail.pem; chown 2000:2000 /datos; chmod 750 /datos'
docker volume create copias-prueba-suelto >/dev/null
docker run --rm -v copias-prueba-suelto:/v "$IMG_ALPINE" sh -c 'echo "dato suelto" > /v/importante.txt'

# API falsa del panel: salud, despliegues (crea los contenedores como Skyway) y rollback.
cat > "$TMP/api.py" <<'PY'
import http.server, json, subprocess, sys
LOG = sys.argv[2]
SERVICIOS = {
  'svc_00000000000000db': ['docker', 'run', '-d', '--name', 'skyway-demo-db', '--label', 'copias-prueba-real=1', '--label', 'skyway.managed=true',
    '--label', 'skyway.project=prj_0000000000000001', '--label', 'skyway.service=svc_00000000000000db', '--network', 'skyway-edge',
    '-e', 'POSTGRES_USER=skyway', '-e', 'POSTGRES_PASSWORD=clave-bd', '-e', 'POSTGRES_DB=skyway',
    '-v', 'skyway-demo-db-data:/var/lib/postgresql/data', 'postgres:16.10-alpine3.22'],
  'svc_0000000000000a11': ['docker', 'run', '-d', '--init', '--name', 'skyway-mailway-panel', '--label', 'copias-prueba-real=1', '--label', 'skyway.managed=true',
    '--label', 'skyway.project=prj_0000000000000002', '--label', 'skyway.service=svc_0000000000000a11',
    '-v', 'skyway-mailway-panel-data:/data', 'alpine:3.22.2', 'sleep', 'infinity'],
}
WEB = ['docker', 'run', '-d', '--init', '--name', 'skyway-demo-web', '--label', 'copias-prueba-real=1', '--label', 'skyway.managed=true',
  '--label', 'skyway.project=prj_0000000000000001', '--label', 'skyway.service=svc_00000000000000eb',
  '-v', 'skyway-demo-web-data:/datos', 'skyway/demo-web:prueba01', 'sleep', 'infinity']
ESTADOS = {}
class H(http.server.BaseHTTPRequestHandler):
  def log_message(self, *a): pass
  def responder(self, codigo, cuerpo):
    datos = json.dumps(cuerpo).encode()
    self.send_response(codigo); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(datos)
  def do_GET(self):
    if self.path.split('?')[0] == '/api/health': return self.responder(200, {'ok': True, 'version': '9.9.9', 'instancia': 'este'})
    if self.path.startswith('/api/deployments/'):
      return self.responder(200, {'deployment': {'status': ESTADOS.get(self.path.split('/')[3], 'failed')}})
    self.responder(404, {'error': 'no'})
  def do_POST(self):
    n = int(self.headers.get('Content-Length') or 0); self.rfile.read(n)
    with open(LOG, 'a') as f: f.write(self.path + ' ' + (self.headers.get('Authorization') or '') + '\n')
    partes = self.path.split('/')
    def lanzar(orden, dep):
      subprocess.run(['docker', 'rm', '-f', orden[4]], capture_output=True)
      r = subprocess.run(orden, capture_output=True)
      ESTADOS[dep] = 'success' if r.returncode == 0 else 'failed'
      return self.responder(202, {'deployment': {'id': dep}})
    if len(partes) == 5 and partes[2] == 'services' and partes[4] == 'deploy' and partes[3] in SERVICIOS:
      return lanzar(SERVICIOS[partes[3]], 'dep_' + partes[3][-6:])
    if len(partes) == 5 and partes[2] == 'deployments' and partes[4] == 'rollback' and partes[3] == 'dep_00000000000000eb':
      if subprocess.run(['docker', 'image', 'inspect', 'skyway/demo-web:prueba01'], capture_output=True).returncode != 0:
        return self.responder(409, {'error': 'image_purged'})
      return lanzar(WEB, 'dep_rollback_web')
    self.responder(404, {'error': 'no'})
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
python3 "$TMP/api.py" "$PUERTO_API" "$TMP/api.log" &
PID_API=$!
bien "Servidor de prueba preparado (Skyway, proyecto Demo con PostgreSQL y web, Mailway, volumen suelto)"

COPIAS="$SRV/Skyway/scripts/copias/copias.sh"
cuenta_clientes() { sql 'select count(*) from clientes' 2>/dev/null || echo error; }
leer_vol() { docker run --rm -v "$1:/v:ro" "$IMG_ALPINE" cat "/v/$2" 2>/dev/null || echo '(no existe)'; }
todos_en_marcha() {
  local c
  for c in skyway skyway-traefik skyway-demo-db skyway-demo-web skyway-mailway-panel mailway-mail; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" == true ]] || return 1
    if ( source "$DIR/reanudar.sh"; sigue_suspendido pausa "$c" ); then return 1; fi
  done
}

seccion "Copia completa"
inicio_mail="$(docker inspect -f '{{.State.StartedAt}}' mailway-mail)"
bash "$COPIAS" copia --motivo manual > "$TMP/copia1.log" 2>&1 || { cat "$TMP/copia1.log"; mal "La copia ha fallado"; }
LISTA="$(bash "$COPIAS" lista --json 2>/dev/null)"
comprobar "Una copia en la lista" test "$(jq 'length' <<< "$LISTA")" = 1
ID1="$(jq -r '.[0].id' <<< "$LISTA")"
MAN="$COPIAS_ESTADO_DIR/ejecuciones/$ID1.json"
comprobar "El manifiesto tiene configuración, código, volúmenes, volcado e imagen" \
  jq -e '[.elementos[] | select(.estado == "ok") | .tipo] | (index("config") and index("codigo") and index("volumen") and index("volcado") and index("imagen"))' "$MAN"
for v in skyway_skyway-data skyway_medicion skyway_traefik-letsencrypt skyway-demo-db-data skyway-demo-web-data mailway-stalwart-data copias-prueba-suelto; do
  comprobar "Volumen $v copiado" jq -e --arg v "$v" 'any(.elementos[]; .tipo == "volumen" and .nombre == $v and .estado == "ok")' "$MAN"
done
comprobar "El volumen del panel de Mailway va con el correo" jq -e 'any(.elementos[]; .tipo == "volumen" and .nombre == "skyway-mailway-panel-data" and .origen == "mailway")' "$MAN"
comprobar "El volumen ignorado por Mailway no se copia" jq -e 'all(.elementos[]; .nombre != "mailway-mail-certs")' "$MAN"
comprobar "La caché de restic no se copia" jq -e 'all(.elementos[]; .nombre != "copias-prueba-cache")' "$MAN"
comprobar "El volumen suelto se avisa como sin regla" jq -e 'any(.avisos[]; contains("copias-prueba-suelto"))' "$MAN"
comprobar "Los volúmenes con servicios en marcha van en dos pasadas" jq -e '[.elementos[] | select(.tipo == "volumen" and .nombre == "skyway-demo-db-data") | .pasadas] == [2]' "$MAN"
comprobar "Ningún contenedor se queda en pausa ni parado" todos_en_marcha
comprobar "El motor de correo se ha parado y vuelto a arrancar" test "$(docker inspect -f '{{.State.StartedAt}}' mailway-mail)" != "$inicio_mail"
comprobar "El panel ve el estado de la copia" jq -e --arg id "$ID1" '.ultima.id == $id and .ultima.resultado == "con-avisos"' "$DATOS/copias/estado.json"
comprobar "El panel ve la lista de copias" jq -e --arg id "$ID1" '.ejecuciones[0].id == $id and (.ejecuciones[0].proyectos[0].slug == "demo")' "$DATOS/copias/ejecuciones.json"
comprobar "El código de la web va en la copia, con su proyecto, y el añadido por la administración, sin él" jq -e --arg p prj_0000000000000001 \
  '[.elementos[] | select(.tipo == "repositorio" and .estado == "ok") | [.ruta, .proyecto]] == [["/repositorios/Prueba/demo-web.bundle", $p], ["/repositorios/Prueba/herramientas.bundle", null]]' "$MAN"
comprobar "El que no se guarda a propósito se dice, sin aviso" jq -e '
  any(.elementos[]; .repositorio == "Cliente/su-web" and .estado == "omitido" and (.detalle | contains("no se guarda"))) and all(.avisos[]; contains("Cliente/su-web") | not)' "$MAN"
comprobar "El que se corta a medias no se guarda, avisa y no estropea la copia" jq -e '
  any(.elementos[]; .repositorio == "Prueba/no-responde" and .estado == "fallido" and .snapshot == null) and any(.avisos[]; contains("Prueba/no-responde: No se ha podido descargar"))' "$MAN"
bash "$COPIAS" extraer "$TMP/extraido" --ejecucion "$ID1" --elemento /repositorios/Prueba/demo-web > "$TMP/extraer3.log" 2>&1 || { cat "$TMP/extraer3.log"; mal "extraer ha fallado"; }
git clone -q "$TMP/extraido/repositorios/Prueba/demo-web.bundle" "$TMP/codigo-recuperado" 2>/dev/null || true
comprobar "El código sale de la copia con su historia y sus etiquetas" \
  test "$(git -C "$TMP/codigo-recuperado" log --format=%s 2>/dev/null | paste -sd ' ' -) $(git -C "$TMP/codigo-recuperado" rev-parse 'v1^{commit}' 2>/dev/null)" = "dos uno $COMMIT_WEB"
comprobar "Ningún secreto en el manifiesto" bash -c "! grep -q 'secreto-de-mailway-que-no-debe-salir' '$MAN'"
bash "$COPIAS" extraer "$TMP/extraido" --ejecucion "$ID1" --elemento /volumenes/skyway_skyway-data > "$TMP/extraer1.log" 2>&1 || { cat "$TMP/extraer1.log"; mal "extraer ha fallado"; }
comprobar "Las carpetas temporales del panel (builds) no se copian" test ! -e "$TMP/extraido/volumenes/skyway_skyway-data/builds"
comprobar "La base del panel sí" test -s "$TMP/extraido/volumenes/skyway_skyway-data/skyway.db"
bash "$COPIAS" extraer "$TMP/extraido" --ejecucion "$ID1" --elemento /volumenes/skyway_medicion > "$TMP/extraer-med.log" 2>&1 || { cat "$TMP/extraer-med.log"; mal "extraer ha fallado"; }
comprobar "De la analítica van los permisos y los totales, nunca los recorridos" test "$(ls "$TMP/extraido/volumenes/skyway_medicion")" = medicion.db
bash "$COPIAS" extraer "$TMP/extraido" --ejecucion "$ID1" --elemento /elementos/config > "$TMP/extraer2.log" 2>&1 || { cat "$TMP/extraer2.log"; mal "extraer ha fallado"; }
comprobar "La configuración lleva el .env de Mailway" grep -q 'MAILWAY_SECRET=secreto-de-mailway' "$TMP/extraido/elementos/config/mailway/.env"

seccion "Datos estropeados y restauración de un proyecto"
sql "delete from clientes where id > 10; insert into clientes (nombre) values ('basura');" || mal "No se ha podido estropear la base"
docker exec skyway-demo-web sh -c 'rm /datos/subidas/factura.pdf; echo "virus" > /datos/malo.php'
bash "$COPIAS" restaurar proyecto demo --ejecucion "$ID1" -y > "$TMP/r1.log" 2>&1 || { cat "$TMP/r1.log"; mal "restaurar proyecto ha fallado"; }
esperar_pg || true
comprobar "La base vuelve a tener 250 clientes" test "$(cuenta_clientes)" = 250
comprobar "La factura borrada vuelve" test "$(leer_vol skyway-demo-web-data subidas/factura.pdf)" = "factura original"
comprobar "Lo que no estaba en la copia desaparece" test "$(leer_vol skyway-demo-web-data malo.php)" = '(no existe)'
comprobar "Los servicios del proyecto vuelven a estar en marcha" todos_en_marcha

seccion "Restaurar una base desde su volcado SQL"
sql "drop table clientes;" || mal "No se ha podido borrar la tabla"
bash "$COPIAS" restaurar servicio demo/db --ejecucion "$ID1" --volcados -y > "$TMP/r2.log" 2>&1 || { cat "$TMP/r2.log"; mal "restaurar servicio --volcados ha fallado"; }
esperar_pg || true
comprobar "La base vuelve desde el volcado con 250 clientes" test "$(cuenta_clientes)" = 250
comprobar "Todo sigue en marcha" todos_en_marcha

seccion "Restaurar solo el correo y un volumen suelto"
bash "$COPIAS" copia --alcance correo --simular > "$TMP/plan-correo.json" 2>/dev/null || mal "copia --simular ha fallado"
comprobar "Una copia solo del correo lleva el motor y el panel de Mailway, y nada de la web" \
  jq -se '(map(.nombre) | index("mailway-stalwart-data") and index("skyway-mailway-panel-data")) and (map(.nombre) | index("skyway-demo-web-data") | not)' "$TMP/plan-correo.json" >/dev/null
docker exec mailway-mail sh -c 'echo "borrado" > /datos/buzones/ana.eml'
docker run --rm -v copias-prueba-suelto:/v "$IMG_ALPINE" sh -c 'rm /v/importante.txt'
docker exec skyway-mailway-panel sh -c 'echo "estropeado" > /data/mailway.db'
rm -rf "$(dirname "$REGISTRO_MW")"
bash "$COPIAS" restaurar correo --ejecucion "$ID1" -y > "$TMP/r3.log" 2>&1 || { cat "$TMP/r3.log"; mal "restaurar correo ha fallado"; }
comprobar "El correo de Ana vuelve" test "$(leer_vol mailway-stalwart-data buzones/ana.eml)" = "correo de ana"
comprobar "El panel de Mailway vuelve" test "$(leer_vol skyway-mailway-panel-data mailway.db)" = "base del panel de mailway"
comprobar "Los demás ficheros con estado de Mailway vuelven igual" registro_mw_igual
comprobar "Mailway se ha parado y arrancado con su copias.sh" grep -q '^arrancar' /tmp/copias-prueba-mailway.log
bash "$COPIAS" restaurar volumen copias-prueba-suelto --ejecucion "$ID1" -y > "$TMP/r4.log" 2>&1 || { cat "$TMP/r4.log"; mal "restaurar volumen ha fallado"; }
comprobar "El volumen suelto vuelve" test "$(leer_vol copias-prueba-suelto importante.txt)" = "dato suelto"

seccion "Supresiones posteriores a la copia que se restaura (RGPD 2)"
supresiones_panel() {
  python3 - "$DATOS/skyway.db" "$@" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("create table if not exists supresiones (id text primary key, workspace_id text not null, estado text not null, contacto text, nombre text, created_at integer not null)")
accion, ids = sys.argv[2], sys.argv[3:]
for i in ids:
  if accion == 'poner': db.execute("insert into supresiones values (?, 'wsp_' || ?, 'hecha', 'persona@cliente.test', 'Cliente', 1)", (i, i))
  else: db.execute("delete from supresiones where id = ?", (i,))
db.commit(); db.close()
PY
}
tabla_supresiones() { python3 -c 'import sqlite3, sys; print(len(sqlite3.connect(sys.argv[1]).execute("select name from sqlite_master where name = ?", ("supresiones",)).fetchall()))' "$DATOS/skyway.db"; }
supresiones_panel poner sup_reciente
bash "$COPIAS" copia --motivo manual > "$TMP/copia-supr.log" 2>&1 || { cat "$TMP/copia-supr.log"; mal "La copia con una supresión ha fallado"; }
# Hoy la base tiene otra supresión, y ya no la de la copia reciente: así se ve que esa sale de la copia.
supresiones_panel quitar sup_reciente
supresiones_panel poner sup_actual
bash "$COPIAS" restaurar skyway --ejecucion "$ID1" -y > "$TMP/r-supr.log" 2>&1 || { cat "$TMP/r-supr.log"; mal "restaurar skyway ha fallado"; }
comprobar "La base del panel vuelve a la copia anterior, sin supresiones" test "$(tabla_supresiones)" = 0
comprobar "Las supresiones de la base actual y de la copia más reciente quedan para volver a aplicarse" \
  bash -c "docker run --rm -v skyway_skyway-data:/v:ro '$IMG_ALPINE' cat /v/supresiones-tras-restaurar.json | jq -e 'map(.id) | sort == [\"sup_actual\", \"sup_reciente\"]'"
comprobar "sin el contacto ni el nombre" \
  bash -c "! docker run --rm -v skyway_skyway-data:/v:ro '$IMG_ALPINE' cat /v/supresiones-tras-restaurar.json | grep -q -e persona@cliente.test -e '\"nombre\"'"
comprobar "y sin temporales en el volumen" test "$(leer_vol skyway_skyway-data .supresiones.tmp)" = '(no existe)'
comprobar "y lo dice" grep -q '2 supresiones de datos se vuelven a aplicar' "$TMP/r-supr.log"
comprobar "y el panel vuelve a estar en marcha" todos_en_marcha
docker run --rm -v skyway_skyway-data:/v "$IMG_ALPINE" rm -f /v/supresiones-tras-restaurar.json

seccion "Copias de cada hora: Skyway y el correo"
ULTIMA_ANTES="$(jq -c '[.ultima.id, .ultimaCorrecta.id]' "$COPIAS_ESTADO_DIR/estado.json")"
N_ANTES="$(bash "$COPIAS" lista --json | jq 'length')"
mkdir -p "$DATOS/documentos"; echo cifrado > "$DATOS/documentos/doc_a-original.enc"; echo local > "$DATOS/backups/copia-local.sql.gz"
docker exec mailway-mail sh -c 'echo inmutable > /datos/000001.sst; echo escritura > /datos/000002.log; chown 1234:4321 /datos/000001.sst'
sin_parar() { docker inspect -f '{{.State.StartedAt}}' skyway skyway-traefik mailway-mail; ! correo_en_pausa || echo 'en pausa'; }
# Las copias congelan el grupo del contenedor: Docker no lo ve en pausa.
correo_en_pausa() { ( source "$DIR/reanudar.sh"; sigue_suspendido pausa mailway-mail ); }
inicio_web="$(sin_parar)"
bash "$COPIAS" horaria --auto > "$TMP/horaria.log" 2>&1 || { cat "$TMP/horaria.log"; mal "La copia de cada hora ha fallado"; }
ID_H="$(jq -r '.ultimaHoraria.id' "$DATOS/copias/estado.json")"
MAN_H="$COPIAS_ESTADO_DIR/ejecuciones/$ID_H.json"
comprobar "La copia de cada hora termina bien y el panel la ve" jq -e '.ultimaHoraria.resultado == "correcta" and .enCurso == null' "$DATOS/copias/estado.json"
comprobar "sin cambiar cuál es la última copia completa" test "$(jq -c '[.ultima.id, .ultimaCorrecta.id]' "$DATOS/copias/estado.json")" = "$ULTIMA_ANTES"
comprobar "Lleva solo la configuración, los datos del panel y los certificados (sin la analítica de las webs)" \
  jq -e '.motivo == "horaria" and ([.elementos[] | .tipo + ":" + (.rol // "")] | sort) == ["codigo:", "config:", "volumen:certificados", "volumen:datos-skyway"]' "$MAN_H"
ID_HC="$(jq -r '.ultimaHorariaCorreo.id' "$DATOS/copias/estado.json")"
comprobar "La del correo va aparte, y dice cuánto ha estado en pausa" \
  jq -e --arg h "$ID_H" '.ultimaHorariaCorreo | .resultado == "correcta" and .id != $h and (.detalle | test("con el correo [0-9]+,[0-9] s en pausa"))' "$DATOS/copias/estado.json"
comprobar "Lleva los volúmenes del motor y del panel de Mailway, la configuración y el código" \
  jq -e '.alcance == "correo" and .motivo == "horaria" and ([.elementos[] | .tipo + ":" + (.rol // "")] | sort) == ["codigo:", "config:", "volumen:motor-config", "volumen:motor-datos", "volumen:panel"]' "$COPIAS_ESTADO_DIR/ejecuciones/$ID_HC.json"
comprobar "Nada se reinicia ni queda en pausa" test "$(sin_parar)" = "$inicio_web"
sin_fotos() { ! compgen -G "$(dirname "$(docker volume inspect -f '{{.Mountpoint}}' mailway-stalwart-data)")/.foto*" >/dev/null; }
comprobar "y no queda ninguna foto en el disco" sin_fotos
docker exec mailway-mail sh -c 'echo posterior > /datos/000002.log; rm /datos/000001.sst; echo sobra > /datos/000003.sst'
bash "$COPIAS" restaurar correo -y > "$TMP/r-horaria-correo.log" 2>&1 || { cat "$TMP/r-horaria-correo.log"; mal "restaurar correo desde la copia de cada hora ha fallado"; }
comprobar "«restaurar correo» usa la de cada hora" grep -q "$ID_HC" "$TMP/r-horaria-correo.log"
comprobar "y el almacén vuelve al momento de la foto" test "$(leer_vol mailway-stalwart-data 000001.sst) $(leer_vol mailway-stalwart-data 000002.log) $(leer_vol mailway-stalwart-data 000003.sst)" = 'inmutable escritura (no existe)'
comprobar "con sus dueños" test "$(docker run --rm -v mailway-stalwart-data:/v:ro "$IMG_ALPINE" stat -c %u:%g /v/000001.sst)" = 1234:4321
docker exec mailway-mail rm -f /datos/000001.sst /datos/000002.log
# Un fallo con el correo en pausa (disco lleno, por ejemplo) no puede dejarlo parado.
mkdir -p "$TMP/bin-cp"; printf '#!/bin/sh\necho "No queda espacio" >&2; exit 1\n' > "$TMP/bin-cp/xargs"; chmod 755 "$TMP/bin-cp/xargs"
inicio_web="$(sin_parar)"
PATH="$TMP/bin-cp:$PATH" bash "$COPIAS" horaria --auto > "$TMP/horaria-falla.log" 2>&1 && mal "Si la foto falla, la copia del correo no falla" || bien "Si la foto falla, la copia del correo falla"
comprobar "sin dejar nada en pausa" test "$(sin_parar)" = "$inicio_web"
comprobar "ni restos en el disco" sin_fotos
comprobar "la de Skyway se hace igual" jq -e --arg h "$ID_H" '.ultimaHoraria | .resultado == "correcta" and .id != $h' "$DATOS/copias/estado.json"
comprobar "y el panel dice por qué" jq -e '.ultimaHorariaCorreo | .resultado == "fallida" and .fallosSeguidos == 1 and (.detalle | contains("No queda espacio"))' "$DATOS/copias/estado.json"
# Si muere de golpe (kill -9) no hay limpieza que valga: lo reanuda la orden que systemd ejecuta después.
matar_en_pausa() {
  local pid i
  PATH="$TMP/bin-cp:$PATH" setsid bash "$COPIAS" horaria --auto > "$TMP/horaria-muerta.log" 2>&1 & pid=$!
  for ((i = 0; i < 90; i++)); do if correo_en_pausa; then break; fi; sleep 1; done
  kill -KILL -- "-$pid"; wait "$pid" 2>/dev/null || true
}
printf '#!/bin/sh\nexec sleep 120\n' > "$TMP/bin-cp/xargs"
matar_en_pausa
comprobar "Si la copia muere de golpe con el correo en pausa, así se queda" correo_en_pausa
bash "$COPIAS" reanudar --auto > "$TMP/reanudar.log" 2>&1 || { cat "$TMP/reanudar.log"; mal "«reanudar» ha fallado"; }
comprobar "y se reanuda al acabar, sin reiniciarse" test "$(sin_parar)" = "$inicio_web"
comprobar "con un aviso por el panel" grep -q 'Una copia se cortó y dejó servicios en pausa' "$DATOS/avisos.log"
comprobar "Sin nada pendiente, no hace nada" test -z "$(bash "$COPIAS" reanudar --auto 2>&1)"
matar_en_pausa
rm "$TMP/bin-cp/xargs"
bash "$COPIAS" horaria --auto > "$TMP/horaria-tras-muerta.log" 2>&1 || { cat "$TMP/horaria-tras-muerta.log"; mal "La copia siguiente a una cortada ha fallado"; }
comprobar "Sin esa orden, lo reanuda la copia siguiente" test "$(sin_parar)" = "$inicio_web"
comprobar "que termina bien y no deja restos" bash -c "jq -e '.ultimaHorariaCorreo.resultado == \"correcta\"' '$DATOS/copias/estado.json' && ! test -e '$COPIAS_ESTADO_DIR/suspendidos'"
comprobar "ni la foto de la cortada" sin_fotos
ID_H="$(jq -r '.ultimaHoraria.id' "$DATOS/copias/estado.json")"
python3 -c 'import sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.execute("delete from proyectos"); db.commit()' "$DATOS/skyway.db"
docker run --rm -v skyway_skyway-data:/v "$IMG_ALPINE" sh -c 'rm /v/documentos/doc_a-original.enc; echo sobra > /v/sobra.txt; echo viejo > /v/skyway.db-wal'
bash "$COPIAS" restaurar skyway -y > "$TMP/r-horaria.log" 2>&1 || { cat "$TMP/r-horaria.log"; mal "restaurar skyway desde la copia de cada hora ha fallado"; }
comprobar "«restaurar skyway» usa la más reciente, que es la de cada hora" grep -q "$ID_H" "$TMP/r-horaria.log"
comprobar "La base vuelve" test "$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("select count(*) from proyectos").fetchone()[0])' "$DATOS/skyway.db")" = 1
comprobar "Los documentos vuelven" test "$(leer_vol skyway_skyway-data documentos/doc_a-original.enc)" = cifrado
comprobar "Lo que sobraba desaparece" test "$(leer_vol skyway_skyway-data sobra.txt)" = '(no existe)'
comprobar "y las copias locales, que esta copia no lleva, se conservan" test "$(leer_vol skyway_skyway-data backups/copia-local.sql.gz)" = local
docker run --rm -v skyway_skyway-data:/v "$IMG_ALPINE" rm -f /v/backups/copia-local.sql.gz /v/supresiones-tras-restaurar.json
( exec 7>>"$COPIAS_ESTADO_DIR/cerrojo"; flock 7; bash "$COPIAS" horaria --auto > "$TMP/horaria-ocupada.log" 2>&1 7>&- ) && bien "Con otra operación en curso, se omite sin fallar" || mal "Con otra operación en curso, la de cada hora falla"
comprobar "Solo hay siete copias más en la lista (cinco de Skyway y dos del correo)" test "$(bash "$COPIAS" lista --json | jq 'length')" = $((N_ANTES + 7))
comprobar "Un kit no sale de una copia de cada hora" bash -c "bash '$COPIAS' kit skyway --destino '$TMP/kit-h' >/dev/null 2>&1; ls '$TMP/kit-h' | grep '^kit-' | grep -qv '$ID_H'"
comprobar "ni pidiéndola por su identificador, como hace el panel" bash -c "! bash '$COPIAS' kit skyway --ejecucion '$ID_H' --destino '$TMP/kit-h2' > '$TMP/kit-h2.log' 2>&1 && grep -q 'de las de cada hora' '$TMP/kit-h2.log' && ! ls '$TMP/kit-h2' 2>/dev/null | grep -q '^kit-'"

seccion "Dos servidores con la misma base: solo copia el que está en uso"
cuantas() { bash "$COPIAS" lista --json | jq 'length'; }
N_ANTES="$(cuantas)"
docker run --rm -v skyway_skyway-data:/v "$IMG_ALPINE" sh -c 'echo "{}" > /v/en-espera.json'
bash "$COPIAS" horaria --auto > "$TMP/espera.log" 2>&1 && bash "$COPIAS" copia --auto --motivo programada >> "$TMP/espera.log" 2>&1 \
  && bien "En espera, las copias programadas se omiten sin fallar" || { cat "$TMP/espera.log"; mal "En espera, una copia programada falla"; }
comprobar "y dicen por qué" test "$(grep -c 'está en espera: no se hacen copias' "$TMP/espera.log")" = 2
comprobar "El panel lo muestra, y no como un fallo" jq -e '(.sinCopias.motivo | contains("está en espera")) and .ultima.resultado != "fallida"' "$DATOS/copias/estado.json"
comprobar "Pedida a mano, falla y lo dice" bash -c "! bash '$COPIAS' copia > '$TMP/espera-mano.log' 2>&1 && grep -q 'está en espera' '$TMP/espera-mano.log'"
bash "$COPIAS" copia --simular --motivo mudanza > "$TMP/plan-mudanza.log" 2>/dev/null || true
comprobar "La de una mudanza sí se puede hacer" grep -q datos-skyway "$TMP/plan-mudanza.log"
comprobar "y no espera a GitHub: va sin el código de las webs" bash -c "! grep -q '\"tipo\":\"repositorio\"' '$TMP/plan-mudanza.log'"
docker run --rm -v skyway_skyway-data:/v "$IMG_ALPINE" rm /v/en-espera.json
# El nombre público del panel (SKYWAY_DOMAIN) lo contesta un doble.
mkdir -p "$TMP/bin-curl"
cat > "$TMP/bin-curl/curl" <<CURL
#!/usr/bin/env bash
if [[ " \$* " == *' https://panel.prueba.test/api/health?t='* ]]; then printf '{"ok":true,"instancia":"%s"}' "\$QUIEN_CONTESTA"; exit 0; fi
exec $(command -v curl) "\$@"
CURL
chmod 755 "$TMP/bin-curl/curl"
programada_si_contesta() { QUIEN_CONTESTA="$1" COPIAS_ESPERA_INSTANCIA=0 PATH="$TMP/bin-curl:$PATH" bash "$COPIAS" copia --simular --auto --motivo programada 2> "$TMP/otro.log"; }
comprobar "Si otro servidor contesta en el nombre del panel, no se copia" test -z "$(programada_si_contesta otro)"
comprobar "y dice por qué" grep -q 'Otro servidor atiende ya el nombre de este panel' "$TMP/otro.log"
comprobar "Si contesta este mismo, se copia" grep datos-skyway <<< "$(programada_si_contesta este)"
comprobar "y el aviso del panel desaparece" jq -e '.sinCopias == null and .ultima.resultado != "fallida"' "$DATOS/copias/estado.json"
comprobar "Ninguna copia nueva" test "$(cuantas)" = "$N_ANTES"

seccion "Kit para guardar en local"
bash "$COPIAS" kit todo --ejecucion "$ID1" > "$TMP/kit.log" 2>&1 || { cat "$TMP/kit.log"; mal "El kit ha fallado"; }
ZIP="$(ls "$DATOS"/copias/kits/kit-*.zip 2>/dev/null | head -n 1)"
comprobar "El kit está donde lo descarga el panel" test -s "$ZIP"
comprobar "kit.json dice que está listo" jq -e '.estado == "listo" and (.fichero | startswith("kit-"))' "$DATOS/copias/kit.json"
mkdir -p "$TMP/local" && { [[ -n "$ZIP" ]] && unzip -q "$ZIP" -d "$TMP/local" || true; }
KITDIR="$(find "$TMP/local" -maxdepth 1 -mindepth 1 -type d | head -n 1)"
KITDIR="${KITDIR:-$TMP/local/sin-kit}"
comprobar "El kit trae LEEME, descodificadores, restaurar.sh y restic" \
  test -f "$KITDIR/LEEME.txt" -a -f "$KITDIR/descodificar.sh" -a -f "$KITDIR/descodificar.bat" -a -f "$KITDIR/restaurar.sh" -a -x "$KITDIR/bin/restic-linux-amd64"
comprobar "El LEEME lleva la fecha de la copia" grep -q "$ID1" "$KITDIR/LEEME.txt"
( cd "$KITDIR" && printf 'contrasena-de-prueba-larga-123\n' | bash descodificar.sh -y > "$TMP/descodificar.log" 2>&1 ) || { cat "$TMP/descodificar.log"; mal "descodificar.sh ha fallado"; }
comprobar "Descodificado: la factura de la web" grep -q 'factura original' "$KITDIR/descodificado/volumenes/skyway-demo-web-data/subidas/factura.pdf"
comprobar "Descodificado: el volcado SQL de la base" bash -c "gunzip -c '$KITDIR/descodificado/volcados/svc_00000000000000db/volcado.sql.gz' | grep -q 'cliente 250'"
comprobar "Descodificado: el correo" grep -q 'correo de ana' "$KITDIR/descodificado/volumenes/mailway-stalwart-data/buzones/ana.eml"
( cd "$KITDIR" && printf 'contrasena-mala\n' | bash descodificar.sh -y > "$TMP/descodificar-mal.log" 2>&1 ) && mal "Con una contraseña mala, descodificar.sh no falla" || bien "Con una contraseña mala, descodificar.sh falla"

seccion "Petición del panel, panel parado y retención"
docker stop skyway >/dev/null || true
bash "$COPIAS" copia > "$TMP/copia-sin-panel.log" 2>&1 || { cat "$TMP/copia-sin-panel.log"; mal "La copia con el panel parado ha fallado"; }
docker start skyway >/dev/null || true
comprobar "Con el panel parado, la copia usa lo que ve en Docker y avisa" grep -q 'deducidos de Docker' "$TMP/copia-sin-panel.log"
printf '{"formato":1,"accion":"copia","solicitadoPor":"admin@prueba.test","fecha":"2026-10-13T10:00:00Z"}\n' > "$DATOS/copias/peticiones/1760349600000-ab12.json"
bash "$COPIAS" atender > "$TMP/atender.log" 2>&1 || { cat "$TMP/atender.log"; mal "atender ha fallado"; }
comprobar "La petición del panel se atiende y se borra" jq -e '.ultimaPeticion.resultado == "correcta" and .ultimaPeticion.accion == "copia"' "$DATOS/copias/estado.json"
comprobar "No quedan peticiones" test -z "$(ls -A "$DATOS/copias/peticiones")"
printf '{"formato":1,"accion":"ensayo","proyecto":"prj_0000000000000001","solicitadoPor":"admin@prueba.test","fecha":"2026-10-13T10:05:00Z"}\n' > "$DATOS/copias/peticiones/1760349900000-ab13.json"
bash "$COPIAS" atender > "$TMP/atender-ensayo.log" 2>&1 || { cat "$TMP/atender-ensayo.log"; mal "atender ha fallado con el ensayo"; }
comprobar "Ensayo pedido desde el panel: la base del proyecto se carga desde la copia" \
  jq -e '.ultimaPeticion.resultado == "correcta" and .ultimoEnsayo.resultado == "correcta" and (.ultimoEnsayo.detalle | contains("(tablas: 1; filas: 250)"))' "$DATOS/copias/estado.json"
comprobar "y no deja contenedores ni ficheros" bash -c "test -z \"\$(docker ps -aq --filter label=skyway.ensayo=1)\" && test -z \"\$(ls '$COPIAS_ESTADO_DIR/trabajo' | grep '^ensayo')\""
comprobar "y la base en marcha sigue igual" todos_en_marcha
docker stop copias-prueba-s3 >/dev/null
inicio_s=$SECONDS
COPIAS_PAUSA_CONEXION=1 bash "$COPIAS" copia --auto > "$TMP/copia-sin-s3.log" 2>&1 && mal "Con el S3 caído, la copia no falla" || bien "Con el S3 caído, la copia falla"
comprobar "y falla enseguida, sin esperar a los reintentos de restic" test $((SECONDS - inicio_s)) -lt 120
comprobar "con un motivo claro" grep -q 'No se puede conectar con' "$TMP/copia-sin-s3.log"
comprobar "y queda como fallida en lo que ve el panel" jq -e '.ultima.resultado == "fallida" and (.ultima.detalle | contains("No se puede conectar"))' "$DATOS/copias/estado.json"
comprobar "y avisa por los canales del panel" grep -q 'Copias externas' "$DATOS/avisos.log"
docker start copias-prueba-s3 >/dev/null
for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$PUERTO_S3" && break; sleep 1; done
comprobar "Hay 11 copias antes de la retención" test "$(bash "$COPIAS" lista --json | jq 'length')" = 11
bash "$COPIAS" mantenimiento > "$TMP/mant.log" 2>&1 || { cat "$TMP/mant.log"; mal "El mantenimiento ha fallado"; }
comprobar "La retención (1 diaria) deja la última copia completa del día y las de cada hora" test "$(bash "$COPIAS" lista --json | jq -c 'map(.motivo == "horaria") | [length, (map(select(.)) | length)]')" = '[8,7]'
bash "$COPIAS" comprobar > "$TMP/comprobar.log" 2>&1 && bien "El repositorio pasa la comprobación" || { cat "$TMP/comprobar.log"; mal "comprobar ha fallado"; }
rm -f "$COPIAS_ESTADO_DIR/ultima-prueba-restauracion"
bash "$COPIAS" copia --motivo programada --auto > "$TMP/programada.log" 2>&1 || { cat "$TMP/programada.log"; mal "La copia programada ha fallado"; }
comprobar "La copia programada hace la restauración de prueba mensual" test -s "$COPIAS_ESTADO_DIR/ultima-prueba-restauracion"
comprobar "y el panel la ve, correcta" jq -e '.ultimaPruebaRestauracion.resultado == "correcta"' "$DATOS/copias/estado.json"
comprobar "y ha leído entera la base del proyecto" jq -e '.ultimaPruebaRestauracion.detalle | contains("Bases de los proyectos leídas enteras: 1.")' "$DATOS/copias/estado.json"
comprobar "y comprueba que las claves de cifrado de Skyway y Mailway van en la copia" \
  jq -e '.ultimaPruebaRestauracion.detalle | contains("Claves de Skyway en la copia: 1") and contains("Claves de Mailway en la copia: 1")' "$DATOS/copias/estado.json"
comprobar "y aplica la retención: queda solo la última completa" test "$(bash "$COPIAS" lista --json | jq 'map(select(.motivo != "horaria")) | length')" = 1

seccion "Borrado completo del correo eliminado"
MWLOG=/tmp/copias-prueba-mailway.log
sin_almacen() { ! grep -q '^almacen' "$MWLOG" 2>/dev/null; }
rm -f "$MWLOG" /tmp/copias-prueba-falla
bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado0.log" 2>&1 || { cat "$TMP/borrado0.log"; mal "La copia programada ha fallado"; }
comprobar "Apagado de fábrica: no se pide nada a Mailway" sin_almacen
bash "$COPIAS" borrado-correo on > "$TMP/borrado-on.log" 2>&1 || { cat "$TMP/borrado-on.log"; mal "borrado-correo on ha fallado"; }
comprobar "El panel ve que está activado" jq -e '.borradoCorreo == true' "$DATOS/copias/estado.json"
bash "$COPIAS" copia --motivo manual > "$TMP/borrado1.log" 2>&1 || { cat "$TMP/borrado1.log"; mal "La copia manual ha fallado"; }
comprobar "Una copia manual no lo pide" sin_almacen
bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado2.log" 2>&1 || { cat "$TMP/borrado2.log"; mal "La copia programada ha fallado"; }
comprobar "La programada: preparar en marcha, rehacer parado y terminar en marcha" \
  test "$(grep '^almacen' "$MWLOG" | tr '\n' ',')" = "almacen preparar motor=true,almacen rehacer motor=false,almacen terminar motor=true,"
rm -f "$MWLOG"; echo rehacer > /tmp/copias-prueba-falla
bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado3.log" 2>&1 || { cat "$TMP/borrado3.log"; mal "Un fallo del borrado no debía hacer fallar la copia"; }
comprobar "Si rehacer falla, el motor arranca y se cierra con terminar" \
  test "$(grep '^almacen' "$MWLOG" | tail -n 1)" = "almacen terminar motor=true"
comprobar "Y la copia sigue siendo correcta, con su aviso" bash -c "jq -e '.ultima.resultado != \"fallida\"' '$DATOS/copias/estado.json' && grep -q 'no ha terminado' '$TMP/borrado3.log'"
rm -f "$MWLOG"; echo preparar > /tmp/copias-prueba-falla
bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado4.log" 2>&1 || { cat "$TMP/borrado4.log"; mal "Un fallo de preparar no debía hacer fallar la copia"; }
comprobar "Si preparar falla, el motor no se para otra vez" test "$(grep -c '^almacen' "$MWLOG")" = 1
rm -f "$MWLOG" /tmp/copias-prueba-falla
# El servidor se apaga (aquí, la copia muere de golpe) mientras se rehace el almacén.
echo rehacer > /tmp/copias-prueba-cuelga
setsid bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado-muerta.log" 2>&1 & PID_COPIA=$!
for _ in $(seq 1 240); do if docker inspect mailway-almacen >/dev/null 2>&1; then break; fi; sleep 1; done
kill -KILL -- "-$PID_COPIA"; wait "$PID_COPIA" 2>/dev/null || true
rm -f /tmp/copias-prueba-cuelga
correo_y_almacen() { docker inspect -f '{{.State.Running}}' mailway-mail; docker inspect -f '{{.State.Running}}' mailway-almacen 2>/dev/null || echo retirado; }
comprobar "Si se corta mientras se rehace, el motor queda parado y la reconstrucción, en marcha" test "$(correo_y_almacen | tr '\n' ' ')" = 'false true '
bash "$COPIAS" reanudar --auto > "$TMP/reanudar-almacen.log" 2>&1 || { cat "$TMP/reanudar-almacen.log"; mal "«reanudar» ha fallado"; }
comprobar "«reanudar» detiene la reconstrucción y arranca el motor" test "$(correo_y_almacen | grep -v '^$' | tr '\n' ' ')" = 'true retirado '
rm -f "$MWLOG"
sed -i 's/"rol":"motor-config"/"rol":"otro"/' "$SRV/Mailway/deploy/copias.sh"
bash "$COPIAS" copia --motivo programada --auto > "$TMP/borrado5.log" 2>&1 || { cat "$TMP/borrado5.log"; mal "La copia programada ha fallado"; }
comprobar "Sin los dos volúmenes del motor copiados esa noche, no se pide" sin_almacen
sed -i 's/"rol":"otro"/"rol":"motor-config"/' "$SRV/Mailway/deploy/copias.sh"
bash "$COPIAS" borrado-correo off > /dev/null 2>&1
comprobar "Todo sigue en marcha" todos_en_marcha
ID_ULTIMA="$(bash "$COPIAS" lista --json | jq -r '.[0].id')"

seccion "Servidor nuevo: se borra TODO y se restaura con restaurar.sh"
CLIENTES_ANTES="$(cuenta_clientes)"
limpiar_servidor() {
  local c v
  for c in skyway skyway-traefik skyway-demo-db skyway-demo-web skyway-mailway-panel mailway-mail; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for v in skyway_skyway-data skyway_medicion skyway_traefik-letsencrypt skyway-demo-db-data skyway-demo-web-data skyway-mailway-panel-data mailway-stalwart-data mailway-stalwart-config mailway-mail-certs copias-prueba-suelto copias-prueba-cache; do
    docker volume rm -f "$v" >/dev/null 2>&1 || true
  done
  docker image rm -f skyway/demo-web:prueba01 >/dev/null 2>&1 || true
  docker network rm skyway-edge >/dev/null 2>&1 || true
  rm -rf "$SRV" "$COPIAS_CONFIG_DIR" "$COPIAS_ESTADO_DIR"
}
cp "$SRV/Skyway/scripts/copias/restaurar.sh" "$TMP/restaurar.sh"
limpiar_servidor
# Algunas máquinas de GitHub tienen un programa suyo en estos puertos. Aquí
# Skyway es un doble que no los usa: solo cuenta el que pone la prueba.
mkdir -p "$TMP/bin-ss"
printf '#!/bin/sh\n%s "$@" | grep -v outbound-proxy || true\n' "$(command -v ss)" > "$TMP/bin-ss/ss"; chmod 755 "$TMP/bin-ss/ss"
export PATH="$TMP/bin-ss:$PATH"
rm -f /tmp/copias-prueba-mailway.log
mkdir -p "$TMP/vacia"
python3 -m http.server 443 --bind 127.0.0.1 --directory "$TMP/vacia" > /dev/null 2>&1 & PID_443=$!
for _ in $(seq 1 20); do [[ -n "$(ss -Hltn 'sport = :443')" ]] && break; sleep 0.5; done
comprobar "Con el puerto 443 ocupado, no empieza y dice por quién" bash -c "! bash '$TMP/restaurar.sh' --datos '$TMP/datos.txt' --ip 198.51.100.7 -y > '$TMP/ocupado.log' 2>&1 && grep -q '80 y 443.*python3' '$TMP/ocupado.log'"
comprobar "y no ha tocado nada" test ! -e "$SRV/Skyway"
kill "$PID_443"; wait "$PID_443" 2>/dev/null || true
rm -rf "$COPIAS_CONFIG_DIR" "$COPIAS_ESTADO_DIR"
bash "$TMP/restaurar.sh" --datos "$TMP/datos.txt" --ip 198.51.100.7 -y > "$TMP/nuevo.log" 2>&1 || { cat "$TMP/nuevo.log"; mal "restaurar.sh ha fallado"; }
comprobar "El código de Skyway vuelve en su commit" test "$(git -C "$SRV/Skyway" rev-parse HEAD 2>/dev/null)" = "$COMMIT_SKYWAY"
comprobar "La rama de Skyway vuelve a seguir a GitHub" test "$(git -C "$SRV/Skyway" rev-parse --abbrev-ref '@{u}' 2>/dev/null)" = origin/main
comprobar "El .env de Skyway vuelve" grep -q 'SKYWAY_DOMAIN=panel.prueba.test' "$SRV/Skyway/.env"
comprobar "El .env de Mailway vuelve" grep -q 'MAILWAY_SECRET=secreto-de-mailway' "$SRV/Mailway/deploy/.env"
comprobar "El registro antiguo del motor vuelve, con su fecha y solo para root" registro_mw_igual
comprobar "La imagen de la web se carga desde la copia" docker image inspect skyway/demo-web:prueba01
comprobar "La web vuelve con su rollback (sin GitHub)" grep -q '/api/deployments/dep_00000000000000eb/rollback Bearer sky_prueba' "$TMP/api.log"
comprobar "La base se vuelve a desplegar" grep -q '/api/services/svc_00000000000000db/deploy' "$TMP/api.log"
esperar_pg || true
comprobar "La base vuelve con sus clientes ($CLIENTES_ANTES)" test "$(cuenta_clientes)" = "$CLIENTES_ANTES"
comprobar "La factura vuelve" test "$(leer_vol skyway-demo-web-data subidas/factura.pdf)" = "factura original"
comprobar "El correo vuelve" test "$(leer_vol mailway-stalwart-data buzones/ana.eml)" = "correo de ana"
comprobar "El panel de Mailway vuelve (y se vuelve a desplegar)" test "$(leer_vol skyway-mailway-panel-data mailway.db)" = "base del panel de mailway"
comprobar "Los certificados de Traefik vuelven" bash -c "docker run --rm -v skyway_traefik-letsencrypt:/l:ro $IMG_ALPINE cat /l/acme.json | grep -q certificados"
comprobar "El volumen suelto vuelve" test "$(leer_vol copias-prueba-suelto importante.txt)" = "dato suelto"
DATOS="$(docker volume inspect -f '{{.Mountpoint}}' skyway_skyway-data 2>/dev/null || true)"
comprobar "La IP nueva se aplica en Skyway (y en su DNS)" grep -q -- '--ip-anterior 203.0.113.10 --ip-nueva 198.51.100.7 --aplicar si' "$DATOS/repuntar.log"
comprobar "Mailway se reaplica con la IP nueva" grep -q 'reaplicar --ip 198.51.100.7' /tmp/copias-prueba-mailway.log
comprobar "Todo en marcha en el servidor nuevo" todos_en_marcha
comprobar "El volumen del correo recupera su propietario y sus permisos" \
  test "$(docker run --rm -v mailway-stalwart-data:/v:ro "$IMG_ALPINE" stat -c '%u:%g %a' /v)" = '2000:2000 750'
comprobar "Las copias siguen configuradas en el servidor nuevo" test -s "$COPIAS_CONFIG_DIR/config" -a -s "$COPIAS_CONFIG_DIR/contrasena"
grep -q "$ID_ULTIMA" "$TMP/nuevo.log" && bien "Restaurada la última copia ($ID_ULTIMA)" || mal "No se ha restaurado la última copia"
rm -f /tmp/copias-prueba-mailway.log

seccion "Backblaze B2: configurar con la clave maestra y recuperar el bucket"
# API nativo de Backblaze falso: guarda lo que se le pide (para comprobarlo) y
# crea los buckets en el S3 local. Las claves que «crea» son las del S3 local,
# que solo tiene una cuenta.
cat > "$TMP/b2.py" <<'PY'
import base64, http.server, itertools, json, subprocess, sys
PUERTO, LOG, S3, AWS = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
MAESTRA, CUENTA, TOKEN = 'cuentab2prueba:K00maestraDePrueba+/123', 'cuentab2prueba', 'token-b2-prueba'
TODAS = ['listKeys', 'writeKeys', 'deleteKeys', 'listAllBucketNames', 'listBuckets', 'readBuckets', 'writeBuckets', 'deleteBuckets',
  'readBucketRetentions', 'writeBucketRetentions', 'readBucketEncryption', 'writeBucketEncryption', 'listFiles', 'readFiles',
  'shareFiles', 'writeFiles', 'deleteFiles', 'readFileLegalHolds', 'writeFileLegalHolds', 'readFileRetentions', 'writeFileRetentions', 'bypassGovernance']
BUCKETS, ids = {}, itertools.count(1)
def aws(*args):
  return subprocess.run(['docker', 'run', '--rm', '--network', 'host', '-e', 'AWS_ACCESS_KEY_ID=clave-prueba',
    '-e', 'AWS_SECRET_ACCESS_KEY=secreto-prueba-123', '-e', 'AWS_DEFAULT_REGION=us-east-1', AWS, '--endpoint-url', S3, *args], capture_output=True)
class H(http.server.BaseHTTPRequestHandler):
  def log_message(self, *a): pass
  def responder(self, codigo, cuerpo):
    datos = json.dumps(cuerpo).encode()
    self.send_response(codigo); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(datos)
  def error(self, codigo, mensaje): return self.responder(codigo, {'status': codigo, 'code': 'bad_request', 'message': mensaje})
  def do_GET(self):
    if self.path != '/b2api/v4/b2_authorize_account': return self.error(404, 'no')
    if self.headers.get('Authorization') != 'Basic ' + base64.b64encode(MAESTRA.encode()).decode(): return self.error(401, 'clave incorrecta')
    self.responder(200, {'accountId': CUENTA, 'authorizationToken': TOKEN, 'apiInfo': {'storageApi': {'apiUrl': 'http://127.0.0.1:%d' % PUERTO,
      's3ApiUrl': S3, 'allowed': {'buckets': None, 'capabilities': TODAS, 'namePrefix': None}}}})
  def do_POST(self):
    cuerpo = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
    if self.headers.get('Authorization') != TOKEN: return self.error(401, 'token incorrecto')
    op = self.path.rsplit('/', 1)[-1]
    with open(LOG, 'a') as f: f.write(json.dumps({'op': op, 'cuerpo': cuerpo}) + '\n')
    if op == 'b2_list_buckets':
      b = BUCKETS.get(cuerpo.get('bucketName'))
      return self.responder(200, {'buckets': [b] if b else []})
    if op == 'b2_create_bucket':
      if aws('s3api', 'create-bucket', '--bucket', cuerpo['bucketName'], '--object-lock-enabled-for-bucket').returncode != 0: return self.error(400, 'no se crea')
      b = BUCKETS[cuerpo['bucketName']] = {'accountId': CUENTA, 'bucketId': 'bucketb2%d' % next(ids), 'bucketName': cuerpo['bucketName'],
        'bucketType': cuerpo['bucketType'], 'lifecycleRules': cuerpo.get('lifecycleRules') or [], 'revision': 1,
        'fileLockConfiguration': {'isClientAuthorizedToRead': True, 'value': {'isFileLockEnabled': bool(cuerpo.get('fileLockEnabled')), 'defaultRetention': {'mode': None, 'period': None}}}}
      return self.responder(200, b)
    if op == 'b2_update_bucket':
      b = next((x for x in BUCKETS.values() if x['bucketId'] == cuerpo.get('bucketId')), None)
      if not b: return self.error(400, 'bucket desconocido')
      if 'defaultRetention' in cuerpo:
        d = cuerpo['defaultRetention']
        conf = {'ObjectLockEnabled': 'Enabled', 'Rule': {'DefaultRetention': {'Mode': d['mode'].upper(), 'Days': d['period']['duration']}}}
        if aws('s3api', 'put-object-lock-configuration', '--bucket', b['bucketName'], '--object-lock-configuration', json.dumps(conf)).returncode != 0: return self.error(400, 'sin retención')
        b['fileLockConfiguration']['value']['defaultRetention'] = d
      if 'lifecycleRules' in cuerpo: b['lifecycleRules'] = cuerpo['lifecycleRules']
      b['revision'] += 1
      return self.responder(200, b)
    if op == 'b2_create_key':
      return self.responder(200, {'applicationKeyId': 'clave-prueba', 'applicationKey': 'secreto-prueba-123', 'keyName': cuerpo['keyName'],
        'capabilities': cuerpo['capabilities'], 'accountId': CUENTA, 'bucketIds': cuerpo.get('bucketIds')})
    if op == 'b2_delete_key': return self.responder(200, {'applicationKeyId': cuerpo.get('applicationKeyId')})
    self.error(404, 'no')
http.server.ThreadingHTTPServer(('127.0.0.1', PUERTO), H).serve_forever()
PY
# Las órdenes interactivas («configurar», «recuperar-bucket») leen de la
# terminal: se ejecutan en una pseudoterminal con las respuestas ya escritas.
cat > "$TMP/terminal.py" <<'PY'
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
  os.execvp(sys.argv[2], sys.argv[2:])
os.write(fd, sys.argv[1].encode())
salida = bytearray()
while True:
  try:
    datos = os.read(fd, 65536)
  except OSError:
    break
  if not datos:
    break
  salida += datos
_, estado = os.waitpid(pid, 0)
sys.stdout.buffer.write(bytes(salida))
sys.exit(os.waitstatus_to_exitcode(estado))
PY
python3 "$TMP/b2.py" "$PUERTO_B2" "$TMP/b2.log" "http://127.0.0.1:$PUERTO_S3" "$IMG_AWS" &
PID_B2=$!
for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$PUERTO_B2" && break; sleep 0.5; done
B2="$TMP/b2"
mkdir -p "$B2"
con_b2() { COPIAS_CONFIG_DIR="$B2/etc" COPIAS_ESTADO_DIR="$B2/var" COPIAS_URL_B2="http://127.0.0.1:$PUERTO_B2" "$@"; }
# Menú (1: Backblaze), keyID, applicationKey, región (la del S3 local), bucket y carpeta.
con_b2 python3 "$TMP/terminal.py" $'1\ncuentab2prueba\nK00maestraDePrueba+/123\n\ncopias-b2\nb2-servidor\n' \
  bash "$COPIAS" configurar -y > "$TMP/b2-configurar.log" 2>&1 || { cat "$TMP/b2-configurar.log"; mal "configurar con Backblaze ha fallado"; }
peticion_b2() { jq -c --arg op "$1" 'select(.op == $op) | .cuerpo' "$TMP/b2.log" | sed -n "${2:-1}p"; }
comprobar "Backblaze: el bucket se crea privado, con bloqueo y con la regla de la carpeta" \
  jq -e '.bucketType == "allPrivate" and .fileLockEnabled == true and .lifecycleRules == [{"fileNamePrefix": "b2-servidor/", "daysFromHidingToDeleting": 31, "daysFromUploadingToHiding": null}]' \
  <<< "$(peticion_b2 b2_create_bucket)"
comprobar "Backblaze: retención por defecto de 30 días en modo governance" \
  jq -e '.defaultRetention == {"mode": "governance", "period": {"duration": 30, "unit": "days"}}' <<< "$(peticion_b2 b2_update_bucket)"
comprobar "Backblaze: la clave del servidor es solo del bucket y no puede saltarse el bloqueo" \
  jq -e '(.capabilities | index("bypassGovernance") == null and index("writeKeys") == null and index("writeFiles") != null)
         and .bucketIds == ["bucketb21"] and (has("validDurationInSeconds") | not)' <<< "$(peticion_b2 b2_create_key)"
comprobar "Backblaze: la configuración lo recuerda" grep -qx 'S3_PROVEEDOR=backblaze' "$B2/etc/config"
comprobar "Backblaze: el repositorio funciona con la clave nueva" grep -q 'El repositorio funciona' "$TMP/b2-configurar.log"
# (En el registro sí sale: la pseudoterminal repite lo que se le escribe antes de que se pida.)
comprobar "Backblaze: la clave maestra no se guarda" bash -c "! grep -rq 'K00maestra' '$B2/etc' '$B2/var'"
# Un intruso con la clave del servidor «borra» las copias: con el bloqueo solo
# deja marcas de borrado, y recuperar-bucket las quita.
DESDE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sleep 2
docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3 rm --recursive --quiet s3://copias-b2/b2-servidor/ >/dev/null 2>&1 || true
comprobar "Backblaze: tras el borrado, las copias no se leen" bash -c "! COPIAS_CONFIG_DIR='$B2/etc' COPIAS_ESTADO_DIR='$B2/var' bash '$COPIAS' lista --json >/dev/null 2>&1"
# Con «-y» y sin escribir DESHACER no se deshace nada.
con_b2 python3 "$TMP/terminal.py" $'cuentab2prueba\nK00maestraDePrueba+/123\ns\n' \
  bash "$COPIAS" recuperar-bucket --desde "$DESDE" -y > "$TMP/b2-recuperar-no.log" 2>&1 || true
comprobar "Backblaze: recuperar-bucket no deshace nada sin escribir DESHACER, ni con -y" \
  bash -c "grep -q Cancelado '$TMP/b2-recuperar-no.log' && ! COPIAS_CONFIG_DIR='$B2/etc' COPIAS_ESTADO_DIR='$B2/var' bash '$COPIAS' lista --json >/dev/null 2>&1"
con_b2 python3 "$TMP/terminal.py" $'cuentab2prueba\nK00maestraDePrueba+/123\nDESHACER\n' \
  bash "$COPIAS" recuperar-bucket --desde "$DESDE" -y > "$TMP/b2-recuperar.log" 2>&1 || { cat "$TMP/b2-recuperar.log"; mal "recuperar-bucket con Backblaze ha fallado"; }
comprobar "Backblaze: recuperar-bucket usa una clave temporal de una hora que sí puede saltarse el bloqueo" \
  jq -e '(.capabilities | index("bypassGovernance") != null) and .validDurationInSeconds == 3600 and .bucketIds == ["bucketb21"]' <<< "$(peticion_b2 b2_create_key 2)"
comprobar "Backblaze: y la borra al terminar" test "$(peticion_b2 b2_delete_key)" = '{"applicationKeyId":"clave-prueba"}'
# Que los datos vuelvan no se puede comprobar aquí: el S3 local (versitygw
# 1.8) cambia las fechas de las versiones antiguas al borrar, y la recuperación
# se guía por esas fechas. Se comprueba que deshace los cambios y revisa el
# repositorio.
comprobar "Backblaze: recuperar-bucket deshace los cambios y revisa el repositorio" \
  bash -c "grep -q 'Desde $DESDE hay' '$TMP/b2-recuperar.log' && grep -q 'Comprobando el repositorio' '$TMP/b2-recuperar.log'"

seccion "Configurar desde el panel (claves cifradas) y Google Drive (rclone)"
# El panel no escribe en /etc: cifra cada secreto con la clave pública que deja
# el host y este lo descifra al atender la petición. Aquí se cifra con openssl,
# con los mismos parámetros que el panel (RSA-OAEP, SHA-256).
PAN="$TMP/panel"
mkdir -p "$PAN"
con_panel() { COPIAS_CONFIG_DIR="$PAN/etc" COPIAS_ESTADO_DIR="$PAN/var" COPIAS_SIN_SYSTEMD=1 "$@"; }
DATOS="$(docker volume inspect -f '{{.Mountpoint}}' skyway_skyway-data)"
rm -f "$DATOS/copias/clave-publica.pem"
con_panel bash "$COPIAS" preparar > "$TMP/preparar.log" 2>&1 || { cat "$TMP/preparar.log"; mal "preparar ha fallado"; }
comprobar "preparar: la clave privada queda solo para root" test "$(stat -c %a "$PAN/etc/panel.key")" = 600
comprobar "preparar: la clave pública queda en la carpeta del panel" grep -q 'BEGIN PUBLIC KEY' "$DATOS/copias/clave-publica.pem"
cifrar() {
  printf '%s' "$1" | openssl pkeyutl -encrypt -pubin -inkey "$DATOS/copias/clave-publica.pem" \
    -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256 | base64 -w0
}
peticion_panel() {
  local id="$(($(date +%s) * 1000))-c0de"
  jq -c --arg f "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '. + {formato: 1, solicitadoPor: "admin@prueba.test", fecha: $f}' \
    > "$DATOS/copias/.peticion.tmp"
  mv "$DATOS/copias/.peticion.tmp" "$DATOS/copias/peticiones/$id.json"
}
jq -n --arg e "http://127.0.0.1:$PUERTO_S3" --arg a "$(cifrar clave-prueba)" --arg s "$(cifrar secreto-prueba-123)" \
  --arg c "$(cifrar 'contraseña-del-panel-ñ-123456')" \
  '{accion: "configurar", proveedor: "otro", endpoint: $e, region: "us-east-1", bucket: "copias-panel", prefijo: "servidor-panel",
    hora: "04:15", retencion: {diarias: 3, semanales: 2, mensuales: 1}, cifrado: {claveId: [$a], claveSecreta: [$s], contrasena: [$c]}}' | peticion_panel
con_panel bash "$COPIAS" atender > "$TMP/atender-configurar.log" 2>&1 || { cat "$TMP/atender-configurar.log"; mal "atender (configurar) ha fallado"; }
comprobar "Panel: la configuración se aplica" jq -e '.ultimaPeticion.accion == "configurar" and .ultimaPeticion.resultado == "correcta"' "$DATOS/copias/estado.json" \
  || jq . "$DATOS/copias/estado.json" >&2
comprobar "Panel: el bucket nuevo se crea" docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 \
  -e AWS_DEFAULT_REGION=us-east-1 "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api head-bucket --bucket copias-panel
comprobar "Panel: las claves quedan en el servidor, solo para root" bash -c "grep -qx 'AWS_SECRET_ACCESS_KEY=secreto-prueba-123' '$PAN/etc/s3.env' && test \"\$(stat -c %a '$PAN/etc/s3.env')\" = 600"
comprobar "Panel: la contraseña con caracteres no ASCII llega entera" grep -qx 'contraseña-del-panel-ñ-123456' "$PAN/etc/contrasena"
comprobar "Panel: ningún secreto en claro en la carpeta del panel" bash -c "! grep -rqE 'secreto-prueba-123|contraseña-del-panel' '$DATOS/copias'"
comprobar "Panel: hora y retención guardadas" bash -c "grep -qx 'HORA=04:15' '$PAN/etc/config' && grep -qx 'RETENCION_DIARIAS=3' '$PAN/etc/config'"
comprobar "Panel: el estado dice qué hay sin secretos" \
  jq -e '.destino.proveedor == "otro" and .destino.bucket == "copias-panel" and .contrasenaGuardada == true and .retencion.diarias == 3' "$DATOS/copias/estado.json"
con_panel bash "$COPIAS" copia --alcance skyway > "$TMP/copia-panel.log" 2>&1 || { cat "$TMP/copia-panel.log"; mal "La copia tras configurar desde el panel ha fallado"; }
comprobar "Panel: la primera copia sale bien" jq -e '.ultima.resultado == "correcta"' "$DATOS/copias/estado.json"

# Segunda contraseña: se añade, se cambia y se quita desde el panel. Lo que abre
# cada una se mira con restic directamente, sin pasar por copias.sh.
abre() {
  printf '%s' "$1" | docker run --rm -i --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 \
    -e "RESTIC_REPOSITORY=s3:http://127.0.0.1:$PUERTO_S3/copias-panel/servidor-panel" -e RESTIC_PASSWORD_FILE=/dev/stdin \
    restic/restic:0.19.1 cat config >/dev/null 2>&1
}
segunda() { # segunda <operación> [contraseña]
  if [[ $# -gt 1 ]]; then
    jq -n --arg o "$1" --arg c "$(cifrar "$2")" '{accion: "segunda-contrasena", operacion: $o, etiqueta: "Caja fuerte", cifrado: {contrasena: [$c]}}' | peticion_panel
  else jq -n --arg o "$1" '{accion: "segunda-contrasena", operacion: $o}' | peticion_panel; fi
  con_panel bash "$COPIAS" atender > "$TMP/segunda.log" 2>&1 || true
}
# quedo <resultado de la petición> <cuántas hay> <contraseña que abre> [la que no abre]
quedo() {
  jq -e --arg r "$1" --argjson n "$2" '.ultimaPeticion.accion == "segunda-contrasena" and .ultimaPeticion.resultado == $r and .segundaContrasena.otras == $n' "$DATOS/copias/estado.json" \
    && abre "$3" && { [[ -z "${4:-}" ]] || ! abre "$4"; } && return 0
  jq '{ultimaPeticion, segundaContrasena}' "$DATOS/copias/estado.json" >&2; cat "$TMP/segunda.log" >&2
  return 1
}
DEL_SERVIDOR='contraseña-del-panel-ñ-123456'; SEGUNDA='segunda-contraseña-ñ-0123456789'; OTRA='otra-segunda-contraseña-9876543210'
comprobar "Segunda contraseña: la copia ya dice que no hay ninguna" jq -e '.segundaContrasena.otras == 0' "$DATOS/copias/estado.json"
segunda anadir "$SEGUNDA"
comprobar "Segunda contraseña: se añade y abre las copias" quedo correcta 1 "$SEGUNDA"
comprobar "Segunda contraseña: la del servidor también las sigue abriendo" abre "$DEL_SERVIDOR"
comprobar "Segunda contraseña: el panel sabe su etiqueta y su fecha" \
  jq -e '.segundaContrasena.etiqueta == "Caja fuerte" and (.segundaContrasena.desde | type == "string")' "$DATOS/copias/estado.json"
comprobar "Segunda contraseña: no queda en el servidor, en la carpeta del panel ni en los mensajes" \
  bash -c "! grep -rqF '$SEGUNDA' '$PAN' '$DATOS/copias' '$TMP/segunda.log'"
segunda anadir "$OTRA"
comprobar "Segunda contraseña: con una puesta no se añade otra" quedo fallida 1 "$SEGUNDA" "$OTRA"
segunda cambiar 'corta-de-19-letras-'
comprobar "Segunda contraseña: con menos de 20 caracteres no se cambia" quedo fallida 1 "$SEGUNDA" 'corta-de-19-letras-'
segunda cambiar "$DEL_SERVIDOR"
comprobar "Segunda contraseña: la del servidor no vale como segunda" quedo fallida 1 "$SEGUNDA"
segunda cambiar "$OTRA"
comprobar "Segunda contraseña: al cambiarla, la nueva abre y la anterior no" quedo correcta 1 "$OTRA" "$SEGUNDA"
mkdir -p "$TMP/otro/etc" && cp -p "$PAN/etc/config" "$PAN/etc/s3.env" "$TMP/otro/etc/" && printf '%s\n' "$OTRA" > "$TMP/otro/etc/contrasena"
comprobar "Segunda contraseña: con ella, otro servidor ve las copias" \
  bash -c "COPIAS_CONFIG_DIR='$TMP/otro/etc' COPIAS_ESTADO_DIR='$TMP/otro/var' COPIAS_SIN_SYSTEMD=1 bash '$COPIAS' lista --json | jq -e 'length > 0'"
segunda quitar
comprobar "Segunda contraseña: al quitarla deja de abrir" quedo correcta 0 "$DEL_SERVIDOR" "$OTRA"
# Lo que dice la guía (§9.4): con el bloqueo, el fichero de la quitada sigue en una versión anterior.
comprobar "Segunda contraseña: la baja no borra la versión bloqueada del bucket" \
  jq -e '([.Versions[].Key] | unique | length) == 3 and ([.DeleteMarkers[].Key] | unique | length) == 2' \
  <<< "$(docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
    "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api list-object-versions --bucket copias-panel --prefix servidor-panel/keys/)"
con_panel bash "$COPIAS" comprobar > "$TMP/segunda-comprobar.log" 2>&1 || { cat "$TMP/segunda-comprobar.log"; mal "comprobar tras quitar la segunda contraseña ha fallado"; }
huella_esperada="$(openssl pkey -pubin -in "$DATOS/copias/clave-publica.pem" -outform DER | sha256sum | cut -c1-64 | tr '[:lower:]' '[:upper:]' | sed 's/..../& /g; s/ $//')"
comprobar "Huella: el host da la de la clave que lee el panel" bash -c "con_huella=\"\$(COPIAS_CONFIG_DIR='$PAN/etc' COPIAS_ESTADO_DIR='$PAN/var' bash '$COPIAS' huella 2>/dev/null)\"; [[ \"\$con_huella\" == *'$huella_esperada'* ]]"

# Paquete anual de facturas: el panel lo deja en copias/facturas y el host lo
# sube con bloqueo COMPLIANCE fuera del repositorio de restic.
aws_panel() { docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 \
  -e AWS_DEFAULT_REGION=us-east-1 "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" "$@"; }
mkdir -p "$DATOS/copias/facturas"
head -c 20000 /dev/urandom > "$DATOS/copias/facturas/facturas-2025.zip"
jq -n --arg s "$(sha256sum "$DATOS/copias/facturas/facturas-2025.zip" | cut -c1-64)" \
  '{formato: 1, anio: 2025, fichero: "facturas-2025.zip", sha256: $s, tamano: 20000, facturas: 2, creado: "2026-01-01T00:00:00Z"}' \
  > "$DATOS/copias/facturas/facturas-2025.json"
# Uno que no coincide con su descriptor no se sube.
printf 'manipulado' > "$DATOS/copias/facturas/facturas-2024.zip"
jq -n '{formato: 1, anio: 2024, fichero: "facturas-2024.zip", sha256: ("0" * 64), tamano: 10, facturas: 1, creado: "2025-01-01T00:00:00Z"}' \
  > "$DATOS/copias/facturas/facturas-2024.json"
# estado.json cambiado por un enlace: el host no escribe a través de él.
printf 'no tocar' > "$TMP/victima"
rm -f "$DATOS/copias/estado.json" && ln -s "$TMP/victima" "$DATOS/copias/estado.json"
con_panel bash "$COPIAS" facturas-anuales > "$TMP/facturas.log" 2>&1 && mal "facturas-anuales debía fallar por el paquete manipulado"
comprobar "Facturas: el paquete se sube con COMPLIANCE hasta el 31-1 del séptimo año" \
  bash -c "aws_out=\"\$(docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 '$IMG_AWS' --endpoint-url 'http://127.0.0.1:$PUERTO_S3' s3api head-object --bucket copias-panel --key facturas-anuales/servidor-panel/facturas-2025.zip.enc)\" && jq -e '.ObjectLockMode == \"COMPLIANCE\" and (.ObjectLockRetainUntilDate | startswith(\"2032-01-31\"))' <<< \"\$aws_out\"" \
  || cat "$TMP/facturas.log" >&2
comprobar "Facturas: el manipulado no se sube" bash -c "! docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 '$IMG_AWS' --endpoint-url 'http://127.0.0.1:$PUERTO_S3' s3api head-object --bucket copias-panel --key facturas-anuales/servidor-panel/facturas-2024.zip.enc >/dev/null 2>&1"
version="$(aws_panel s3api list-object-versions --bucket copias-panel --prefix facturas-anuales/servidor-panel/facturas-2025.zip.enc | jq -r '.Versions[0].VersionId')"
comprobar "Facturas: nadie puede borrarlo, ni saltándose el modo GOVERNANCE" \
  bash -c "! docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 '$IMG_AWS' --endpoint-url 'http://127.0.0.1:$PUERTO_S3' s3api delete-object --bucket copias-panel --key facturas-anuales/servidor-panel/facturas-2025.zip.enc --version-id '$version' --bypass-governance-retention >/dev/null 2>&1"
comprobar "Enlaces: el host no escribe a través de un enlace en la carpeta del panel" test "$(cat "$TMP/victima")" = 'no tocar'
comprobar "Enlaces: estado.json vuelve a ser un fichero normal" test -f "$DATOS/copias/estado.json" -a ! -L "$DATOS/copias/estado.json"
comprobar "Facturas: el estado dice lo subido y lo fallido" jq -e '.facturasAnuales.subidos == [2025] and .facturasAnuales.fallidos == [2024]' "$DATOS/copias/estado.json"
rm -f "$DATOS/copias/facturas/facturas-2024."*
con_panel bash "$COPIAS" facturas-anuales > "$TMP/facturas2.log" 2>&1 || { cat "$TMP/facturas2.log"; mal "facturas-anuales (segunda vez) ha fallado"; }
comprobar "Facturas: un año ya subido no se vuelve a subir" bash -c "! grep -q 'subido con bloqueo' '$TMP/facturas2.log'"
aws_panel s3 cp s3://copias-panel/facturas-anuales/servidor-panel/facturas-2025.zip.enc - > "$TMP/facturas-2025.zip.enc" 2>/dev/null || true
comprobar "Facturas: el paquete sube cifrado" bash -c "! cmp -s '$TMP/facturas-2025.zip.enc' '$DATOS/copias/facturas/facturas-2025.zip'"
con_panel bash "$COPIAS" facturas-anuales recuperar 2025 "$TMP/recuperado-2025.zip" > "$TMP/facturas-rec.log" 2>&1 || cat "$TMP/facturas-rec.log" >&2
comprobar "Facturas: y se recupera igual que el original" cmp -s "$TMP/recuperado-2025.zip" "$DATOS/copias/facturas/facturas-2025.zip"
# Sin el registro (un servidor restaurado), el que ya está en el bucket se comprueba y no se repite.
mv "$PAN/var/facturas-anuales.json" "$TMP/registro-guardado.json"
con_panel bash "$COPIAS" facturas-anuales > "$TMP/facturas-reg.log" 2>&1 || { cat "$TMP/facturas-reg.log"; mal "facturas-anuales sin el registro ha fallado"; }
comprobar "Facturas: sin el registro, reconoce el que ya está en el bucket" grep -q '2025 ya está en el bucket' "$TMP/facturas-reg.log"
# Alguien que escribe en el bucket cambia un byte: la recuperación falla.
python3 - "$TMP/facturas-2025.zip.enc" "$TMP/facturas-alterado.enc" <<'PY'
import sys
b = bytearray(open(sys.argv[1], 'rb').read()); b[5000] ^= 1; open(sys.argv[2], 'wb').write(b)
PY
docker run --rm --network host -v "$TMP:/t:ro" -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api put-object --bucket copias-panel --key facturas-anuales/servidor-panel/facturas-2025.zip.enc \
  --body /t/facturas-alterado.enc >/dev/null || mal "No se ha podido subir el paquete alterado de prueba"
con_panel bash "$COPIAS" facturas-anuales recuperar 2025 "$TMP/alterado-2025.zip" > "$TMP/facturas-alt.log" 2>&1 && mal "Un paquete alterado no debía recuperarse"
comprobar "Facturas: con un byte cambiado no se recupera nada" bash -c "grep -q 'alterado' '$TMP/facturas-alt.log' && [[ ! -e '$TMP/alterado-2025.zip' ]]"
# Un paquete que ya ha cumplido los seis años: solo se borra si está autorizado.
printf 'paquete antiguo' > "$TMP/facturas-2018.zip.enc"
docker run --rm --network host -v "$TMP:/t:ro" -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api put-object --bucket copias-panel --key facturas-anuales/servidor-panel/facturas-2018.zip.enc \
  --body /t/facturas-2018.zip.enc --object-lock-mode COMPLIANCE --object-lock-retain-until-date "$(date -u -d '+3 seconds' +%Y-%m-%dT%H:%M:%SZ)" >/dev/null \
  || mal "No se ha podido subir el paquete antiguo de prueba"
jq --arg h "$(date -u -d '+3 seconds' +%Y-%m-%dT%H:%M:%SZ)" '.["2018"] = {sha256: ("0" * 64), clave: "facturas-anuales/servidor-panel/facturas-2018.zip.enc", bloqueadoHasta: $h, subido: "2019-01-02T00:00:00Z"}' \
  "$PAN/var/facturas-anuales.json" > "$TMP/registro-facturas.json" && cat "$TMP/registro-facturas.json" > "$PAN/var/facturas-anuales.json"
sleep 5
con_panel bash "$COPIAS" facturas-anuales > "$TMP/facturas-sin.log" 2>&1 || { cat "$TMP/facturas-sin.log"; mal "facturas-anuales (sin autorizar) ha fallado"; }
comprobar "Facturas: sin autorización, el caducado no se borra" \
  test "$(aws_panel s3api list-object-versions --bucket copias-panel --prefix facturas-anuales/servidor-panel/facturas-2018 | jq '(.Versions // []) | length')" = 1
comprobar "Facturas: y avisa de cómo autorizarlo" grep -q 'autorizar-borrado' "$TMP/facturas-sin.log"
printf 'no\n' | con_panel bash "$COPIAS" facturas-anuales autorizar-borrado > /dev/null 2>&1 || true
comprobar "Facturas: sin escribir BORRAR no se autoriza" grep -qx 'FACTURAS_BORRADO=no' "$PAN/etc/config"
printf 'BORRAR\n' | con_panel bash "$COPIAS" facturas-anuales autorizar-borrado > "$TMP/autorizar.log" 2>&1 || cat "$TMP/autorizar.log" >&2
comprobar "Facturas: con BORRAR, sí" grep -qx 'FACTURAS_BORRADO=si' "$PAN/etc/config"
con_panel bash "$COPIAS" facturas-anuales > "$TMP/facturas3.log" 2>&1 || { cat "$TMP/facturas3.log"; mal "facturas-anuales (paquete caducado) ha fallado"; }
comprobar "Facturas: el paquete caducado se borra del bucket" \
  bash -c "[[ \"\$(docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 '$IMG_AWS' --endpoint-url 'http://127.0.0.1:$PUERTO_S3' s3api list-object-versions --bucket copias-panel --prefix facturas-anuales/servidor-panel/facturas-2018 | jq '[(.Versions // [])[], (.DeleteMarkers // [])[]] | length')\" == 0 ]]" \
  || cat "$TMP/facturas3.log" >&2
comprobar "Facturas: y queda apuntado con la fecha, sin tocar el que sigue bloqueado" \
  jq -e '(.["2018"].borrado | type == "string") and .["2025"].borrado == null' "$PAN/var/facturas-anuales.json"
# peticiones/ cambiada por un enlace a otra carpeta: no se atiende nada.
mv "$DATOS/copias/peticiones" "$TMP/peticiones-reales"
mkdir -p "$TMP/otra-carpeta" && ln -s "$TMP/otra-carpeta" "$DATOS/copias/peticiones"
printf '{}' > "$TMP/otra-carpeta/1700000000000-abcd.json"
con_panel bash "$COPIAS" atender > "$TMP/atender-enlace.log" 2>&1 || true
comprobar "Enlaces: con peticiones/ como enlace no se toca la carpeta a la que apunta" test -f "$TMP/otra-carpeta/1700000000000-abcd.json"
rm -f "$DATOS/copias/peticiones" && mv "$TMP/peticiones-reales" "$DATOS/copias/peticiones"
# Una petición con un secreto que no es para esta clave no se aplica.
jq -n --arg x "$(printf 'otra-clave' | base64 -w0)" \
  '{accion: "ajustes", cifrado: {avisoUrl: [$x]}}' | peticion_panel
con_panel bash "$COPIAS" atender > "$TMP/atender-mal.log" 2>&1 || true
comprobar "Panel: un dato que no se descifra no se aplica" jq -e '.ultimaPeticion.accion == "ajustes" and .ultimaPeticion.resultado == "fallida"' "$DATOS/copias/estado.json"
jq -n --arg u "$(cifrar 'https://hc-ping.com/prueba-uuid')" '{accion: "ajustes", hora: "05:00", cifrado: {avisoUrl: [$u]}}' | peticion_panel
con_panel bash "$COPIAS" atender > "$TMP/atender-ajustes.log" 2>&1 || { cat "$TMP/atender-ajustes.log"; mal "atender (ajustes) ha fallado"; }
comprobar "Panel: los ajustes se aplican y el vigilante queda configurado" \
  bash -c "grep -qx 'HORA=05:00' '$PAN/etc/config' && grep -qx 'AVISO_URL=https://hc-ping.com/prueba-uuid' '$PAN/etc/config' && jq -e '.avisoExterno == true' '$DATOS/copias/estado.json' >/dev/null"

# Google Drive: lo que manda el panel se convierte en la configuración de
# rclone (solo los ficheros que crean las copias: drive.file). Sin una cuenta
# de Google de verdad, la conexión falla; se comprueba lo que queda escrito.
DRV="$TMP/drive"
mkdir -p "$DRV"
con_drive() { COPIAS_CONFIG_DIR="$DRV/etc" COPIAS_ESTADO_DIR="$DRV/var" COPIAS_SIN_SYSTEMD=1 "$@"; }
mkdir -p "$DRV/etc" && cp "$PAN/etc/panel.key" "$DRV/etc/panel.key"
TOKEN_FALSO='{"access_token":"ya29.prueba","token_type":"Bearer","refresh_token":"1//prueba-refresco","expiry":"2026-12-21T14:00:00Z"}'
# Sin cliente propio no se acepta.
jq -n --arg t "$(cifrar "$TOKEN_FALSO")" --arg c "$(cifrar 'contrasena-drive-0123456789')" \
  '{accion: "configurar", proveedor: "drive", prefijo: "skyway-copias/prueba", cifrado: {driveToken: [$t], contrasena: [$c]}}' | peticion_panel
con_drive bash "$COPIAS" atender > "$TMP/atender-drive-sin-cliente.log" 2>&1 || true
comprobar "Drive: sin cliente de Google propio no se configura" test ! -e "$DRV/etc/rclone/rclone.conf"
jq -n --arg t "$(cifrar "$TOKEN_FALSO")" --arg c "$(cifrar 'contrasena-drive-0123456789')" \
  --arg i "$(cifrar '1234-abc.apps.googleusercontent.com')" --arg s "$(cifrar 'GOCSPX-secretoDePrueba')" \
  '{accion: "configurar", proveedor: "drive", prefijo: "skyway-copias/prueba", cifrado: {driveToken: [$t], contrasena: [$c], driveClienteId: [$i], driveClienteSecreto: [$s]}}' | peticion_panel
con_drive bash "$COPIAS" atender > "$TMP/atender-drive.log" 2>&1 || true
comprobar "Drive: la configuración de rclone pide solo los ficheros de las copias" \
  bash -c "grep -qx 'type = drive' '$DRV/etc/rclone/rclone.conf' && grep -qx 'scope = drive.file' '$DRV/etc/rclone/rclone.conf' && grep -q '1//prueba-refresco' '$DRV/etc/rclone/rclone.conf' && grep -qx 'client_id = 1234-abc.apps.googleusercontent.com' '$DRV/etc/rclone/rclone.conf'"
comprobar "Drive: queda solo para root" test "$(stat -c %a "$DRV/etc/rclone/rclone.conf")" = 600
comprobar "Drive: el token no queda en claro en la carpeta del panel" bash -c "! grep -rq 'prueba-refresco' '$DATOS/copias'"
# El camino de restic con rclone, de verdad: el mismo «skyway» de rclone, pero
# contra el S3 local (un remoto de Drive necesitaría una cuenta de Google).
docker run --rm --network host -e AWS_ACCESS_KEY_ID=clave-prueba -e AWS_SECRET_ACCESS_KEY=secreto-prueba-123 -e AWS_DEFAULT_REGION=us-east-1 \
  "$IMG_AWS" --endpoint-url "http://127.0.0.1:$PUERTO_S3" s3api create-bucket --bucket copias-rclone >/dev/null 2>&1 || true
cat > "$DRV/etc/rclone/rclone.conf" <<RCL
[skyway]
type = s3
provider = Other
endpoint = http://127.0.0.1:$PUERTO_S3
access_key_id = clave-prueba
secret_access_key = secreto-prueba-123
RCL
printf 'DESTINO=drive\nS3_PREFIJO=copias-rclone/servidor\nMAILWAY_DIR=%s\nPAUSA_MAXIMA=120\n' "$SRV/Mailway" > "$DRV/etc/config"
rm -f "$DRV/etc/s3.env"
export COPIAS_URL_DRIVE="http://127.0.0.1:$PUERTO_S3"
con_drive bash "$COPIAS" copia --alcance skyway > "$TMP/copia-rclone.log" 2>&1 \
  || { cat "$TMP/copia-rclone.log"; mal "La copia por rclone ha fallado"; }
comprobar "rclone: la copia sale bien" jq -e '.ultima.resultado == "correcta"' "$DRV/var/estado.json"
comprobar "rclone: y se lista" bash -c "COPIAS_CONFIG_DIR='$DRV/etc' COPIAS_ESTADO_DIR='$DRV/var' bash '$COPIAS' lista --json | jq -e 'length >= 1' >/dev/null"
comprobar "rclone: datos de recuperación con DESTINO=drive" \
  bash -c "printf 's\n' | COPIAS_CONFIG_DIR='$DRV/etc' COPIAS_ESTADO_DIR='$DRV/var' bash '$COPIAS' datos-recuperacion -y 2>&1 | grep -qx 'DESTINO=drive'"

seccion "Un proyecto fuera de las copias externas"
EXC="$TMP/excluido"
mkdir -p "$EXC/etc" "$DATOS/backups/svc_00000000000000db" "$DATOS/backups/svc_otro"
cp -p "$COPIAS_CONFIG_DIR/s3.env" "$COPIAS_CONFIG_DIR/contrasena" "$EXC/etc/"
sed 's#^S3_PREFIJO=.*#S3_PREFIJO=servidor-excluido#; /^RETENCION_/d' "$COPIAS_CONFIG_DIR/config" > "$EXC/etc/config"
echo volcado-local > "$DATOS/backups/svc_00000000000000db/copia.sql.gz"
echo de-otro > "$DATOS/backups/svc_otro/copia.sql.gz"
DEMO=prj_0000000000000001
excluido() { COPIAS_CONFIG_DIR="$EXC/etc" COPIAS_ESTADO_DIR="$EXC/var" COPIAS_SIN_SYSTEMD=1 bash "$COPIAS" "$@"; }
excluido copia > "$TMP/exc1.log" 2>&1 || { cat "$TMP/exc1.log"; mal "La copia previa a excluir ha fallado"; }
EID1="$(excluido lista --json 2>/dev/null | jq -r '.[0].id')"
printf 'RETIRAR\n' | excluido proyectos-excluidos retirar "$DEMO" > /dev/null 2>&1 && mal "Se ha retirado un proyecto sin excluirlo" || bien "Sin excluirlo antes, no se retira"
excluido proyectos-excluidos excluir prj_0000000000000002 > /dev/null 2>&1 && mal "Se ha excluido el proyecto de Mailway" || bien "El proyecto de Mailway no se puede excluir"
excluido proyectos-excluidos excluir "$DEMO" > "$TMP/exc2.log" 2>&1 || { cat "$TMP/exc2.log"; mal "excluir ha fallado"; }
excluido copia > "$TMP/exc3.log" 2>&1 || { cat "$TMP/exc3.log"; mal "La copia con un proyecto excluido ha fallado"; }
EID2="$(excluido lista --json 2>/dev/null | jq -r '.[0].id')"
comprobar "Excluido: ni volúmenes, ni volcado, ni imagen, ni código, ni aviso en la copia nueva" \
  jq -e --arg p "$DEMO" 'all(.elementos[]; .proyecto != $p and ((.nombre // "") | startswith("skyway-demo-") | not)) and all(.skyway.inventario.proyectos[]; .id != $p) and all(.avisos[]; contains("skyway-demo-") | not)' "$EXC/var/ejecuciones/$EID2.json"
excluido extraer "$TMP/exc-datos" --ejecucion "$EID2" --elemento /volumenes/skyway_skyway-data > "$TMP/exc4.log" 2>&1 || { cat "$TMP/exc4.log"; mal "extraer ha fallado"; }
comprobar "Excluido: tampoco las copias locales de su base" test ! -e "$TMP/exc-datos/volumenes/skyway_skyway-data/backups/svc_00000000000000db"
comprobar "Excluido: las de los demás, sí" test -s "$TMP/exc-datos/volumenes/skyway_skyway-data/backups/svc_otro/copia.sql.gz"
printf 'no\n' | excluido proyectos-excluidos retirar "$DEMO" > /dev/null 2>&1 || true
comprobar "Sin escribir RETIRAR, la copia anterior lo conserva" jq -e --arg p "$DEMO" 'any(.elementos[]; .proyecto == $p)' "$EXC/var/ejecuciones/$EID1.json"
printf 'RETIRAR\n' | excluido proyectos-excluidos retirar "$DEMO" > "$TMP/exc5.log" 2>&1 || { cat "$TMP/exc5.log"; mal "retirar ha fallado"; }
comprobar "Retirado: tampoco queda su código, y el de los demás sí" jq -e 'all(.elementos[]; .repositorio != "Prueba/demo-web") and any(.elementos[]; .repositorio == "Prueba/herramientas" and .estado == "ok")' "$EXC/var/ejecuciones/$EID1.json"
comprobar "Retirado: la copia anterior ya no lo tiene" jq -e --arg p "$DEMO" '.retirados == [$p] and all(.elementos[]; .proyecto != $p) and all(.skyway.inventario.proyectos[]; .id != $p)' "$EXC/var/ejecuciones/$EID1.json"
# Aunque el proyecto se borre de Skyway y se queden sus datos, no vuelven a salir.
cp "$DATOS/inventario.json" "$TMP/inventario-guardado.json"
jq --arg p "$DEMO" '.proyectos |= map(select(.id != $p))' "$TMP/inventario-guardado.json" > "$DATOS/inventario.json"
excluido copia > "$TMP/exc9.log" 2>&1 || { cat "$TMP/exc9.log"; mal "La copia con el proyecto borrado ha fallado"; }
cp "$TMP/inventario-guardado.json" "$DATOS/inventario.json"
EID3="$(excluido lista --json 2>/dev/null | jq -r '.[0].id')"
comprobar "Excluido y borrado: sus volúmenes no se copian como sin regla" \
  jq -e 'all(.elementos[]; (.nombre // "") | startswith("skyway-demo-") | not)' "$EXC/var/ejecuciones/$EID3.json"
excluido extraer "$TMP/exc-datos3" --ejecucion "$EID3" --elemento /volumenes/skyway_skyway-data > "$TMP/exc10.log" 2>&1 || { cat "$TMP/exc10.log"; mal "extraer ha fallado"; }
comprobar "Excluido y borrado: ni las copias locales de su base" \
  test ! -e "$TMP/exc-datos3/volumenes/skyway_skyway-data/backups/svc_00000000000000db" -a -s "$TMP/exc-datos3/volumenes/skyway_skyway-data/backups/svc_otro/copia.sql.gz"
excluido restaurar proyecto demo --ejecucion "$EID1" -y > "$TMP/exc6.log" 2>&1 && mal "Se ha podido restaurar un proyecto retirado" || bien "Retirado: no se puede restaurar"
excluido restaurar volumen copias-prueba-suelto --ejecucion "$EID1" -y > "$TMP/exc7.log" 2>&1 && bien "Lo demás de esa copia se sigue pudiendo restaurar" || { cat "$TMP/exc7.log"; mal "Lo demás de esa copia no se restaura"; }
excluido comprobar > "$TMP/exc8.log" 2>&1 && bien "Retirado: el repositorio pasa la comprobación" || { cat "$TMP/exc8.log"; mal "comprobar ha fallado tras retirar"; }

printf '\n%d comprobaciones correctas, %d fallos.\n' "$PASOS" "$FALLOS"
(( FALLOS == 0 ))
