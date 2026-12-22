# shellcheck shell=bash
# Copia de Skyway cada hora («skyway copias horaria»): la base del panel, sus
# claves, los documentos y los certificados. La completa sigue siendo la
# diaria; esta acorta a una hora lo que se perdería del registro del negocio.
#
# No pausa nada. La base sale de una copia coherente que hace el propio SQLite
# en otro contenedor, y el resto de la carpeta de datos se lee en caliente
# después: un documento se guarda en disco antes de apuntarse en la base, así
# que la copia nunca apunta a uno que no lleva.
#
# Es una copia de alcance «skyway», así que se restaura como las demás:
# «skyway copias restaurar skyway». Al restaurar se conserva lo que no lleva: las
# copias locales de las bases (van en la diaria) y la carpeta de peticiones.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

UNIDAD_HORARIA='skyway-copias-horaria'
# Cuántas se conservan: las del último día. Las quita el mantenimiento diario.
# shellcheck disable=SC2034 # la usa mantenimiento_retencion (copias.sh)
HORARIAS_CONSERVADAS=24

# La analítica de las webs solo va en la diaria: su base se copia con el
# contenedor en pausa, y en caliente podría quedar a medias.
plan_horaria() {
  plan_copia skyway | jq -c 'select((.tipo == "config" or .tipo == "volumen") and .rol != "medicion")
    | if .rol == "datos-skyway" then .excluir += ["backups"] | .conservar = ["backups", "copias"] | .consistencia = "base"
      elif .tipo == "volumen" then .consistencia = "en-caliente" else . end'
}

# El volumen de datos del panel, con la base sustituida por su copia coherente.
elemento_datos_horaria() {
  local e="$1" vol ruta x nuevos total codigo=0
  local -a excl=()
  vol="$(jq -r '.nombre' <<< "$e")"; ruta="/volumenes/$vol"
  mkdir -p "$TRABAJO/base"
  if ! docker run --rm --network none --entrypoint node -e DATA_DIR=/data -v "$vol:/data" -v "$TRABAJO/base:/salida" "$IMAGEN_SKYWAY" \
      server/dist/tools/copias.js base /salida/skyway.db >/dev/null 2>&1 || [[ ! -s "$TRABAJO/base/skyway.db" ]]; then
    ULTIMO_ERROR="No se ha podido copiar la base del panel."; return 1
  fi
  while IFS= read -r x; do [[ -n "$x" ]] && excl+=(--exclude "$ruta/$x"); done < <(jq -r '.excluir[]? // empty' <<< "$e")
  backup_json -v "$vol:$ruta:ro" -v "$TRABAJO/base/skyway.db:$ruta/skyway.db:ro" -- backup "$ruta" --json --tag "$(etiquetas volumen)" \
    --host "$HOST_RESTIC" --exclude "$ruta/skyway.db-wal" --exclude "$ruta/skyway.db-shm" ${excl[@]+"${excl[@]}"} || codigo=$?
  if [[ "$codigo" != 0 || -z "$(campo_resultado snapshot_id)" ]]; then
    ULTIMO_ERROR="No se han podido subir los datos del panel (código $codigo)."; return 1
  fi
  nuevos="$(num_resultado data_added)"; total="$(num_resultado total_bytes_processed)"
  BYTES_NUEVOS=$((BYTES_NUEVOS + nuevos))
  registrar "$(jq -c --arg s "$(campo_resultado snapshot_id)" --arg r "$ruta" --argjson b "$total" --argjson n "$nuevos" \
    --argjson et "$(docker volume inspect -f '{{json .Labels}}' "$vol" 2>/dev/null || echo null)" \
    '. + {ruta: $r, snapshot: $s, estado: "ok", etiquetas: $et, pasadas: 1, bytes: $b, bytesNuevos: $n} | del(.excluir)' <<< "$e")"
}

# Corre en un subshell, sin «set -e»: cada paso comprueba su resultado.
hacer_horaria() {
  local inicio e plan
  inicio="$(ahora_iso)"
  localizar_skyway
  [[ -n "$VOL_DATOS" && -n "$IMAGEN_SKYWAY" ]] || die "No se encuentran los datos del panel o su imagen."
  exigir_conexion
  INV_SKYWAY="$(inventario_skyway)"
  [[ -n "$INV_SKYWAY" ]] || INV_SKYWAY="$(inventario_generico)"
  if [[ -n "$CFG_EXCLUIR_PROYECTOS" ]]; then aplicar_exclusion; fi
  plan="$(plan_horaria)"
  jq -se 'any(.[]; .rol == "datos-skyway")' >/dev/null <<< "$plan" || die "El plan de la copia no incluye los datos del panel."
  : > "$TRABAJO/elementos.jsonl"
  asegurar_repositorio
  while IFS= read -r e; do
    case "$(jq -r '.tipo + ":" + (.rol // "")' <<< "$e")" in
      config:*) elemento_config_registrado "$e";;
      volumen:datos-skyway) elemento_datos_horaria "$e" || die "$ULTIMO_ERROR";;
      volumen:*) elemento_volumen "$e";;
    esac
  done <<< "$plan"
  (( FALLOS == 0 )) || die "Hay elementos que no se han podido copiar."
  escribir_manifiesto skyway horaria "$inicio" correcta
  (( FALLOS == 0 )) || die "No se ha podido subir el manifiesto."
  ( actualizar_lista ) || warn "No se ha podido actualizar la lista de copias."
  printf '%s' "$BYTES_NUEVOS" > "$TRABAJO/bytes-nuevos"
}

