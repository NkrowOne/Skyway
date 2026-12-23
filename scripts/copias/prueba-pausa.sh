#!/usr/bin/env bash
# Prueba de la pausa de las copias (reanudar.sh) con Docker y el Traefik del
# servidor: detener un momento un contenedor con comprobación de salud no puede
# dejar su web sin servicio. La CI la ejecuta en copias.yml.
#
#   sudo bash scripts/copias/prueba-pausa.sh     # código 1 si algo falla
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$(id -u)" == 0 ]] || { echo "Ejecútala como root: congelar un contenedor lo exige." >&2; exit 2; }
IMG_WEB=python:3.14.11-alpine
IMG_TRAEFIK="$(sed -n 's/^ *image: \(traefik:.*\)$/\1/p' "$DIR/../../docker-compose.yml" | head -n 1)"
TMP="$(mktemp -d)"
RED=copias-prueba-pausa
WEB=copias-prueba-pausa-web
SIN_SALUD=copias-prueba-pausa-sin-salud
PROXY=copias-prueba-pausa-traefik
FALLOS=0
bien() { printf '  ✓ %s\n' "$*"; }
mal() { printf '  ✗ %s\n' "$*"; FALLOS=$((FALLOS + 1)); }
comprobar() { local t="$1"; shift; if "$@"; then bien "$t"; else mal "$t"; fi; }
limpiar() { docker rm -f "$WEB" "$SIN_SALUD" "$PROXY" >/dev/null 2>&1 || true; docker network rm "$RED" >/dev/null 2>&1 || true; }
trap 'limpiar; rm -rf "$TMP"' EXIT

# ---------- lo que reanudar.sh toma de copias.sh ----------
ESTADO_DIR="$TMP"
warn() { echo "! $*" >&2; }
notificar() { echo "$2" >> "$TMP/avisos"; }
mantenimiento_mailway() { :; }
# shellcheck source=scripts/copias/reanudar.sh
source "$DIR/reanudar.sh"

limpiar
docker network create "$RED" >/dev/null
# Cada comprobación de salud tarda 20 s en volver, como en los servicios del correo.
docker run -d --init --name "$WEB" --network "$RED" --health-cmd 'wget -qO- http://127.0.0.1/ >/dev/null' --health-interval 20s \
  --health-start-period 30s --health-start-interval 1s -l traefik.enable=true -l 'traefik.http.routers.w.rule=PathPrefix(`/`)' \
  -l traefik.http.services.w.loadbalancer.server.port=80 \
  "$IMG_WEB" sh -c '(while :; do date +%s >> /tmp/latido; sleep 0.05; done) & exec python3 -m http.server 80 --directory /tmp' >/dev/null
docker run -d --init --name "$SIN_SALUD" --network "$RED" "$IMG_WEB" sleep infinity >/dev/null
docker run -d --name "$PROXY" --network "$RED" -p 127.0.0.1::80 -v /var/run/docker.sock:/var/run/docker.sock:ro "$IMG_TRAEFIK" \
  --providers.docker=true --providers.docker.exposedbydefault=false --providers.docker.allowEmptyServices=true --entrypoints.web.address=:80 >/dev/null
URL="http://$(docker port "$PROXY" 80/tcp | head -n 1)/"
pedir() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$URL" 2>/dev/null || true; }
salud() { docker inspect -f '{{.State.Health.Status}}' "$WEB"; }
esperar_web() { local i; for ((i = 0; i < 45; i++)); do if [[ "$(salud) $(pedir)" == 'healthy 200' ]]; then return 0; fi; sleep 1; done; docker logs --tail 5 "$PROXY"; return 1; }
esperar_web || { echo "La web de prueba no responde." >&2; exit 1; }

# errores_al <orden>: cuántas peticiones fallan mientras se detiene la web y otro
# contenedor arranca (como restic en una copia: ahí Traefik relee la lista).
errores_al() {
  local n=0 pid
  { sleep 1; "$1"; docker run --rm "$IMG_WEB" true; sleep 6; } >/dev/null 2>&1 & pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [[ "$(pedir)" != 200 ]]; then n=$((n + 1)); fi
    sleep 0.1
  done
  wait "$pid" || n=$((n + 1000))
  echo "$n"
}
pausa_de_docker() { docker pause "$WEB"; sleep 0.4; docker unpause "$WEB"; }
pausa_de_la_copia() { suspender "$WEB" "$SIN_SALUD"; sleep 0.4; soltar; reanudar_contenedores; }
# Lo que lleva escrito, leído desde fuera: dentro de un contenedor detenido no se ejecuta nada.
latido() { stat -c %s "/proc/$(docker inspect -f '{{.State.Pid}}' "$WEB")/root/tmp/latido"; }

echo "== Traefik no deja de enviar visitas =="
comprobar "Con la pausa de la copia no falla ninguna petición" test "$(errores_al pausa_de_la_copia)" = 0
comprobar "ni cambia la salud del contenedor" test "$(salud)" = healthy
comprobar "Con «docker pause» fallan: la prueba detecta el problema" test "$(errores_al pausa_de_docker)" -gt 0
esperar_web || mal "La web no se recupera"

echo "== Detiene de verdad =="
suspender "$WEB" "$SIN_SALUD"
antes="$(latido)"; sleep 0.5
comprobar "Detenido, el contenedor no escribe nada" test "$(latido)" = "$antes"
comprobar "y se sabe que lo está" sigue_suspendido pausa "$WEB"
soltar; sleep 0.5
comprobar "Al reanudarlo, sigue donde estaba" test "$(latido)" -gt "$antes"
reanudar_contenedores
comprobar "sin nada apuntado" test ! -e "$TMP/suspendidos"

echo "== Una copia que se corta =="
( suspender "$WEB" "$SIN_SALUD" )
comprobar "Lo deja detenido y apuntado" sigue_suspendido pausa "$WEB"
reanudar_olvidados 2>/dev/null
comprobar "y se reanuda" test "$(pedir)" = 200
comprobar "el que no tiene comprobación de salud, también" docker exec "$SIN_SALUD" true
comprobar "con un aviso" test "$(wc -l < "$TMP/avisos")" = 1
docker pause "$WEB" >/dev/null; apuntar_suspendidos pausa "$WEB"
reanudar_olvidados 2>/dev/null
comprobar "También lo que detuvo «docker pause» (una copia de una versión anterior)" test "$(docker inspect -f '{{.State.Paused}}' "$WEB")" = false

echo "== Si el núcleo no deja congelar el grupo =="
( grupo_de() { return 1; }
  suspender "$WEB"; [[ "$(docker inspect -f '{{.State.Paused}}' "$WEB")" == true ]] || exit 1
  reanudar_contenedores; [[ "$(docker inspect -f '{{.State.Paused}}' "$WEB")" == false ]] ) \
  && bien "Usa «docker pause», y lo reanuda" || mal "Sin grupo de control no detiene o no reanuda"

echo
if (( FALLOS > 0 )); then echo "$FALLOS comprobaciones fallidas."; exit 1; fi
echo "Todo correcto."
