#!/usr/bin/env bash
# Prueba del ensayo de restauración (ensayo.sh) con contenedores de verdad: un
# PostgreSQL, un Stalwart 1.x con un buzón y un mensaje, y una web. De mentira solo es
# restic: entrega ficheros locales. El circuito con restic y con las peticiones
# del panel está en prueba-real.sh. La CI la ejecuta en copias.yml.
#
#   sudo bash scripts/copias/prueba-ensayo.sh     # código 1 si algo falla
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$(id -u)" == 0 ]] || { echo "Ejecútala como root: el motor de correo escribe con su propio usuario." >&2; exit 2; }
IMG_PG=postgres:16.10-alpine3.22
IMG_CORREO=stalwartlabs/stalwart:v1.3.1
TMP="$(mktemp -d)"
FALLOS=0
bien() { printf '  ✓ %s\n' "$*"; }
mal() { printf '  ✗ %s\n' "$*"; FALLOS=$((FALLOS + 1)); }
comprobar() { local t="$1"; shift; if "$@"; then bien "$t"; else mal "$t"; fi; }

# ---------- lo que ensayo.sh toma de copias.sh ----------
export ESTADO_DIR="$TMP/estado"
export MANIFIESTO="$TMP/manifiesto.json"
paso() { :; }
warn() { echo "! $*" >&2; }
bytes_legibles() { printf '%s B' "$1"; }
restic_() {
  local destino=''
  if [[ "$1" == -v ]]; then destino="${2%%:*}"; shift 2; fi
  shift
  [[ "${2:-}" != --json ]] || set -- "$1" "${@:3}"
  case "$1" in
    dump) cat "$TMP/$2";;
    # Como restic: recupera lo de dentro, pero no el propietario de la carpeta.
    restore) cp -a "$TMP/${2%%:*}/." "$destino/"; chown 0:0 "$destino"; chmod 755 "$destino";;
    ls) jq -cn --arg p "$3" --argjson u "$(stat -c %u "$TMP/$2")" --argjson g "$(stat -c %g "$TMP/$2")" --argjson m "$((16#$(stat -c %f "$TMP/$2")))" \
          '{type: "dir", path: $p, uid: $u, gid: $g, mode: $m}';;
  esac
}
# Las de verdad, sacadas de copias.sh.
eval "$(sed -n '/^esperar_base() {/,/^}/p; /^instantanea_de() {/,/^}/p' "$DIR/copias.sh")"
export IMAGEN_AUX=alpine:3.22.2
# shellcheck source=scripts/copias/restaurar-volumen.sh
source "$DIR/restaurar-volumen.sh"
# shellcheck source=scripts/copias/ensayo.sh
source "$DIR/ensayo.sh"
# shellcheck source=scripts/copias/repositorios.sh
source "$DIR/repositorios.sh"

terminar() { docker rm -fv ensayo-origen >/dev/null 2>&1 || true; docker rmi -f ensayo-skyway-falso >/dev/null 2>&1 || true; limpiar_ensayo; rm -rf "$TMP"; }
trap terminar EXIT
mkdir -p "$ESTADO_DIR/trabajo"
empezar() { limpiar_ensayo; ENSAYO_DIR="$(mktemp -d "$ESTADO_DIR/trabajo/ensayo.XXXXXX")"; ENSAYO_DETALLE=(); }

# ---------- los datos «de la copia» ----------
echo "== Preparar una base y un buzón =="
docker run -d --name ensayo-origen --network none -e POSTGRES_USER=skyway -e POSTGRES_DB=skyway -e POSTGRES_PASSWORD=x "$IMG_PG" >/dev/null
esperar_base ensayo-origen postgres
docker exec ensayo-origen psql -U skyway -d skyway -q -c "create schema otro; create table clientes (id serial primary key, nombre text);
  insert into clientes (nombre) select 'cliente ' || g from generate_series(1, 250) g; create table otro.\"Con Mayúsculas\" as select 1 as a;"
