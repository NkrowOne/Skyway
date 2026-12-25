# shellcheck shell=bash
# Copias de cada hora («skyway copias horaria»). La completa sigue siendo la
# diaria; estas acortan a una hora lo que se perdería si el servidor
# desaparece. Son dos, cada una con su identificador y su resultado, para que el
# fallo de una no afecte a la otra:
#
#  - Skyway (alcance «skyway», aquí): la base del panel, sus claves, los
#    documentos y los certificados. No pausa nada. La base sale de una copia
#    coherente que hace el propio SQLite en otro contenedor, y el resto de la
#    carpeta de datos se lee en caliente después: un documento se guarda en
#    disco antes de apuntarse en la base, así que la copia nunca apunta a uno
#    que no lleva.
#  - El correo (alcance «correo», en horaria-correo.sh).
#
# Se restauran como las demás: «skyway copias restaurar skyway» o «… correo», y
# «restaurar todo» las une a la completa (posteriores.sh). Al restaurar el panel
# se conserva lo que no llevan: las copias locales de las bases (van en la
# diaria) y la carpeta de peticiones. Llevan también el código: una base solo
# funciona con la versión que la escribió o con una posterior.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

UNIDAD_HORARIA='skyway-copias-horaria'
# Cuántas se conservan de cada alcance: las del último día. Las quita el mantenimiento diario.
# shellcheck disable=SC2034 # la usa mantenimiento_retencion (copias.sh)
HORARIAS_CONSERVADAS=24

# La analítica de las webs solo va en la diaria: su base se copia con el
# contenedor en pausa, y en caliente podría quedar a medias.
plan_horaria() {
  plan_copia skyway | jq -c 'select((.tipo == "config" or .tipo == "codigo" or .tipo == "volumen") and .rol != "medicion")
    | if .rol == "datos-skyway" then .excluir += ["backups"] | .conservar = ["backups", "copias"] | .consistencia = "base"
      elif .tipo == "volumen" then .consistencia = "en-caliente" else . end'
}

# El volumen de datos del panel, con la base sustituida por su copia coherente.
elemento_datos_horaria() {
  local e="$1" vol ruta x codigo=0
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
  registrar_volumen_horario "$e" "$ruta"
}

# Apunta en la copia un volumen subido de una pasada, con su resultado.
registrar_volumen_horario() {
  local e="$1" ruta="$2" nuevos total
  nuevos="$(num_resultado data_added)"; total="$(num_resultado total_bytes_processed)"
  BYTES_NUEVOS=$((BYTES_NUEVOS + nuevos))
  registrar "$(jq -c --arg s "$(campo_resultado snapshot_id)" --arg r "$ruta" --argjson b "$total" --argjson n "$nuevos" \
    --argjson et "$(docker volume inspect -f '{{json .Labels}}' "$(jq -r '.nombre' <<< "$e")" 2>/dev/null || echo null)" \
    '. + {ruta: $r, snapshot: $s, estado: "ok", etiquetas: $et, pasadas: 1, bytes: $b, bytesNuevos: $n} | del(.excluir)' <<< "$e")"
}

# Corre en un subshell, sin «set -e»: cada paso comprueba su resultado.
hacer_horaria() {
  local inicio e plan
  inicio="$(ahora_iso)"
  [[ -n "$VOL_DATOS" && -n "$IMAGEN_SKYWAY" ]] || die "No se encuentran los datos del panel o su imagen."
  INV_SKYWAY="$(inventario_skyway)"
  [[ -n "$INV_SKYWAY" ]] || INV_SKYWAY="$(inventario_generico)"
  if [[ -n "$CFG_EXCLUIR_PROYECTOS" ]]; then aplicar_exclusion; fi
  plan="$(plan_horaria)"
  jq -se 'any(.[]; .rol == "datos-skyway")' >/dev/null <<< "$plan" || die "El plan de la copia no incluye los datos del panel."
  while IFS= read -r e; do
    case "$(jq -r '.tipo + ":" + (.rol // "")' <<< "$e")" in
      config:*) elemento_config_registrado "$e";;
      codigo:*) elemento_codigo_registrado "$e";;
      volumen:datos-skyway) elemento_datos_horaria "$e" || die "$ULTIMO_ERROR";;
      volumen:*) elemento_volumen "$e";;
    esac
  done <<< "$plan"
  cerrar_horaria skyway "$inicio"
}

# El manifiesto va al final: sin él, la copia no cuenta ni se restaura.
cerrar_horaria() {
  (( FALLOS == 0 )) || die "Hay elementos que no se han podido copiar."
  escribir_manifiesto "$1" horaria "$2" correcta
  (( FALLOS == 0 )) || die "No se ha podido subir el manifiesto."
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
      ok "Copias de cada hora: $( [[ "$1" == on ]] && echo activadas || echo desactivadas )."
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
  localizar_mailway
  reanudar_olvidados
  exigir_servidor_activo horaria || return 0
  apartar_correo_trasladado
  local fallidas=0
  una_horaria ultimaHoraria hacer_horaria "de Skyway" || fallidas=1
  # El correo va aparte y después: si falla o no hay Mailway, la de Skyway ya está hecha.
  if [[ -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]]; then
    una_horaria ultimaHorariaCorreo hacer_horaria_correo "del correo" || fallidas=1
  fi
  ( actualizar_lista ) || warn "No se ha podido actualizar la lista de copias."
  return "$fallidas"
}

