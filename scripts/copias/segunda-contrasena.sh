# shellcheck shell=bash
# Una segunda contraseña para las mismas copias. restic cifra los datos con una
# clave maestra, y cada contraseña abre un fichero del repositorio que la lleva:
# con dos, perder una no deja las copias ilegibles, y se quita una sin tocar la
# otra ni volver a subir nada.
#
# Se pide desde el panel (Ajustes → Copias externas) y no se guarda en el
# servidor: solo su etiqueta. El servidor sigue usando la suya, que desde aquí
# no se puede cambiar ni quitar. Lo que la baja no arregla, en docs/COPIAS.md §9.4.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

FICHERO_SEGUNDA='segunda-contrasena.json'
# Quien tenga el fichero de la clave puede probar contraseñas sin límite.
MINIMO_SEGUNDA=20

# Las claves del repositorio, sin nada secreto: [{id, actual, creada}]. «actual»
# es la que abre la contraseña del servidor.
claves_repositorio() {
  restic_ -- key list --json 2>/dev/null \
    | jq -ce 'if (type == "array") and ([.[] | select(.current)] | length == 1) then map({id, actual: .current, creada: .created}) else error("lista de claves no válida") end' 2>/dev/null
}

# clave_que_abre <contraseña>: el identificador de la clave que abre, por la
# salida. Vacía si no abre ninguna; falla si no se ha podido comprobar. La
# contraseña va por la entrada estándar: ni en la orden ni en un fichero.
clave_que_abre() {
  local salida codigo=0
  salida="$(printf '%s' "$1" | restic_ -i -e RESTIC_PASSWORD_FILE=/dev/stdin -- key list --json 2>/dev/null)" || codigo=$?
  case "$codigo" in
    0) jq -re '[.[] | select(.current)] | first | .id' <<< "$salida";;
    12) return 0;;
    *) return 1;;
  esac
}

# Lo que el panel enseña: cuántas hay además de la del servidor, y la etiqueta y
# la fecha si la puso el panel. Se lee del repositorio y no de lo que se anotó:
# vale también en un servidor restaurado o con otro destino.
anotar_segunda_contrasena() {
  local claves guardada
  claves="${1:-$(claves_repositorio)}" || return 1
  guardada="$(cat "$CONFIG_DIR/$FICHERO_SEGUNDA" 2>/dev/null || true)"
  jq -e 'type == "object"' >/dev/null 2>&1 <<< "$guardada" || guardada='{}'
  estado_set '([$claves[] | select(.actual | not)]) as $otras
    | .segundaContrasena = {
        otras: ($otras | length),
        etiqueta: (if any($otras[]; .id == $g.id) then $g.etiqueta else null end),
        desde: (if any($otras[]; .id == $g.id) then $g.desde else null end),
        comprobada: $ahora
      }' --argjson claves "$claves" --argjson g "$guardada"
}

# quitar_claves <id>…: se quitan una a una; restic nunca quita la que se está usando.
quitar_claves() {
  local id
  for id in "$@"; do
    [[ "$id" =~ ^[0-9a-f]{64}$ ]] || return 1
    restic_ -- key remove "$id" >/dev/null 2>&1 || return 1
  done
}

