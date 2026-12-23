# shellcheck shell=bash
# Copia del correo cada hora, la segunda de «skyway copias horaria»: el motor,
# el webmail y el panel de Mailway. Con ella, si el servidor desaparece se pierde
# como mucho una hora de correo, y no hasta un día.
#
# La diaria para el motor mientras repasa sus ficheros. Cada hora eso no vale,
# así que aquí se hace una foto: se pausan a la vez todos los contenedores del
# correo, se deja aparte lo que hay en disco y se reanudan; la subida es de la
# foto, ya sin pausa. El motor guarda casi todo en ficheros que no cambian nunca
# (los .sst y .blob de RocksDB): basta con un enlace duro a cada uno. Lo que sí
# cambia (el registro de escritura y las bases de los paneles) ocupa poco y se
# copia. Es lo mismo que quedaría en el disco si el programa se cerrara de
# golpe en ese instante, que es el caso para el que RocksDB y SQLite están
# preparados. La pausa se mide y sale en el resultado.
#
# Lo que queda de una migración del motor (rol «motor-anterior») no cambia: va
# solo en la diaria.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# Más que esto no se copia con el correo en pausa: la copia falla, lo dice, y
# la diaria sigue cubriendo el correo.
FOTO_MAXIMO=$((1024 * 1024 * 1024))
FOTO_CARPETA='.foto-copias'
FOTOS=()

plan_horaria_correo() {
  plan_copia correo | jq -c 'select(.tipo == "config" or .tipo == "codigo"
    or (.tipo == "volumen" and .origen == "mailway" and .rol != "motor-anterior"))'
}

# La carpeta de la foto, junto a los datos del volumen: tiene que ser el mismo
# disco para poder enlazar. Docker la borra con el volumen.
carpeta_foto() {
  local mp
  mp="$(docker volume inspect -f '{{.Mountpoint}}' "$1" 2>/dev/null)" || return 1
  [[ "$mp" == */_data && -d "$mp" && ! -L "$mp" ]] || return 1
  printf '%s/%s' "${mp%/_data}" "$FOTO_CARPETA"
}

retirar_fotos() {
  local f
  for f in ${FOTOS[@]+"${FOTOS[@]}"}; do
    [[ "$f" == */"$FOTO_CARPETA" ]] && rm -rf "$f"
  done
  FOTOS=()
}

# Los ficheros de un volumen que pueden cambiar tras la pausa. $1 = carpeta, $2 = rol.
ficheros_vivos() {
  if [[ "$2" == motor-datos ]]; then
    find "$1" -type f ! -name '*.sst' ! -name '*.blob' "${@:3}"
  else
    find "$1" -type f "${@:3}"
  fi
}