docker exec ensayo-origen pg_dump -U skyway -d skyway --no-owner --no-acl > "$TMP/base.sql"
gzip -c "$TMP/base.sql" > "$TMP/base"
{ sed 's/^COPY public.clientes /COPY public.no_existe /' "$TMP/base.sql"; } | gzip -c > "$TMP/base-rota"
head -c 900 "$TMP/base" > "$TMP/base-cortada"
docker rm -fv ensayo-origen >/dev/null

mkdir -p "$TMP/etc" "$TMP/datos"
chown 2000:2000 "$TMP/etc" "$TMP/datos"
chmod 750 "$TMP/datos"
docker run -d --name ensayo-origen --network none -e STALWART_RECOVERY_ADMIN=admin:clave-de-la-copia \
  -v "$TMP/etc:/etc/stalwart" -v "$TMP/datos:/var/lib/stalwart" "$IMG_CORREO" >/dev/null
lista() { local i; for i in $(seq 1 60); do docker exec ensayo-origen curl -fsS -o /dev/null http://127.0.0.1:8080/healthz/ready 2>/dev/null && return 0; sleep 1; done; return 1; }
jmap() { # jmap <usuario:clave> <llamadas>
  jq -cn --argjson m "$2" '{using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:stalwart:jmap"], methodCalls: $m}' \
    | docker exec -i ensayo-origen curl -sS -u "$1" -H 'Content-Type: application/json' -d @- http://127.0.0.1:8080/jmap
}
lista
jmap admin:clave-de-la-copia '[["x:Bootstrap/set", {"update": {"singleton": {"defaultHostname": "mail.prueba-copias.es", "defaultDomain": "prueba-copias.es",
  "requestTlsCertificate": false, "generateDkimKeys": false, "tracer": {"@type": "Stdout", "ansi": false, "buffered": false}}}}, "b"]]' >/dev/null
docker restart ensayo-origen >/dev/null
lista
dominio="$(jmap admin:clave-de-la-copia '[["x:Domain/query", {"filter": {"name": "prueba-copias.es"}}, "d"]]' | jq -r '.methodResponses[0][1].ids[0]')"
for nombre in soporte vacio; do
  cuenta="$(jmap admin:clave-de-la-copia "$(jq -cn --arg n "$nombre" --arg d "$dominio" '[["x:Account/set", {create: {a: {"@type": "User", name: $n, domainId: $d,
    credentials: {"0": {"@type": "Password", secret: "Clave-larga-de-prueba-88"}}, roles: {"@type": "User"}, permissions: {"@type": "Inherit"},
    aliases: {}, quotas: {}, encryptionAtRest: {"@type": "Disabled"}, memberGroupIds: {}}}}, "a"]]')" | jq -r '.methodResponses[0][1].created.a.id')"
  [[ "$nombre" == soporte ]] || continue
  yo="soporte@prueba-copias.es:Clave-larga-de-prueba-88"
  entrada="$(jmap "$yo" "$(jq -cn --arg c "$cuenta" '[["Mailbox/get", {accountId: $c, ids: null, properties: ["role"]}, "m"]]')" \
    | jq -r '.methodResponses[0][1].list[] | select(.role == "inbox") | .id')"
  jmap "$yo" "$(jq -cn --arg c "$cuenta" --arg m "$entrada" '[["Email/set", {accountId: $c, create: {e: {mailboxIds: {($m): true}, subject: "ASUNTO-PRIVADO",
    from: [{email: "persona@ejemplo.es"}], bodyStructure: {type: "text/plain", partId: "1"}, bodyValues: {"1": {value: "Hola, ¿qué tal?"}}}}}, "e"]]')" \
    | jq -e '.methodResponses[0][1].created.e.id' >/dev/null
done
docker stop -t 30 ensayo-origen >/dev/null; docker rm -fv ensayo-origen >/dev/null
bien "Datos preparados"

volcado() { jq -cn --arg s "$1" --arg p "$2" '{tipo: "volcado", estado: "ok", proyecto: "prj_a", servicio: "svc_a", plantilla: $p, versionPlantilla: "16.10-alpine3.22",
  contenedores: ["no-existe"], snapshot: $s, ruta: "/v.sql.gz", restaurar: "psql -U skyway -d skyway -q -v ON_ERROR_STOP=0"}'; }
