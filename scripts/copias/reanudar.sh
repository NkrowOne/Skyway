# shellcheck shell=bash
# Ningún servicio se queda en pausa ni parado por una copia. Lo que una copia
# suspende se apunta antes en el disco: si muere de golpe (kill -9, falta de
# memoria), nadie más sabría que está así por ella. Lo reanuda systemd en cuanto
# acaba la copia, bien o mal («skyway copias reanudar», el ExecStopPost de las
# unidades) y, si no hubiera podido, la copia siguiente.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

PAUSADOS=()
PARADOS=()

# apuntar_suspendidos <pausa|parado> <contenedor>…
apuntar_suspendidos() { printf "$1 %s\n" "${@:2}" >> "$ESTADO_DIR/suspendidos"; }

sigue_suspendido() {
  case "$1" in
    pausa) [[ "$(docker inspect -f '{{.State.Paused}}' "$2" 2>/dev/null)" == true ]];;
    parado) [[ "$(docker inspect -f '{{.State.Running}}' "$2" 2>/dev/null)" == false ]];;
  esac
}

# reanudar_uno <pausa|parado> <contenedor>: 1 si, tras dos intentos, sigue suspendido.
reanudar_uno() {
  local orden=unpause i
  if [[ "$1" == parado ]]; then orden=start; fi
  for i in 1 2; do
    docker "$orden" "$2" >/dev/null 2>&1 || true
    sigue_suspendido "$1" "$2" || return 0
    if [[ "$i" == 1 ]]; then sleep 1; fi
  done
  return 1
}

avisar_suspendidos() {
  warn "Siguen sin funcionar tras una copia:$1. Revísalos con «docker ps -a»."
  CFG_AVISO_URL='' notificar error "Tras una copia, hay servicios en pausa o parados que no se han podido reanudar:$1. Revísalos en el servidor con «docker ps -a»."
}

# Lo que ha suspendido esta misma copia.
reanudar_contenedores() {
  local c mal='' quedan=''
  (( ${#PAUSADOS[@]} + ${#PARADOS[@]} > 0 )) || return 0
  for c in ${PAUSADOS[@]+"${PAUSADOS[@]}"}; do reanudar_uno pausa "$c" || { mal+=" $c"; quedan+="pausa $c"$'\n'; }; done
  for c in ${PARADOS[@]+"${PARADOS[@]}"}; do reanudar_uno parado "$c" || { mal+=" $c"; quedan+="parado $c"$'\n'; }; done
  PAUSADOS=(); PARADOS=()
  # Solo quedan apuntados los que siguen mal: uno que ya funciona no se vuelve a parar en la copia siguiente.
  if [[ -n "$mal" ]]; then printf '%s' "$quedan" > "$ESTADO_DIR/suspendidos"; avisar_suspendidos "$mal"; else rm -f "$ESTADO_DIR/suspendidos"; fi
}

# Lo que dejó suspendido una copia que se cortó. Con el cerrojo tomado: no hay
# otra en marcha, así que nada de la lista está así a propósito.
reanudar_olvidados() {
  local tipo c mal='' quedan='' hubo=''
  [[ -s "$ESTADO_DIR/suspendidos" ]] || return 0
  while read -r tipo c; do
    if [[ "$tipo" == parado ]]; then
      mantenimiento_mailway quitar
      # La parada pudo quedarse a medias: Docker la termina aunque la copia ya no exista.
      docker stop -t 120 "$c" >/dev/null 2>&1 || true
    fi
    sigue_suspendido "$tipo" "$c" || continue
    hubo=1
    reanudar_uno "$tipo" "$c" || { mal+=" $c"; quedan+="$tipo $c"$'\n'; }
  done < "$ESTADO_DIR/suspendidos"
  if [[ -n "$mal" ]]; then printf '%s' "$quedan" > "$ESTADO_DIR/suspendidos"; avisar_suspendidos "$mal"; return 0; fi
  rm -f "$ESTADO_DIR/suspendidos"
  if [[ -n "$hubo" ]]; then
    warn "Una copia se cortó y dejó servicios en pausa o parados: ya funcionan otra vez."
    CFG_AVISO_URL='' notificar error "Una copia se cortó y dejó servicios en pausa o parados. Ya funcionan otra vez."
  fi
}

cmd_reanudar() {
  [[ -s "$ESTADO_DIR/suspendidos" ]] || return 0
  exigir_root; need jq; docker_disponible
  cargar_config
  exec 8>>"$ESTADO_DIR/cerrojo"
  # Con otra copia en marcha, la lista es suya.
  flock -w 30 8 || return 0
  localizar_skyway
  localizar_mailway
  reanudar_olvidados
}