# Añade, cambia o quita la segunda contraseña con lo que manda el panel. Si se
# corta a medias, repetir «cambiar» o «quitar» la deja bien: las dos retiran
# todas las que no son la del servidor.
cmd_segunda_contrasena_panel() {
  exigir_root; need jq; need openssl; docker_disponible
  local peticion operacion etiqueta nueva='' claves id
  peticion="$(leer_peticion_panel)"
  jq -e '.accion == "segunda-contrasena"' >/dev/null <<< "$peticion" || die "La petición no es de la segunda contraseña."
  configuradas || die "Las copias externas aún no están configuradas."
  operacion="$(panel_texto "$peticion" operacion)"
  [[ "$operacion" =~ ^(anadir|cambiar|quitar)$ ]] || die "La operación no es válida."
  cargar_config; mkdir_estado; localizar_skyway
  # Las copias son las del servidor en uso: otro no cambia quién puede abrirlas.
  if en_espera || otro_atiende_el_panel; then die "Este servidor no es el que está en uso: la segunda contraseña se cambia desde el que atiende el panel."; fi

  claves="$(claves_repositorio)" || die "No se han podido leer las contraseñas del repositorio de copias. No se ha cambiado nada."
  local -a otras=()
  mapfile -t otras < <(jq -r '.[] | select(.actual | not) | .id' <<< "$claves")
  anotar_segunda_contrasena "$claves"
  case "$operacion" in
    anadir) (( ${#otras[@]} == 0 )) || die "Las copias ya tienen una segunda contraseña. Cámbiala o quítala.";;
    cambiar) (( ${#otras[@]} > 0 )) || die "Las copias no tienen una segunda contraseña que cambiar.";;
    quitar)
      quitar_claves ${otras[@]+"${otras[@]}"} || die "No se ha podido quitar la segunda contraseña. Vuelve a intentarlo."
      claves="$(claves_repositorio)" && jq -e 'length == 1' >/dev/null <<< "$claves" || die "No se ha podido comprobar que la segunda contraseña se ha quitado. Vuelve a intentarlo."
      rm -f "$CONFIG_DIR/$FICHERO_SEGUNDA"
      anotar_segunda_contrasena "$claves"
      ok "Segunda contraseña quitada. La del servidor sigue abriendo las copias."
      return 0;;
  esac

  panel_secreto "$peticion" contrasena nueva
  etiqueta="$(panel_texto "$peticion" etiqueta)"
  [[ -n "$etiqueta" && ${#etiqueta} -le 60 && "$etiqueta" != *[[:cntrl:]]* ]] || die "La etiqueta no es válida (hasta 60 caracteres)."
  (( ${#nueva} >= MINIMO_SEGUNDA )) || die "La segunda contraseña debe tener al menos $MINIMO_SEGUNDA caracteres."
  # restic quita los espacios de los extremos: no sería la que se ha guardado.
  [[ "$nueva" != [[:space:]]* && "$nueva" != *[[:space:]] ]] || die "La segunda contraseña no puede empezar ni terminar con un espacio."
  id="$(clave_que_abre "$nueva")" || die "No se ha podido comprobar la contraseña con el repositorio de copias. No se ha cambiado nada."
  [[ -z "$id" ]] || die "Esa contraseña ya abre las copias. Genera otra."

  printf '%s' "$nueva" | restic_ -i -- key add --new-password-file /dev/stdin --user segunda --host "$HOST_RESTIC" >/dev/null 2>&1 \
    || die "No se ha podido añadir la segunda contraseña."
  # Antes de dar nada por hecho (y de quitar la anterior), se abre con ella.
  id="$(clave_que_abre "$nueva")" || id=''
  if [[ -z "$id" ]]; then
    local -a sobran=()
    mapfile -t sobran < <(claves_repositorio | jq -r --argjson antes "$claves" '.[] | select(.actual | not) | .id | select(IN($antes[].id) | not)' || true)
    quitar_claves ${sobran[@]+"${sobran[@]}"} || warn "No se ha podido retirar la contraseña que no se ha comprobado."
    die "La segunda contraseña no abre las copias: se ha retirado. Vuelve a intentarlo."
  fi
  jq -n --arg id "$id" --arg e "$etiqueta" --arg f "$(ahora_iso)" '{id: $id, etiqueta: $e, desde: $f}' | escribir_atomico "$CONFIG_DIR/$FICHERO_SEGUNDA" 600
  if ! quitar_claves ${otras[@]+"${otras[@]}"}; then
    anotar_segunda_contrasena || true
    die "La segunda contraseña nueva funciona, pero no se ha podido quitar la anterior. Vuelve a cambiarla para retirarla."
  fi
  anotar_segunda_contrasena || warn "No se ha podido anotar el estado de la segunda contraseña."
  if [[ "$operacion" == cambiar ]]; then ok "Segunda contraseña cambiada: la nueva abre las copias y la anterior, no."
  else ok "Segunda contraseña añadida y comprobada: abre las copias."; fi
}