manifiesto() { # manifiesto <volcado> [serie]
  jq -n --argjson v "$1" --arg img "$IMG_CORREO" --arg serie "${2:-1}" '{elementos: [$v,
    {tipo: "volumen", origen: "mailway", rol: "motor-config", nombre: "etc", snapshot: "etc", estado: "ok", bytes: 1000},
    {tipo: "volumen", origen: "mailway", rol: "motor-datos", nombre: "datos", snapshot: "datos", estado: "ok", bytes: 1000}],
    mailway: {motor: {serie: $serie, imagen: $img}}}' > "$MANIFIESTO"
}
ultimo() { printf '%s' "${ENSAYO_DETALLE[-1]:-}"; }
falla_con() { local texto="$1"; shift; if "$@"; then return 1; fi; [[ "$(ultimo)" == *"$texto"* ]] || { echo "    $(ultimo)"; return 1; }; }

echo "== Base de datos =="
manifiesto "$(volcado base postgres)"; empezar
comprobar "La base se carga" ensayar_proyecto prj_a
comprobar "y se cuentan sus tablas y filas" test "$(ultimo)" = "Base svc_a cargada sin errores (tablas: 2; filas: 251)."
manifiesto "$(volcado base-rota postgres)"; empezar
comprobar "Un volcado con errores de SQL falla" falla_con "la carga ha fallado" ensayar_proyecto prj_a
comprobar "sin enseñar datos de las filas" bash -c '[[ "$1" != *"cliente "* ]]' _ "$(ultimo)"
manifiesto "$(volcado base-cortada postgres)"; empezar
comprobar "Un volcado cortado falla" falla_con "la carga ha fallado" ensayar_proyecto prj_a
manifiesto "$(volcado base mysql)"; empezar
comprobar "Otro motor se rechaza" falla_con "solo carga PostgreSQL" ensayar_proyecto prj_a
comprobar "Un proyecto sin bases se rechaza" falla_con "no tiene el volcado" ensayar_proyecto prj_b

echo "== Correo =="
manifiesto "$(volcado base postgres)"; empezar
comprobar "El buzón se abre" ensayar_buzon soporte@prueba-copias.es
echo "    $(ultimo)"
comprobar "con sus carpetas y su mensaje" bash -c '[[ "$1" =~ ^Buzón\ soporte@prueba-copias.es\ abierto\ \(carpetas:\ [1-9][0-9]*\;\ mensajes:\ 1\) ]]' _ "$(ultimo)"
comprobar "sin enseñar el contenido" bash -c '[[ "$1" != *ASUNTO* && "$1" != *persona@* ]]' _ "$(ultimo)"
comprobar "La carpeta restaurada recupera su propietario y sus permisos" test "$(stat -c '%u:%g %a' "$ENSAYO_DIR/datos")" = '2000:2000 750'
comprobar "El motor del ensayo no tiene red" test "$(docker inspect -f '{{.HostConfig.NetworkMode}}' skyway-ensayo-correo)" = none
empezar; comprobar "Un buzón vacío no vale como ensayo" falla_con "ningún mensaje" ensayar_buzon vacio@prueba-copias.es
empezar; comprobar "Un buzón que no existe se dice" falla_con "no está en la copia" ensayar_buzon nadie@prueba-copias.es
manifiesto "$(volcado base postgres)" 0.15; empezar
comprobar "La serie 0.15 se rechaza" falla_con "0.16 o 1.x" ensayar_buzon soporte@prueba-copias.es

