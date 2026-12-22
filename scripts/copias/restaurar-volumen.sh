# shellcheck shell=bash
# Restaurar un volumen con el propietario y los permisos de su carpeta raíz.
#
# «restic restore <instantánea>:/volumenes/x» recupera lo que hay dentro de la
# carpeta, pero no la propia carpeta: en un volumen recién creado se queda de
# root, y un servicio que corre con otro usuario (el motor de correo, con el
# 2000) no puede escribir y no arranca.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# raiz_volumen <instantánea> <volumen> → «uid:gid permisos», como en la copia.
raiz_volumen() {
  local uid gid modo
  read -r uid gid modo < <(restic_ -- ls --json "$1" "/volumenes/$2" 2>/dev/null \
    | jq -r --arg p "/volumenes/$2" 'select(.path == $p and .type == "dir") | "\(.uid // 0) \(.gid // 0) \(.mode // 0)"' 2>/dev/null) || return 1
  [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ && "$modo" =~ ^[0-9]+$ ]] || return 1
  # restic da el modo de Go: los permisos son los nueve bits bajos.
  printf '%s:%s %o' "$uid" "$gid" $((modo & 511))
}

# aplicar_raiz_volumen <volumen o carpeta de destino> <instantánea> <volumen en la copia>
aplicar_raiz_volumen() {
  local raiz
  raiz="$(raiz_volumen "$2" "$3")" || return 1
  docker run --rm --network none -v "$1:/v" "$IMAGEN_AUX" sh -c 'chown "$1" /v && chmod "$2" /v' _ "${raiz% *}" "${raiz#* }" >/dev/null
}

# restaurar_volumen <nombre> <instantánea> [etiquetas JSON] [carpeta a conservar…]:
# deja el volumen exactamente como estaba en la copia (lo que sobra se borra,
# salvo las carpetas que esa copia no lleva a propósito). Quien llama ya
# ha parado los contenedores que lo usan.
restaurar_volumen() {
  local vol="$1" snap="$2" etiquetas_json="${3:-null}" c
  local -a excl=()
  for c in "${@:4}"; do excl+=(--exclude "/$c"); done
  if ! docker volume inspect "$vol" >/dev/null 2>&1; then
    local -a labels=()
    local k v
    while IFS=$'\t' read -r k v; do
      [[ -n "$k" ]] && labels+=(--label "$k=$v")
    done < <(jq -r 'to_entries[]? | "\(.key)\t\(.value)"' <<< "$etiquetas_json" 2>/dev/null || true)
    docker volume create ${labels[@]+"${labels[@]}"} "$vol" >/dev/null || die "No se ha podido crear el volumen $vol."
  fi
  restic_ -v "$vol:/destino" -- restore "$snap:/volumenes/$vol" --target /destino --delete ${excl[@]+"${excl[@]}"} >/dev/null \
    || die "No se ha podido restaurar el volumen $vol."
  # Los datos ya están: por esto no se dejan sin restaurar los demás volúmenes.
  aplicar_raiz_volumen "$vol" "$snap" "$vol" \
    || warn "El volumen $vol se ha restaurado, pero no se ha podido recuperar el propietario de su carpeta raíz. Si su servicio no arranca, revisa ese propietario (docs/COPIAS.md §8.2)."
  ok "  Volumen $vol restaurado."
}