# una_horaria <clave en estado.json> <función que la hace> <de qué es, para los mensajes>
una_horaria() {
  local clave="$1" hacer="$2" de="$3"
  nuevo_trabajo
  : > "$TRABAJO/elementos.jsonl"
  # El identificador es la hora: dos copias seguidas no pueden compartirlo.
  [[ "$ID_EJECUCION" != "$(date -u +%Y%m%d-%H%M%S)" ]] || sleep 1
  ID_EJECUCION="$(date -u +%Y%m%d-%H%M%S)"
  # shellcheck disable=SC2034 # la usa etiquetas() (copias.sh)
  ETIQUETAS_BASE="skyway-copias,ejecucion:$ID_EJECUCION"
  en_curso horaria "Copia $de de cada hora"
  local inicio_s=$SECONDS resultado=correcta detalle fallos=0
  if ( exigir_conexion; asegurar_repositorio; "$hacer" ) 2> "$TRABAJO/horaria.log"; then
    detalle="$(bytes_legibles "$(cat "$TRABAJO/bytes-nuevos" 2>/dev/null || echo 0)") nuevos, en $(duracion_legible $((SECONDS - inicio_s)))$(cat "$TRABAJO/nota-horaria" 2>/dev/null || true)"
  else
    resultado=fallida
    detalle="$(sed 's/\x1b\[[0-9;]*m//g' "$TRABAJO/horaria.log" | sed -n 's/^✗ *//p' | tail -n 1 | head -c 300)"
    fallos=$(( $(jq -r --arg k "$clave" '.[$k].fallosSeguidos // 0' "$ESTADO_DIR/estado.json" 2>/dev/null || echo 0) + 1 ))
  fi
  cat "$TRABAJO/horaria.log" >&2
  rm -rf "$TRABAJO"; TRABAJO=''
  # Aparte de «ultima» y «ultimaCorrecta»: una copia de cada hora no puede
  # ocultar que la diaria ha fallado o va con retraso.
  estado_set '.[$k] = {id: $id, fin: $f, resultado: $r, detalle: $d, fallosSeguidos: $n}' --arg k "$clave" \
    --arg id "$ID_EJECUCION" --arg f "$(ahora_iso)" --arg r "$resultado" --arg d "$detalle" --argjson n "$fallos"
  fin_en_curso
  if [[ "$resultado" == correcta ]]; then ok "Copia $de $ID_EJECUCION: $detalle."; return 0; fi
  fallo "Copia $de de cada hora: $detalle"
  # Un corte de un rato no avisa; tres horas seguidas, sí, y después una vez al
  # día. Sin tocar el vigilante externo, que solo sigue a la diaria.
  if (( fallos % 24 == 3 )); then
    CFG_AVISO_URL='' notificar error "La copia $de de cada hora lleva $fallos fallos seguidos: $detalle La copia diaria no depende de ella."
  fi
  return 1
}

# Se instala con la copia diaria activada y al actualizar Skyway («preparar»).
instalar_unidad_horaria() {
  if [[ "$CFG_HORARIA" != si || ! -f "$SYSTEMD_DIR/$UNIDAD.timer" ]]; then quitar_unidad_horaria; return 0; fi
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD_HORARIA.service" 644 <<EOF
# Generado por «skyway copias activar» o «preparar»: no lo edites a mano.
[Unit]
Description=Copias externas de cada hora (Skyway y el correo)
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=root
ExecStart=/bin/bash $(systemd_ruta "$SELF") horaria --auto
ExecStopPost=/bin/bash $(systemd_ruta "$SELF") reanudar --auto
TimeoutStopSec=4min
TimeoutStartSec=30min
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD_HORARIA.timer" 644 <<EOF
# Generado por «skyway copias activar» o «preparar»: no lo edites a mano.
[Unit]
Description=Copias externas de cada hora (Skyway y el correo)

[Timer]
OnCalendar=*-*-* *:20:00
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now "$UNIDAD_HORARIA.timer" >/dev/null 2>&1 || warn "No se han podido activar las copias de cada hora."
}

quitar_unidad_horaria() {
  [[ -f "$SYSTEMD_DIR/$UNIDAD_HORARIA.timer" ]] || return 0
  systemctl disable --now "$UNIDAD_HORARIA.timer" >/dev/null 2>&1 || true
  rm -f "${SYSTEMD_DIR:?}/${UNIDAD_HORARIA:?}.timer" "${SYSTEMD_DIR:?}/${UNIDAD_HORARIA:?}.service"
  systemctl daemon-reload >/dev/null 2>&1 || true
}
