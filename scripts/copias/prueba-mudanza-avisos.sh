#!/usr/bin/env bash
#
# Los avisos entre los dos servidores de una mudanza (`mudanza.sh`): qué hace
# cada lado con uno de otro intento, repetido, atrasado o de otra pieza. Es lo
# que impide que la misma pieza trabaje en los dos. Sin Docker ni almacén: restic
# se sustituye por un fichero. Tarda segundos.
#
#   bash scripts/copias/prueba-mudanza-avisos.sh
set -euo pipefail

AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ALMACEN="$TMP/avisos.jsonl"

# Lo que mudanza.sh toma de copias.sh.
die() { printf '%s\n' "$*" >&2; exit 1; }

# shellcheck source=scripts/copias/mudanza.sh
source "$AQUI/mudanza.sh"

# El almacén: una línea por aviso, con las etiquetas que pone `mensaje_enviar`.
CAIDO=0
restic_() {
  [[ "$CAIDO" == 0 ]] || return 1
  [[ "$1" != -- ]] || shift
  local orden="$1" etiquetas='' filtro='' x; shift
  case "$orden" in
    backup)
      cat >/dev/null
      while [[ $# -gt 0 ]]; do if [[ "$1" == --tag ]]; then etiquetas="$2"; fi; shift; done
      jq -nc --arg t "$etiquetas" --arg f "$(date -u +%FT%T.%NZ)" --arg id "$RANDOM$RANDOM$RANDOM" \
        '{id: $id, time: $f, tags: ($t | split(","))}' >> "$ALMACEN";;
    snapshots)
      while [[ $# -gt 0 ]]; do if [[ "$1" == --tag ]]; then filtro="$2"; fi; shift; done
      jq -sc --arg f "$filtro" '($f | split(",")) as $f | map(select(($f - .tags) == []))' "$ALMACEN";;
    forget)
      x="$(printf '%s\n' "$@" | jq -Rn '[inputs]')"
      jq -c --argjson fuera "$x" 'select(.id as $i | $fuera | index($i) | not)' "$ALMACEN" > "$ALMACEN.n"
      mv "$ALMACEN.n" "$ALMACEN";;
  esac
}

TOTAL=0 FALLOS=0
bien() { TOTAL=$((TOTAL + 1)); printf '  ✓ %s\n' "$1"; }
mal() { TOTAL=$((TOTAL + 1)); FALLOS=$((FALLOS + 1)); printf '  ✗ %s\n' "$1"; }
# atiende|ignora <qué se comprueba> <intento o vacío> <fase…>: con 0 minutos mira una vez.
atiende() { local que="$1"; shift; if esperar_mensaje 0 "$@"; then bien "$que"; else mal "$que"; fi; }
ignora() { local que="$1"; shift; if esperar_mensaje 0 "$@"; then mal "$que"; else bien "$que"; fi; }
# shellcheck disable=SC2034 # lo lee `mensaje_enviar`
avisa() { INTENTO="$1"; shift; mensaje_enviar "$@"; }
# La orden pone el identificador del proyecto al leerlo del panel.
# shellcheck disable=SC2034 # lo leen `mensajes` y `mensaje_enviar`
pieza() { leer_pieza "$1"; [[ "$PIEZA" == correo ]] || PIEZA_ID="prj_$1"; }
empezar() { : > "$ALMACEN"; pieza "$1"; }

# shellcheck disable=SC2034 # la lee `esperar_mensaje`
MUDANZA_PAUSA=0
printf 'Avisos entre los dos servidores\n'

empezar mi-web
ignora 'Sin avisos no se empieza' '' espera
avisa nuevo espera ip:10.0.0.2
atiende 'El servidor nuevo que espera se atiende' '' espera
[[ "$(del_mensaje intento) $(del_mensaje ip)" == 'nuevo 10.0.0.2' ]] && bien 'Con su intento y su dirección' || mal 'Con su intento y su dirección'

empezar mi-web
for fase in espera pedido preparado copia listo hecho; do avisa viejo "$fase"; done
ignora 'Un traslado ya terminado no vuelve a empezar' '' espera
avisa nuevo espera ip:10.0.0.2
atiende 'El intento nuevo se atiende aunque queden avisos del anterior' '' espera
[[ "$(del_mensaje intento)" == nuevo ]] && bien 'Y es el nuevo' || mal 'Y es el nuevo'
ignora 'El «preparado» del intento anterior no detiene nada' nuevo preparado
ignora 'La copia final del intento anterior no se restaura' nuevo copia retirado
ignora 'El «listo» del intento anterior no cambia las direcciones' nuevo listo fallo retirado
avisa viejo fallo
ignora 'Un «fallo» atrasado del anterior no vuelve a arrancar el origen' nuevo listo fallo retirado

empezar mi-web
avisa nuevo espera; avisa nuevo pedido; avisa nuevo pedido; avisa nuevo preparado; avisa nuevo pedido
atiende 'Un aviso repetido no hace retroceder el traslado' nuevo preparado
avisa nuevo copia datos:a; avisa nuevo cancelado; avisa nuevo copia datos:a
ignora 'Una copia repetida después de cancelar no se restaura' nuevo copia
atiende 'Lo cancelado sigue cancelado' nuevo cancelado

empezar otra-web
avisa nuevo listo
pieza mi-web
ignora 'El aviso de otra web no vale para esta' nuevo listo
pieza correo
ignora 'Ni para el correo' nuevo listo

empezar mi-web
avisa nuevo espera
CAIDO=1
ignora 'Con el almacén caído no se atiende nada' nuevo espera
if ( mensaje_enviar listo ) 2>/dev/null; then mal 'Y un aviso que no sale detiene la orden'; else bien 'Y un aviso que no sale detiene la orden'; fi
CAIDO=0
pieza otra-web; avisa nuevo espera; pieza mi-web
retirar_mensajes
ignora 'Al terminar se retiran los avisos de la pieza' '' espera
pieza otra-web
atiende 'Sin tocar los de otra' '' espera

printf '\n%s comprobaciones, %s fallos\n' "$TOTAL" "$FALLOS"
(( FALLOS == 0 ))
