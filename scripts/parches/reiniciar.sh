#!/usr/bin/env bash
#
# reiniciar.sh: reinicia el servidor si un parche de seguridad lo exige. Lo
# lanza skyway-reinicio-parches.timer, que instala «skyway parches on»
# (scripts/skyway).
#
# unattended-upgrades sabe reiniciar a una hora fija, pero no mira qué hay en
# marcha: cortaría una copia externa a medias. Aquí se espera a que no haya
# ninguna copia, orden ni actualización, ni una copia a punto de empezar. Si en
# hora y media no se puede, queda para la noche siguiente y se avisa.
set -euo pipefail

RAIZ="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)"
# Las variables PARCHES_* existen para las pruebas; en un servidor no se definen.
PENDIENTE="${PARCHES_PENDIENTE:-/var/run/reboot-required}"
CERROJO_COPIAS="${PARCHES_CERROJO_COPIAS:-/var/lib/skyway-copias/cerrojo}"
CERROJO_ORDENES="${PARCHES_CERROJO_ORDENES:-/var/lib/skyway-ordenes/cerrojo}"
CERROJO_ACTUALIZACION="${PARCHES_CERROJO_ACTUALIZACION:-$RAIZ/.git/skyway-update.lock}"
INTENTOS="${PARCHES_INTENTOS:-90}"
PAUSA="${PARCHES_PAUSA:-60}"
APAGADO="${PARCHES_APAGADO:-600}"
# Una copia que empiece antes de este plazo coincidiría con el arranque.
MARGEN_COPIA_S=2700
TAREAS=(skyway-copias.service skyway-copias-peticiones.service skyway-auto-update.service mailway-auto-update.service skyway-ordenes.service
  apt-daily-upgrade.service)

info() { printf '%s\n' "$*" >&2; }
avisar() {
  timeout 60 docker exec skyway node server/dist/tools/aviso.js --nivel "$1" --titulo 'Parches de seguridad del servidor' --mensaje "$2" >/dev/null 2>&1 \
    || info "No se ha podido enviar el aviso."
}

# Toma un cerrojo sin esperar. Si el fichero no existe, esa pieza no está instalada.
tomar() {
  local fd="$1" fichero="$2"
  [[ -f "$fichero" ]] || return 0
  eval "exec $fd>>\"\$fichero\""
  flock -n "$fd"
}
soltar() { exec 5>&- 6>&- 7>&-; }

# Deja en OCUPADO por qué no se puede reiniciar ahora, o nada. Si se puede, los
# tres cerrojos quedan tomados hasta el apagado: nada empieza entre medias.
OCUPADO=''
comprobar() {
  local u proxima segundos
  OCUPADO=''
  for u in "${TAREAS[@]}"; do
    # Un servicio «oneshot» en marcha figura como «activating».
    if [[ "$(systemctl is-active "$u" 2>/dev/null || true)" == activating ]]; then OCUPADO="${u%.service} está en marcha"; return 0; fi
  done
  proxima="$(systemctl show skyway-copias.timer -p NextElapseUSecRealtime --value 2>/dev/null || true)"
  if [[ -n "$proxima" ]] && segundos="$(date -d "$proxima" +%s 2>/dev/null)"; then
    if (( segundos - $(date +%s) < MARGEN_COPIA_S )); then OCUPADO="la copia externa empieza en menos de $((MARGEN_COPIA_S / 60)) minutos"; return 0; fi
  fi
  if ! tomar 5 "$CERROJO_COPIAS"; then OCUPADO="hay una copia o una restauración en curso"
  elif ! tomar 6 "$CERROJO_ORDENES"; then OCUPADO="hay una orden del panel en curso"
  elif ! tomar 7 "$CERROJO_ACTUALIZACION"; then OCUPADO="hay una actualización de Skyway en curso"; fi
  if [[ -n "$OCUPADO" ]]; then soltar; fi
}

main() {
  [[ "$(id -u)" == 0 ]] || { info "Necesita permisos de administrador del sistema."; exit 1; }
  if [[ ! -e "$PENDIENTE" ]]; then info "Ningún parche exige reiniciar."; return 0; fi
  local i
  for (( i = 1; i <= INTENTOS; i++ )); do
    comprobar
    if [[ -z "$OCUPADO" ]]; then
      info "Un parche de seguridad exige reiniciar: se reinicia el servidor."
      avisar info "El servidor se reinicia para terminar de aplicar los parches de seguridad. Las webs y el correo vuelven en unos minutos."
      systemctl reboot
      # La orden vuelve enseguida: se sigue aquí, con los cerrojos tomados, hasta que el apagado corta el script.
      sleep "$APAGADO"
      return 0
    fi
    info "Reinicio en espera: $OCUPADO."
    if (( i < INTENTOS )); then sleep "$PAUSA"; fi
  done
  avisar info "Un parche de seguridad exige reiniciar el servidor y esta noche no ha sido posible: $OCUPADO. Se vuelve a intentar la noche siguiente."
}

main "$@"; exit $?
