#!/usr/bin/env bash
# Reinicia Docker de verdad, con Skyway y Traefik en marcha, y comprueba que
# vuelve todo lo que estaba encendido. El 23-12-2026 el servidor se reinició y
# volvió sin Traefik: ninguna web respondió en más de dos horas.
#
#   IMAGEN=<imagen del panel> bash scripts/reinicio/prueba-real.sh
#
# Usa el docker-compose.yml del repositorio con sus nombres reales: no se puede
# ejecutar donde haya un Skyway. REINICIAR es la orden que reinicia Docker.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${IMAGEN:?Indica en IMAGEN la imagen del panel ya construida}"
REINICIAR="${REINICIAR:-sudo systemctl restart docker}"
PROYECTO=reinicio-prueba
T="$(mktemp -d)"
SUELTOS=(reinicio-normal reinicio-marcado reinicio-parado)

if docker ps -a --format '{{.Names}}' | grep -qxE 'skyway|skyway-traefik'; then
  echo "Aquí ya hay un Skyway: esta prueba reinicia Docker y usa los mismos nombres." >&2; exit 1
fi

# Sin las etiquetas del panel, Traefik no pide ningún certificado a Let's Encrypt.
# Sus puertos los elige Docker: algunas máquinas de GitHub ya tienen el 443
# ocupado, y la prueba habla con Traefik por la red interna.
cat > "$T/imagen.yml" <<YML
services:
  skyway: {image: "$IMAGEN", build: !reset null, labels: !reset null}
  medidor: {image: "$IMAGEN", build: !reset null}
  sftp: {image: "$IMAGEN", build: !reset null}
  traefik: {ports: !override ["127.0.0.1::80", "127.0.0.1::443"]}
YML
componer() { docker compose -p "$PROYECTO" -f docker-compose.yml -f "$T/imagen.yml" "$@"; }
limpiar() {
  local r=$?
  if (( r != 0 )); then docker ps -a || true; docker logs --tail 40 skyway || true; docker logs --tail 10 skyway-traefik || true; fi
  docker rm -f "${SUELTOS[@]}" >/dev/null 2>&1 || true
  componer down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$T"
}
trap limpiar EXIT

fallo() { echo "FALLO: $*" >&2; exit 1; }
bien() { echo "  bien: $*"; }
# esperar <segundos> <qué> <orden…>
esperar() {
  local tope="$1" que="$2" i; shift 2
  for (( i = 0; i < tope; i++ )); do if "$@" >/dev/null 2>&1; then bien "$que (${i} s)"; return 0; fi; sleep 1; done
  fallo "$que: no ha ocurrido en $tope s"
}
en_marcha() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }
panel() { docker exec skyway curl -fsS -m 3 http://127.0.0.1:4000/api/health; }
# Traefik contesta 404 a un nombre que no conoce: la entrada está abierta.
entrada() { [[ "$(docker exec skyway curl -s -m 3 -o /dev/null -w '%{http_code}' -H 'Host: nadie.invalid' http://skyway-traefik/)" == 404 ]]; }
registro_nuevo() { docker exec skyway sh -c 'test -e /registro-visitas/accesos.log && ! grep -q prueba-de-reinicio /registro-visitas/accesos.log && ! ls /registro-visitas | grep -q contando'; }
# El escudo de las webs corta un ataque de prueba (docs/ESCUDO.md).
escudo() { docker exec skyway-traefik sh /escudo/sonda.sh; }
suelto() { docker run -d --name "$1" --restart unless-stopped --entrypoint sleep "$IMAGEN" 3600 >/dev/null; }

echo "== Skyway y Traefik, en marcha"
componer up -d --no-build
esperar 90 "el panel responde" panel
esperar 30 "la entrada responde" entrada
esperar 120 "el escudo protege" escudo

echo "== Uno parado a propósito, otro que Docker cree parado y otro normal"
for c in "${SUELTOS[@]}"; do suelto "$c"; done
docker stop -t 0 reinicio-parado >/dev/null
parado_a="$SECONDS"
docker kill -s CONT reinicio-marcado >/dev/null
en_marcha reinicio-marcado || fallo "la señal no debía parar el contenedor"

echo "== Skyway lee las visitas, como cada minuto"
docker exec skyway sh -c 'echo "{\"prueba\":\"prueba-de-reinicio\"}" >> /registro-visitas/accesos.log'
esperar 90 "Traefik abre otro registro" registro_nuevo

# Lo parado más de tres minutos antes del reinicio no se enciende (MARGEN_PARADA_MS).
falta=$(( 200 - (SECONDS - parado_a) ))
if (( falta > 0 )); then sleep "$falta"; fi

echo "== Reinicio de Docker"
$REINICIAR
esperar 60 "Docker responde" docker info
esperar 30 "Traefik vuelve por su cuenta" en_marcha skyway-traefik
esperar 60 "el panel responde" panel
esperar 30 "la entrada responde" entrada
esperar 120 "el escudo vuelve a proteger" escudo
esperar 20 "vuelve el normal" en_marcha reinicio-normal
esperar 90 "Skyway enciende el que Docker daba por parado" en_marcha reinicio-marcado
if en_marcha reinicio-parado; then fallo "se ha encendido el que estaba parado a propósito"; fi
bien "el parado a propósito sigue parado"

echo "== Traefik falla por su cuenta"
antes="$(docker inspect -f '{{.State.StartedAt}}' skyway-traefik)"
docker run --rm --privileged --pid host --entrypoint sh "$IMAGEN" -c "kill -9 $(docker inspect -f '{{.State.Pid}}' skyway-traefik)"
otro_arranque() { en_marcha skyway-traefik && [[ "$(docker inspect -f '{{.State.StartedAt}}' skyway-traefik)" != "$antes" ]]; }
esperar 30 "vuelve a arrancar" otro_arranque
esperar 30 "la entrada responde" entrada

echo "== Alguien para Traefik y se olvida"
docker stop -t 5 skyway-traefik >/dev/null
esperar 100 "Skyway lo enciende" en_marcha skyway-traefik
esperar 30 "la entrada responde" entrada

echo "Todo vuelve tras un reinicio."