echo "== Web =="
# La imagen «en marcha» tiene el mismo nombre que la guardada en la copia, pero
# otro contenido: el ensayo no puede mover ese nombre.
web_de_prueba() { # web_de_prueba <etiqueta> <orden>
  printf 'FROM %s\nRUN mkdir /w && echo hola > /w/salud\nCMD %s\n' "busybox:stable" "$2" | docker build -q -t "$1" - >/dev/null
}
web_de_prueba ensayo-web-prueba:1 '["sh", "-c", "exec httpd -f -p $PORT -h /w"]'
docker save ensayo-web-prueba:1 > "$TMP/imagen-web.tar"
web_de_prueba ensayo-web-prueba:1 '["false"]'
docker save ensayo-web-prueba:1 > "$TMP/imagen-que-no-arranca.tar"
head -c 20000 "$TMP/imagen-web.tar" > "$TMP/imagen-cortada.tar"
en_uso="$(docker image inspect -f '{{.Id}}' ensayo-web-prueba:1)"
manifiesto_web() { # manifiesto_web <fichero> <ruta de comprobación>
  jq -n --arg s "$1" --arg r "$2" '{elementos: [{tipo: "imagen", estado: "ok", servicio: "svc_w", imagen: "ensayo-web-prueba:1", snapshot: $s, ruta: "/imagen.tar", bytes: 1000}],
    skyway: {inventario: {proyectos: [{servicios: [{id: "svc_w", puerto: 8123, salud: $r}]}]}}}' > "$MANIFIESTO"
}
manifiesto_web imagen-web.tar /salud; empezar
comprobar "La web arranca y responde" ensayar_web svc_w
comprobar "con su ruta y su código" bash -c '[[ "$1" == "Web svc_w arrancada desde la copia: /salud responde con HTTP 200 "* ]]' _ "$(ultimo)"
comprobar "La imagen en uso sigue siendo la misma" test "$(docker image inspect -f '{{.Id}}' ensayo-web-prueba:1)" = "$en_uso"
manifiesto_web imagen-web.tar /no-existe; empezar
comprobar "Una web que no encuentra su página falla" falla_con "HTTP 404" ensayar_web svc_w
manifiesto_web imagen-que-no-arranca.tar /salud; empezar
comprobar "Una web que se cierra al arrancar falla" falla_con "código 1" ensayar_web svc_w
manifiesto_web imagen-cortada.tar /salud; empezar
comprobar "Una imagen cortada falla" falla_con "no se ha podido cargar" ensayar_web svc_w
empezar; comprobar "Una web que no está en la copia se dice" falla_con "no tiene la imagen" ensayar_web svc_x
limpiar_ensayo
comprobar "No queda la imagen del ensayo" bash -c '! docker image inspect "$1" >/dev/null 2>&1' _ "$IMAGEN_WEB_ENSAYO"
docker image rm ensayo-web-prueba:1 >/dev/null

echo "== Código de una web =="
# Dos commits: el publicado es el primero; lo que se recupera los lleva todos.
git init -q -b main "$TMP/codigo"
git_de_prueba() { git -C "$TMP/codigo" -c user.email=p@p -c user.name=p "$@"; }
git_de_prueba commit -q --allow-empty -m uno; publicado="$(git_de_prueba rev-parse HEAD)"; git_de_prueba commit -q --allow-empty -m dos
mkdir -p "$TMP/web-codigo/repositorios/Prueba" "$TMP/web-cortada/repositorios/Prueba"
git_de_prueba bundle create --quiet "$TMP/web-codigo/repositorios/Prueba/web.bundle" --all
head -c 150 "$TMP/web-codigo/repositorios/Prueba/web.bundle" > "$TMP/web-cortada/repositorios/Prueba/web.bundle"
manifiesto_codigo() { # manifiesto_codigo <carpeta> <commit publicado>
  jq -n --arg s "$1" --arg c "$2" '{elementos: [{tipo: "repositorio", estado: "ok", proyecto: "prj_w", servicio: "svc_otro", repositorio: "Prueba/web", snapshot: $s, ruta: "/repositorios/Prueba/web.bundle"}],
    skyway: {inventario: {proyectos: [{id: "prj_w", servicios: [{id: "svc_w", repositorio: "prueba/Web", despliegue: {commit: $c}}, {id: "svc_sin", repositorio: null}]}]}}}' > "$MANIFIESTO"
}
manifiesto_codigo web-codigo "$publicado"; empezar
comprobar "El código se recupera, también si lo comparte con otro servicio del proyecto" ensayar_codigo svc_w
comprobar "con todos sus commits y el publicado" test "$(ultimo)" = "Código de prueba/Web recuperado: 2 commits, con el publicado (${publicado:0:7})."
manifiesto_codigo web-codigo 1111111111111111111111111111111111111111; empezar
comprobar "Si le falta el commit publicado, falla" falla_con "le falta el commit publicado (1111111)" ensayar_codigo svc_w
manifiesto_codigo web-cortada "$publicado"; empezar
comprobar "Un paquete cortado falla" falla_con "no se ha podido recuperar" ensayar_codigo svc_w
empezar; comprobar "Una web cuyo código no va en la copia no falla" ensayar_codigo svc_sin
comprobar "y se dice" test "$(ultimo)" = "La copia no lleva el código de la web svc_sin."
manifiesto_codigo web-codigo "$publicado"; empezar
comprobar "Una web que no arranca da el ensayo por fallido" falla_con "con el publicado" ensayar_la_web svc_w
comprobar "y aun así se comprueba su código" test "${#ENSAYO_DETALLE[@]}" = 2

