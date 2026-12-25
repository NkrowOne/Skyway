# shellcheck shell=bash
# Ningún servicio se queda en pausa ni parado por una copia. Lo que una copia
# suspende se apunta antes en el disco: si muere de golpe (kill -9, falta de
# memoria), nadie más sabría que está así por ella. Lo reanuda systemd en cuanto
# acaba la copia, bien o mal («skyway copias reanudar», el ExecStopPost de las
# unidades), o al volver el servidor si se apagó a mitad y, si no hubiera podido,
# la copia siguiente.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

PAUSADOS=()
PARADOS=()
# De PAUSADOS, cómo se suelta cada uno: su grupo de control o «docker unpause».
CONGELADOS=()
EN_PAUSA=()

# ---------- congelar ----------

# «docker unpause» deja un contenedor con comprobación de salud en «unhealthy»
# hasta la siguiente (15 o 30 s) y Traefik lo quita de su lista ese tiempo: 0,4 s
# de pausa eran 30 s de errores 503. Por eso se congela su grupo de control sin
# pasar por Docker, que hace lo mismo por debajo pero tocando la salud.

# grupo_de <contenedor>: el fichero del núcleo que lo congela (cgroup v1 o v2).
grupo_de() {
  local id pid control ruta resto v2=''
  read -r id pid < <(docker inspect -f '{{.Id}} {{.State.Pid}}' "$1" 2>/dev/null) || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ && -r "/proc/$pid/cgroup" ]] || return 1
  while IFS=: read -r _ control ruta; do
    # Solo el grupo del propio contenedor: nunca uno que comparta con el servidor.
    [[ "$ruta" == *"$id"* ]] || continue
    # Entero, aunque su proceso principal esté en un subgrupo.
    resto="${ruta#*"$id"}"; ruta="${ruta%"$resto"}${resto%%/*}"
    if [[ ",$control," == *,freezer,* && -w "/sys/fs/cgroup/freezer$ruta/freezer.state" ]]; then printf '%s' "/sys/fs/cgroup/freezer$ruta/freezer.state"; return 0; fi
    if [[ -z "$control" && -w "/sys/fs/cgroup$ruta/cgroup.freeze" ]]; then v2="/sys/fs/cgroup$ruta/cgroup.freeze"; fi
  done < "/proc/$pid/cgroup"
  [[ -n "$v2" ]] && printf '%s' "$v2"
}

poner_grupo() {
  local valor="$2"
  if [[ "$1" == */freezer.state ]]; then if [[ "$2" == 1 ]]; then valor=FROZEN; else valor=THAWED; fi; fi
  printf '%s' "$valor" 2>/dev/null > "$1"
}

# Congelado, o a medio congelar: hay que soltarlo.
grupo_congelado() {
  case "$1" in
    */freezer.state) [[ "$(cat "$1" 2>/dev/null)" == FR* ]];;
    *) [[ "$(cat "$1" 2>/dev/null)" == 1 ]];;
  esac
}

# Ningún proceso del grupo sigue trabajando.
grupo_quieto() {
  case "$1" in
    */freezer.state) [[ "$(cat "$1" 2>/dev/null)" == FROZEN ]];;
    *) grep -qx 'frozen 1' "${1%/*}/cgroup.events" 2>/dev/null;;
  esac
}