cmd_horaria() {
  case "${1:-}" in
    '') ;;
    on|off)
      exigir_root; cargar_config
      CFG_HORARIA="$( [[ "$1" == on ]] && echo si || echo no )"
      escribir_config
      if hay_systemd; then instalar_unidad_horaria; fi
      localizar_skyway; mkdir_estado; estado_base
      ok "Copia de Skyway cada hora: $( [[ "$1" == on ]] && echo activada || echo desactivada )."
      return 0;;
    *) die "Uso: skyway copias horaria [on|off]";;
  esac
  exigir_root; need jq; need git; docker_disponible
  cargar_config
  mkdir_estado
  exec 8>>"$ESTADO_DIR/cerrojo"
  # La diaria, una restauración o un ensayo van antes: dentro de una hora hay otra.
  if ! flock -n 8; then info "Hay otra operación de copias en curso: esta copia se omite."; return 0; fi
  localizar_skyway
  nuevo_trabajo
  ID_EJECUCION="$(date -u +%Y%m%d-%H%M%S)"
  # shellcheck disable=SC2034 # la usa etiquetas() (copias.sh)
  ETIQUETAS_BASE="skyway-copias,ejecucion:$ID_EJECUCION"
  en_curso horaria "Copia de Skyway de cada hora"
  local inicio_s=$SECONDS resultado=correcta detalle fallos=0
  if ( hacer_horaria ) 2> "$TRABAJO/horaria.log"; then
    detalle="$(bytes_legibles "$(cat "$TRABAJO/bytes-nuevos" 2>/dev/null || echo 0)") nuevos, en $(duracion_legible $((SECONDS - inicio_s)))"
  else
    resultado=fallida
    detalle="$(sed 's/\x1b\[[0-9;]*m//g' "$TRABAJO/horaria.log" | sed -n 's/^✗ *//p' | tail -n 1 | head -c 300)"
    fallos=$(( $(jq -r '.ultimaHoraria.fallosSeguidos // 0' "$ESTADO_DIR/estado.json" 2>/dev/null || echo 0) + 1 ))
  fi
  cat "$TRABAJO/horaria.log" >&2
  # Aparte de «ultima» y «ultimaCorrecta»: una copia de cada hora no puede
  # ocultar que la diaria ha fallado o va con retraso.
  estado_set '.ultimaHoraria = {id: $id, fin: $f, resultado: $r, detalle: $d, fallosSeguidos: $n}' \
    --arg id "$ID_EJECUCION" --arg f "$(ahora_iso)" --arg r "$resultado" --arg d "$detalle" --argjson n "$fallos"
  fin_en_curso
  if [[ "$resultado" == correcta ]]; then ok "Copia de Skyway $ID_EJECUCION: $detalle."; return 0; fi
  fallo "Copia de Skyway de cada hora: $detalle"
  # Un corte de un rato no avisa; tres horas seguidas, sí, y después una vez al
  # día. Sin tocar el vigilante externo, que solo sigue a la diaria.
  if (( fallos % 24 == 3 )); then
    CFG_AVISO_URL='' notificar error "La copia de Skyway de cada hora lleva $fallos fallos seguidos: $detalle La copia diaria no depende de ella."
  fi
  return 1
}

# Se instala con la copia diaria activada y al actualizar Skyway («preparar»).
instalar_unidad_horaria() {
  if [[ "$CFG_HORARIA" != si || ! -f "$SYSTEMD_DIR/$UNIDAD.timer" ]]; then quitar_unidad_horaria; return 0; fi
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD_HORARIA.service" 644 <<EOF
# Generado por «skyway copias activar» o «preparar»: no lo edites a mano.
[Unit]
Description=Copia externa de Skyway de cada hora
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=root
ExecStart=/bin/bash $(systemd_ruta "$SELF") horaria --auto
TimeoutStartSec=30min
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD_HORARIA.timer" 644 <<EOF
# Generado por «skyway copias activar» o «preparar»: no lo edites a mano.
[Unit]
Description=Copia externa de Skyway de cada hora

[Timer]
OnCalendar=*-*-* *:20:00
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now "$UNIDAD_HORARIA.timer" >/dev/null 2>&1 || warn "No se ha podido activar la copia de Skyway de cada hora."
}

quitar_unidad_horaria() {
  [[ -f "$SYSTEMD_DIR/$UNIDAD_HORARIA.timer" ]] || return 0
  systemctl disable --now "$UNIDAD_HORARIA.timer" >/dev/null 2>&1 || true
  rm -f "${SYSTEMD_DIR:?}/${UNIDAD_HORARIA:?}.timer" "${SYSTEMD_DIR:?}/${UNIDAD_HORARIA:?}.service"
  systemctl daemon-reload >/dev/null 2>&1 || true
}
