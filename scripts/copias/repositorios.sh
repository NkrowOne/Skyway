# shellcheck shell=bash
# El código de las webs en la copia diaria: cada repositorio entero (ramas,
# etiquetas e historia) en un paquete de git. Con él, una web se puede volver a
# construir aunque el repositorio o la cuenta de GitHub se pierdan.
#
# Quién se copia y con qué conexión lo decide el panel (copiasrepositorios.ts),
# que descarga el repositorio dentro de su contenedor y lo saca por la salida
# estándar: aquí no llega ninguna credencial y el código no se queda en el
# servidor. Cada elemento lleva su proyecto, así que excluirlo o retirarlo
# (proyectos-excluidos.sh) alcanza también a su código.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# Un elemento por repositorio y proyecto (dos servicios del mismo proyecto
# suelen salir del mismo) y los que ha añadido la administración. Los usa
# plan_copia, con sus variables y funciones de jq. Los segundos, solo en la copia
# completa: la que se hace antes de actualizar no espera a GitHub. La final de un
# traslado, tampoco: ya está todo detenido, y el código no hace falta para arrancar.
# shellcheck disable=SC2016,SC2034 # lo expande jq; lo usa copias.sh
JQ_REPOSITORIOS='
  if $motivo == "mudanza" then empty else
  ( $proyectos[] | . as $p | select(incluye_proyecto($p.id))
    | [.servicios[] | select((.repositorio // "") != "")] | unique_by(.repositorio | ascii_downcase)[]
    | {tipo: "repositorio", proyecto: $p.id, servicio: .id, repositorio: .repositorio} ),
  ( if $alcance == "todo" then ($sky.repositorios // [])[] | {tipo: "repositorio", origen: "sistema", repositorio: .} else empty end )
  end'

RE_REPOSITORIO='^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]*[A-Za-z0-9_-][A-Za-z0-9._-]*$'

# Un código que no se ha podido copiar no estropea la copia de los datos: queda
# un aviso, como con las imágenes.
repositorio_sin_copiar() {
  local e="$1" repo="$2" detalle="$3"
  AVISOS+=("No se ha podido copiar el código de $repo: $detalle")
  registrar "$(jq -c --arg d "$detalle" '. + {estado: "fallido", detalle: $d}' <<< "$e")"
  warn "  Código de $repo: $detalle"
}

elemento_repositorio() {
  local e="$1" repo cual
  repo="$(jq -r '.repositorio' <<< "$e")"; cual="$(jq -r '.servicio // .repositorio' <<< "$e")"
  # Es también su sitio dentro de la copia.
  [[ "$repo" =~ $RE_REPOSITORIO ]] || { repositorio_sin_copiar "$e" "$cual" "El nombre del repositorio no es válido."; return 0; }
  if [[ "$SKYWAY_EN_MARCHA" != 1 ]]; then repositorio_sin_copiar "$e" "$repo" "El panel de Skyway no está en marcha."; return 0; fi
  local ruta="repositorios/$repo.bundle" codigos f detalle
  f="$(mktemp "$TRABAJO/restic.XXXXXX")"
  local -a st=()
  { docker exec skyway node server/dist/tools/copias.js repositorio "$cual" 2>"$TRABAJO/repositorio.err" \
      | restic_ -- backup --stdin --stdin-filename "$ruta" --json --tag "$(etiquetas repositorio)" --host "$HOST_RESTIC" > "$f"
    st=("${PIPESTATUS[@]}"); } || true
  codigos="${st[*]:-}"
  leer_resumen "$f" 0 || true
  local s; s="$(campo_resultado snapshot_id)"
  if [[ "$codigos" != "0 0" || -z "$s" ]]; then
    [[ -n "$s" ]] && OLVIDAR+=("$s")
    detalle="$(tail -n 1 "$TRABAJO/repositorio.err" 2>/dev/null | head -c 300 || true)"
    if [[ "${st[0]:-}" == 3 ]]; then
      registrar "$(jq -c --arg d "$detalle" '. + {estado: "omitido", detalle: $d}' <<< "$e")"
      info "  Código de $repo: $detalle"
    else
      repositorio_sin_copiar "$e" "$repo" "${detalle:-No se ha podido subir a la copia.}"
    fi
    return 0
  fi
  local nuevos total
  nuevos="$(num_resultado data_added)"; total="$(num_resultado total_bytes_processed)"
  BYTES_NUEVOS=$((BYTES_NUEVOS + nuevos))
  registrar "$(jq -c --arg s "$s" --arg r "/$ruta" --argjson b "$total" --argjson n "$nuevos" \
    '. + {ruta: $r, snapshot: $s, estado: "ok", bytes: $b, bytesNuevos: $n}' <<< "$e")"
  ok "  Código de $repo · $(bytes_legibles "$total")"
}

# ensayar_codigo <servicio>: recupera su repositorio de la copia y comprueba que
# lleva el commit que está publicado. Una copia sin él (anterior a esto, o de un
# repositorio que no se guarda) no estropea el ensayo de la web: se dice.
ensayar_codigo() {
  local svc="$1" fila commit repo dir="$ENSAYO_DIR/codigo"
  local -a g=(env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null)
  IFS=$'\t' read -r repo commit < <(jq -r --arg s "$svc" '[(.skyway.inventario.proyectos // [])[].servicios[] | select(.id == $s)] | first
    | [(.repositorio // "-"), (.despliegue.commit // "-")] | @tsv' "$MANIFIESTO") || true
  fila="$(jq -c --arg s "$svc" --arg r "${repo:--}" '
    ([(.skyway.inventario.proyectos // [])[] | select(any(.servicios[]; .id == $s)) | .id] | first) as $p
    | [.elementos[] | select(.tipo == "repositorio" and .proyecto == $p and .estado == "ok" and (.repositorio | ascii_downcase) == ($r | ascii_downcase))] | first // empty' "$MANIFIESTO")"
  if [[ -z "$fila" ]]; then ENSAYO_DETALLE+=("La copia no lleva el código de la web $svc."); return 0; fi
  paso "Ensayo: recuperar el código de una web"
  mkdir -p "$dir"
  if ! restic_ -v "$dir:/salida" -- restore "$(jq -r '.snapshot' <<< "$fila")" --target /salida >/dev/null \
    || ! "${g[@]}" clone --bare --quiet --template= -- "$dir$(jq -r '.ruta' <<< "$fila")" "$dir/repo.git" 2>/dev/null; then
    ENSAYO_DETALLE+=("El código de $repo está en la copia, pero no se ha podido recuperar."); return 1
  fi
  if [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && ! "${g[@]}" -C "$dir/repo.git" cat-file -e "$commit^{commit}" 2>/dev/null; then
    ENSAYO_DETALLE+=("El código de $repo se recupera, pero le falta el commit publicado (${commit:0:7})."); return 1
  fi
  ENSAYO_DETALLE+=("Código de $repo recuperado: $("${g[@]}" -C "$dir/repo.git" rev-list --all --count) commits$( [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && printf ', con el publicado (%s)' "${commit:0:7}").")
  rm -rf "$dir"
}
