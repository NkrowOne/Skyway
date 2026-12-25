#!/usr/bin/env bash
#
# reiniciar.sh: el reinicio del servidor.
#
#   (sin nada)  Lo lanza cada noche skyway-reinicio-parches.timer, que instala
#               «skyway parches on»: si un parche exige reiniciar, avisa. No reinicia.
#   pedir       «skyway reiniciar servidor»: comprueba que hay una copia completa
#               reciente y deja programado el reinicio para dentro de unos segundos.
#   ahora       Lo que lanza «pedir»: espera a que no haya nada en marcha y reinicia.
#
# El servidor nunca se reinicia sin que alguien lo pida: el 23-12-2026 no volvió
# a arrancar a las 05:30 y nadie podía encenderlo desde el panel del proveedor.
# Se pide a una hora en la que esa persona esté disponible.
#
# unattended-upgrades sabe reiniciar a una hora fija, pero no mira qué hay en
# marcha: cortaría una copia externa a medias. Aquí se espera a que no haya
# ninguna copia, orden ni actualización, ni una copia a punto de empezar.
set -euo pipefail

RAIZ="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)"
# Las variables PARCHES_* existen para las pruebas; en un servidor no se definen.
PENDIENTE="${PARCHES_PENDIENTE:-/var/run/reboot-required}"
CERROJO_COPIAS="${PARCHES_CERROJO_COPIAS:-/var/lib/skyway-copias/cerrojo}"
CERROJO_ORDENES="${PARCHES_CERROJO_ORDENES:-/var/lib/skyway-ordenes/cerrojo}"
CERROJO_ACTUALIZACION="${PARCHES_CERROJO_ACTUALIZACION:-$RAIZ/.git/skyway-update.lock}"
ESTADO_COPIAS="${PARCHES_ESTADO_COPIAS:-/var/lib/skyway-copias/estado.json}"
MARCA_AVISO="${PARCHES_MARCA_AVISO:-/var/lib/skyway-parches/avisado}"
INTENTOS="${PARCHES_INTENTOS:-10}"
PAUSA="${PARCHES_PAUSA:-60}"
APAGADO="${PARCHES_APAGADO:-600}"
# Una copia que empiece antes de este plazo coincidiría con el arranque.
MARGEN_COPIA_S=2700
# Sin una copia completa más reciente que esto no se reinicia.
COPIA_MAXIMA_S=7200
# El mismo reinicio pendiente se recuerda como mucho una vez por semana.
RECORDAR_S=604800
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

# Si la última copia externa es completa y reciente. La de cada hora no basta:
# no lleva las bases ni los ficheros de las webs, y la del correo puede llevar
# horas fallando aunque la del panel vaya bien. Sin copias externas en este
# servidor no hay nada que exigir.
copia_reciente() {
  [[ -f "$ESTADO_COPIAS" ]] || return 0
  jq -e --argjson desde "$(( $(date +%s) - COPIA_MAXIMA_S ))" \
    '.ultima | .alcance == "todo" and (.resultado // "fallida") != "fallida" and (.fin | fromdateiso8601) >= $desde' \
    "$ESTADO_COPIAS" >/dev/null 2>&1
}

avisar_pendiente() {
  if [[ ! -e "$PENDIENTE" ]]; then rm -f "$MARCA_AVISO"; info "Ningún parche exige reiniciar."; return 0; fi
  info "Un parche de seguridad exige reiniciar el servidor. Para hacerlo: sudo skyway reiniciar servidor."
  if [[ -e "$MARCA_AVISO" ]] && (( $(date +%s) - $(stat -c %Y "$MARCA_AVISO") < RECORDAR_S )); then return 0; fi
  avisar info "Un parche de seguridad ya instalado necesita reiniciar el servidor en los próximos 14 días. Elige una hora con acceso al panel del proveedor y ejecuta «sudo skyway reiniciar servidor»."
  mkdir -p "$(dirname "$MARCA_AVISO")" && : > "$MARCA_AVISO"
}

pedir() {
  if ! copia_reciente; then
    info "No se reinicia: hace falta una copia externa completa de menos de $((COPIA_MAXIMA_S / 3600)) horas, por si el servidor no volviera a arrancar. Hazla con «sudo skyway copias copia» y vuelve a pedirlo."
    return 1
  fi
  # Aparte: el reinicio sigue adelante aunque se cierre la consola desde la que se pide.
  if ! systemd-run --quiet --collect --unit=skyway-reinicio-servidor --on-active=20 /bin/bash "$(readlink -f "${BASH_SOURCE[0]}")" ahora; then
    info "No se ha podido programar el reinicio. Puede que ya haya uno pedido: systemctl status skyway-reinicio-servidor.timer."
    return 1
  fi
  info "El servidor se reinicia en menos de un minuto, cuando no haya copias, órdenes ni actualizaciones en curso. Si no vuelve en 10 minutos, revísalo en el panel del proveedor."
}

reiniciar_ahora() {
  local i
  for (( i = 1; i <= INTENTOS; i++ )); do
    comprobar
    if [[ -z "$OCUPADO" ]]; then
      info "Se reinicia el servidor."
      avisar info "El servidor se reinicia porque se ha pedido. Las webs y el correo vuelven en unos minutos. Si no vuelven en 10, revísalo en el panel del proveedor."
      systemctl reboot
      # La orden vuelve enseguida: se sigue aquí, con los cerrojos tomados, hasta que el apagado corta el script.
      sleep "$APAGADO"
      return 0
    fi
    info "Reinicio en espera: $OCUPADO."
    if (( i < INTENTOS )); then sleep "$PAUSA"; fi
  done
  avisar error "El servidor no se ha reiniciado como se había pedido: $OCUPADO. Vuelve a pedirlo cuando termine."
}

main() {
  [[ "$(id -u)" == 0 ]] || { info "Necesita permisos de administrador del sistema."; exit 1; }
  case "${1:-}" in
    '') avisar_pendiente;;
    pedir) pedir;;
    ahora) reiniciar_ahora;;
    *) info "Uso: reiniciar.sh [pedir | ahora]"; exit 1;;
  esac
}

main "$@"; exit $?