# suspender <contenedor>…: todos a la vez, y vuelve cuando ya no trabaja ninguno. 1 si
# no se ha podido; en ese caso también hay que llamar a reanudar_contenedores.
# SUSPENDIDO_DESDE es el instante en que empieza, en millonésimas.
SUSPENDIDO_DESDE=0
suspender() {
  local c g i
  local -a grupos=() sin_grupo=()
  for c in "$@"; do
    if g="$(grupo_de "$c")"; then grupos+=("$g"); else sin_grupo+=("$c"); fi
  done
  apuntar_suspendidos pausa "$@"
  PAUSADOS+=("$@"); CONGELADOS+=(${grupos[@]+"${grupos[@]}"}); EN_PAUSA+=(${sin_grupo[@]+"${sin_grupo[@]}"})
  # shellcheck disable=SC2034 # la lee horaria-correo.sh
  SUSPENDIDO_DESDE="${EPOCHREALTIME/[.,]/}"
  for g in ${grupos[@]+"${grupos[@]}"}; do poner_grupo "$g" 1 || return 1; done
  if (( ${#sin_grupo[@]} > 0 )); then docker pause "${sin_grupo[@]}" >/dev/null 2>&1 || return 1; fi
  for g in ${grupos[@]+"${grupos[@]}"}; do
    for ((i = 0; ; i++)); do
      grupo_quieto "$g" && break
      (( i < 500 )) || return 1
      # En cgroup v1, uno que no acaba de congelarse necesita que se le repita.
      if [[ "$g" == */freezer.state ]]; then poner_grupo "$g" 1 || return 1; fi
      sleep 0.01
    done
  done
}

# Lo contrario, también a la vez y sin preguntar nada a Docker: cada consulta alargaría la pausa.
soltar() {
  local g
  for g in ${CONGELADOS[@]+"${CONGELADOS[@]}"}; do poner_grupo "$g" 0 || true; done
  if (( ${#EN_PAUSA[@]} > 0 )); then docker unpause "${EN_PAUSA[@]}" >/dev/null 2>&1 || true; fi
  CONGELADOS=(); EN_PAUSA=()
}

en_pausa() { [[ "$(docker inspect -f '{{.State.Paused}}' "$1" 2>/dev/null)" == true ]]; }
congelado() { local g; g="$(grupo_de "$1")" && grupo_congelado "$g"; }

# ---------- lo apuntado ----------

# apuntar_suspendidos <pausa|parado> <contenedor>…: antes de tocarlos, y en el disco
# de verdad (un corte de corriente se llevaría lo que siga en memoria).
apuntar_suspendidos() {
  printf "$1 %s\n" "${@:2}" >> "$ESTADO_DIR/suspendidos"
  sync "$ESTADO_DIR/suspendidos" "$ESTADO_DIR" 2>/dev/null || true
}

sigue_suspendido() {
  case "$1" in
    pausa) congelado "$2" || en_pausa "$2";;
    parado) [[ "$(docker inspect -f '{{.State.Running}}' "$2" 2>/dev/null)" == false ]];;
  esac
}

# reanudar_uno <pausa|parado> <contenedor>: 1 si, tras dos intentos, sigue suspendido.
reanudar_uno() {
  local g i
  for i in 1 2; do
    sigue_suspendido "$1" "$2" || return 0
    if [[ "$1" == parado ]]; then docker start "$2" >/dev/null 2>&1 || true
    else
      # Lo que detuvo Docker lo suelta Docker: congela el mismo grupo y, si se
      # adelanta otro, cree para siempre que sigue en pausa.
      if en_pausa "$2"; then docker unpause "$2" >/dev/null 2>&1 || true; fi
      if g="$(grupo_de "$2")" && grupo_congelado "$g"; then poner_grupo "$g" 0 || true; fi
    fi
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
  soltar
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
      # Si se estaba rehaciendo su almacén (borrado-correo.sh), antes se detiene:
      # los dos a la vez sobre el mismo volumen podrían perder correo.
      docker rm -f mailway-almacen >/dev/null 2>&1 || true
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

# ---------- al volver el servidor ----------

# Lo que detuvo una copia, Docker no lo arranca tras un corte de corriente: para él,
# alguien lo paró a propósito. El correo seguiría así hasta la copia siguiente.
UNIDAD_ARRANQUE='skyway-copias-arranque'

# instalar_unidad_arranque <ExecStart sin la orden>
instalar_unidad_arranque() {
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD_ARRANQUE.service" 644 <<EOF
# Generado por «skyway copias activar» o «preparar»: no lo edites a mano.
[Unit]
Description=Reanudar lo que dejó parado una copia al apagarse el servidor
After=docker.service
ConditionFileNotEmpty=${ESTADO_DIR//%/%%}/suspendidos

[Service]
Type=oneshot
User=root
ExecStart=$1 reanudar --auto
TimeoutStartSec=10min

[Install]
WantedBy=multi-user.target
EOF
  systemctl enable "$UNIDAD_ARRANQUE.service" >/dev/null 2>&1 || warn "No se ha podido activar la reanudación de los servicios al arrancar el servidor."
}

quitar_unidad_arranque() {
  [[ -f "$SYSTEMD_DIR/$UNIDAD_ARRANQUE.service" ]] || return 0
  systemctl disable "$UNIDAD_ARRANQUE.service" >/dev/null 2>&1 || true
  rm -f "${SYSTEMD_DIR:?}/${UNIDAD_ARRANQUE:?}.service"
}