echo "== Documentos =="
# Hace de Skyway: comprueba con qué ficheros se le llama. Leer un documento de
# verdad, con su clave y su huella, lo prueba server/test/copias-documento.test.ts.
mkdir -p "$TMP/imagen" "$TMP/panel/documentos"
cat > "$TMP/imagen/node" <<'EOF'
#!/bin/sh
[ "$1 $2" = "server/dist/tools/copias.js documento" ] && [ -z "$(ls /sys/class/net | grep -v lo)" ] || exit 1
[ -s "$DATA_DIR/skyway.db" ] && [ -s "$DATA_DIR/documentos.key" ] && [ -s "$DATA_DIR/documentos/$3" ] || exit 1
echo "{\"referencia\":\"$3\",\"ficheros\":[{\"clase\":\"original\",\"bytes\":7,\"sha256\":\"abc\"}]}"
EOF
chmod 755 "$TMP/imagen/node"
printf 'FROM alpine:3.22.2\nCOPY node /usr/local/bin/node\n' > "$TMP/imagen/Dockerfile"
docker build -q -t ensayo-skyway-falso "$TMP/imagen" >/dev/null
for f in skyway.db documentos.key documentos/DOC20260004; do echo dato > "$TMP/panel/$f"; done
IMAGEN_SKYWAY=ensayo-skyway-falso
jq -n '{elementos: [{tipo: "volumen", nombre: "panel", snapshot: "panel", estado: "ok"}], skyway: {volumenes: {datos: "panel"}}}' > "$MANIFIESTO"
empezar
comprobar "El documento se lee desde la copia" ensayar_documento DOC20260004
comprobar "con su tamaño y su huella" test "$(ultimo)" = "Documento DOC20260004 leído entero y con la huella correcta (original, 7 bytes, huella abc)."
empezar; comprobar "Un documento que no está se dice" falla_con "no se puede leer desde la copia" ensayar_documento DOC20260099
jq '.elementos = []' "$MANIFIESTO" > "$TMP/m" && mv "$TMP/m" "$MANIFIESTO"
empezar; comprobar "Una copia sin los datos del panel se dice" falla_con "no tiene los datos del panel" ensayar_documento DOC20260004

echo "== Limpieza =="
empezar; : > "$ENSAYO_DIR/resto"
docker run -d --label "$ETIQUETA_ENSAYO" --network none "$IMG_PG" sleep 600 >/dev/null
limpiar_ensayo
comprobar "No queda ningún contenedor" test -z "$(docker ps -aq --filter "label=$ETIQUETA_ENSAYO")"
comprobar "ni ningún fichero" test -z "$(ls "$ESTADO_DIR/trabajo")"

echo
if (( FALLOS == 0 )); then echo "Todo correcto."; else echo "$FALLOS comprobaciones han fallado."; exit 1; fi