# fotografiar_correo <líneas «volumen<TAB>rol»>: deja la foto de cada uno y, en
# PAUSA_FOTO, las milésimas que ha estado en pausa el correo.
PAUSA_FOTO=0
fotografiar_correo() {
  local fila vol rol foto datos id total=0 t0 fallo=''
  local -a ids=() filas=()
  mapfile -t filas <<< "$1"
  for fila in "${filas[@]}"; do
    IFS=$'\t' read -r vol rol <<< "$fila"
    foto="$(carpeta_foto "$vol")" || die "El volumen $vol no está en el disco de este servidor: su correo va solo en la copia diaria."
    FOTOS+=("$foto")
    rm -rf "$foto"
    datos="${foto%/*}/_data"
    # De paso, quedan en memoria: con el correo en pausa ya no se leen del disco.
    total=$((total + $(ficheros_vivos "$datos" "$rol" -printf '%b\n' | awk '{s += $1} END {printf "%d", s * 512}')))
    (( total <= FOTO_MAXIMO )) || die "El correo tiene $(bytes_legibles "$total") que copiar en pausa, más de lo previsto: va solo en la copia diaria."
    ficheros_vivos "$datos" "$rol" -exec cat {} + > /dev/null 2>&1 || true
    while read -r id _; do
      # Uno que ya estaba en pausa lo dejó así alguien: no se toca.
      if [[ -n "$id" && " ${ids[*]:-} " != *" $id "* && "$(docker inspect -f '{{.State.Paused}}' "$id" 2>/dev/null)" != true ]]; then ids+=("$id"); fi
    done < <(usuarios_volumen "$vol")
  done
  t0="${EPOCHREALTIME/[.,]/}"
  PAUSADOS=(${ids[@]+"${ids[@]}"})
  if (( ${#ids[@]} > 0 )); then apuntar_suspendidos pausa "${ids[@]}"; docker pause "${ids[@]}" >/dev/null 2>&1 || fallo="No se han podido pausar los contenedores del correo."; fi
  for fila in "${filas[@]}"; do
    [[ -z "$fallo" ]] || break
    IFS=$'\t' read -r vol rol <<< "$fila"
    foto="$(carpeta_foto "$vol")"; datos="${foto%/*}/_data"
    { cp -al "$datos" "$foto" && ficheros_vivos "$foto" "$rol" -delete \
      && ( cd "$datos" && ficheros_vivos . "$rol" -print0 | xargs -0r cp -a --parents -t "$foto" ); } 2> "$TRABAJO/foto.err" \
      || fallo="No se ha podido hacer la foto del volumen $vol: $(head -n 1 "$TRABAJO/foto.err")"
  done
  # shellcheck disable=SC2034 # la usa reanudar_contenedores (reanudar.sh)
  if (( ${#ids[@]} > 0 )) && docker unpause "${ids[@]}" >/dev/null 2>&1; then PAUSADOS=(); rm -f "$ESTADO_DIR/suspendidos"; fi
  # Los que no se hayan reanudado en la misma orden, uno a uno y con aviso.
  reanudar_contenedores
  PAUSA_FOTO=$(( (${EPOCHREALTIME/[.,]/} - t0) / 1000 ))
  [[ -z "$fallo" ]] || die "$fallo"
}

elemento_foto() {
  local e="$1" vol ruta codigo=0
  vol="$(jq -r '.nombre' <<< "$e")"; ruta="/volumenes/$vol"
  # --ignore-ctime: enlazar un fichero cambia esa fecha, y restic volvería a
  # leer el almacén entero cada hora.
  backup_json -v "$(carpeta_foto "$vol"):$ruta:ro" -- backup "$ruta" --json --ignore-ctime --tag "$(etiquetas volumen)" --host "$HOST_RESTIC" || codigo=$?
  [[ "$codigo" == 0 && -n "$(campo_resultado snapshot_id)" ]] || die "No se ha podido subir el volumen $vol (código $codigo)."
  registrar_volumen_horario "$e" "$ruta"
}

# Corre en un subshell, sin «set -e»: cada paso comprueba su resultado. La
# limpieza del proceso principal no ve lo que se pausa aquí.
hacer_horaria_correo() {
  local inicio e plan volumenes
  trap 'reanudar_contenedores; retirar_fotos' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  inicio="$(ahora_iso)"
  INV_SKYWAY="$(inventario_skyway)"
  [[ -n "$INV_SKYWAY" ]] || INV_SKYWAY="$(inventario_generico)"
  INV_MAILWAY="$(inventario_mailway)"
  [[ -n "$INV_MAILWAY" ]] || die "No se ha podido leer el inventario de Mailway."
  plan="$(plan_horaria_correo)"
  volumenes="$(jq -r 'select(.tipo == "volumen") | "\(.nombre)\t\(.rol // "")"' <<< "$plan")"
  grep -q $'\tmotor-datos$' <<< "$volumenes" || die "El plan de la copia no incluye los datos del motor de correo."
  fotografiar_correo "$volumenes"
  while IFS= read -r e; do
    case "$(jq -r '.tipo' <<< "$e")" in
      config) elemento_config_registrado "$e";;
      codigo) elemento_codigo_registrado "$e";;
      volumen) elemento_foto "$e";;
    esac
  done <<< "$plan"
  printf ', con el correo %s en pausa' "$(milesimas_legibles "$PAUSA_FOTO")" > "$TRABAJO/nota-horaria"
  cerrar_horaria correo "$inicio"
}

milesimas_legibles() { printf '%d,%d s' $(($1 / 1000)) $(($1 % 1000 / 100)); }
