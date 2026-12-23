# shellcheck shell=bash
# Borrado completo del correo eliminado (docs/COPIAS.md §9.2). Lo carga copias.sh.
#
# Un buzón eliminado sigue en los ficheros del motor hasta que su almacén se
# rehace, y eso solo se puede hacer con el motor parado. Se pide a Mailway
# (deploy/copias.sh almacen) al terminar la copia diaria: si algo saliera mal,
# el correo de esa misma noche ya está a salvo fuera del servidor. Cómo se
# rehace y cuándo toca lo decide Mailway.
#
# Nunca convierte en fallida una copia: el correo sigue igual y se repite en la
# siguiente.

REHACIENDO_ALMACEN=0

almacen_mailway() { bash "$MAILWAY_DIR/deploy/copias.sh" almacen "$1" >&2; }

# Las dos piezas del motor (los buzones y a qué almacén apuntan), copiadas esta
# noche y con el motor parado.
motor_copiado() {
  jq -se '[.[] | select(.tipo == "volumen" and .origen == "mailway" and .estado == "ok" and .pasadas == 2) | .rol]
    | index("motor-datos") != null and index("motor-config") != null' "$TRABAJO/elementos.jsonl" >/dev/null 2>&1
}

borrado_correo_fallido() {
  warn "$1"
  # Sin ping de fallo al vigilante externo: la copia ha salido bien.
  CFG_AVISO_URL='' notificar error "$1" || true
}

borrar_correo_eliminado() {
  local codigo=0
  [[ "$CFG_BORRADO_CORREO" == si && -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]] || return 0
  if ! motor_copiado; then
    info "Los volúmenes del motor de correo no se han copiado completos: el correo eliminado se borra otro día."
    return 0
  fi
  if [[ "$(docker inspect -f '{{.State.Running}}' mailway-mail 2>/dev/null || true)" != true ]]; then
    warn "El motor de correo no está en marcha: el correo eliminado se borra otro día."
    return 0
  fi

  paso "Borrado completo del correo eliminado"
  almacen_mailway preparar || codigo=$?
  if [[ "$codigo" == 2 ]]; then info "Esta versión de Mailway no borra el correo eliminado de los ficheros del motor: actualízala con «mailway update»."; return 0; fi
  if [[ "$codigo" != 0 ]]; then borrado_correo_fallido "No se ha podido preparar el borrado completo del correo eliminado (Mailway, almacen preparar)."; return 0; fi
  # Mailway deja esta marca si toca rehacer el almacén; sin ella, el motor no se para.
  [[ -f "$MAILWAY_DIR/deploy/.almacen-pendiente" ]] || return 0

  mantenimiento_mailway on
  apuntar_suspendidos parado mailway-mail
  if docker stop -t 120 mailway-mail >/dev/null 2>&1; then
    PARADOS+=(mailway-mail)
    REHACIENDO_ALMACEN=1
    almacen_mailway rehacer || codigo=$?
    REHACIENDO_ALMACEN=0
    reanudar_contenedores
  else
    codigo=1
  fi
  # También si «rehacer» ha fallado: retira la marca y avisa al panel de Mailway.
  almacen_mailway terminar || codigo=$?
  mantenimiento_mailway off
  if [[ "$codigo" != 0 ]]; then
    borrado_correo_fallido "El borrado completo del correo eliminado no ha terminado. El panel de Mailway indica el motivo y qué hacer."
  else
    ok "Correo eliminado, borrado también de los ficheros del motor."
  fi
  return 0
}

# Una copia cortada: la reconstrucción se detiene antes de arrancar el motor.
# Los dos a la vez sobre el mismo volumen podrían perder correo.
detener_reconstruccion() {
  [[ "$REHACIENDO_ALMACEN" == 1 ]] || return 0
  docker rm -f mailway-almacen >/dev/null 2>&1 || true
  REHACIENDO_ALMACEN=0
}

cmd_borrado_correo() {
  exigir_root; cargar_config
  case "${1:-}" in
    on|off) ;;
    *) die "Uso: skyway copias borrado-correo on|off";;
  esac
  tomar_cerrojo
  CFG_BORRADO_CORREO="$( [[ "$1" == on ]] && echo si || echo no )"
  escribir_config
  localizar_skyway; mkdir_estado; estado_base
  ok "Borrado completo del correo eliminado: $( [[ "$1" == on ]] && echo activado || echo desactivado )."
}
