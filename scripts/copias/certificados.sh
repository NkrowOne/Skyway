# shellcheck shell=bash
# Traer certificados de la copia al Traefik de este servidor. Sirve al mover solo
# una parte a otro servidor: sin ellos, al cambiar el DNS los navegadores y los
# programas de correo verían un certificado no válido hasta que Let's Encrypt
# emitiera otro.
#
# Solo los nombres que se piden: las claves privadas de los demás no hacen falta
# aquí. Uno que ya hay no se cambia por otro que caduque antes. Qué certificado vale
# para cada nombre lo decide Skyway (server/src/trasladocertificados.ts).
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# certificados_de_la_copia <destino>: el acme.json de la última copia que lleve Skyway.
# En un subshell: elegir esa copia no cambia la que se está restaurando.
certificados_de_la_copia() (
  elegir_ejecucion skyway '' '' no >/dev/null
  fila="$(jq -c '(.skyway.volumenes.certificados // "") as $v
    | [.elementos[] | select(.tipo == "volumen" and .nombre == $v and .snapshot != null)] | first // empty' "$MANIFIESTO")"
  [[ -n "$fila" ]] || die "Esa copia no lleva los certificados."
  umask 077
  restic_ -- dump "$(jq -r '.snapshot' <<< "$fila")" "/volumenes/$(jq -r '.nombre' <<< "$fila")/acme.json" > "$1" 2>/dev/null && jq -e 'type == "object"' "$1" >/dev/null 2>&1
)

# unir_certificados <carpeta con copia.json> <nombres, con comas> [--aplicar si]: {nuevos, sin}
unir_certificados() {
  docker run --rm --network none --entrypoint node -v "$1:/copia:ro" -v "$VOL_CERTS:/aqui" "$IMAGEN_SKYWAY" \
    server/dist/tools/mudanza.js certificados --nombres "$2" --origen /copia/copia.json --destino /aqui/acme.json "${@:3}" 2>/dev/null
}

# traer_certificados <nombre>…: nunca detiene la restauración. Traefik los pide
# él mismo cuando el DNS ya apunta aquí.
traer_certificados() {
  local nombres carpeta r='' i
  [[ $# -gt 0 ]] || return 0
  nombres="$(IFS=,; printf '%s' "$*")"
  [[ -n "$TRABAJO" && -d "$TRABAJO" ]] || nuevo_trabajo
  carpeta="$TRABAJO/certificados"; rm -rf "$carpeta"; mkdir -p "$carpeta"
  if [[ -n "$VOL_CERTS" ]] && certificados_de_la_copia "$carpeta/copia.json"; then
    # Traefik solo lee el fichero al arrancar, y lo reescribe entero desde su memoria
    # con cada certificado que pide: se reinicia y se comprueba que siguen ahí.
    for ((i = 0; i < 3; i++)); do
      r="$(unir_certificados "$carpeta" "$nombres" --aplicar si)" || { r=''; break; }
      [[ "$(jq '.nuevos | length' <<< "$r")" != 0 ]] || break
      (( i > 0 )) || ok "  Certificados traídos de la copia: $(jq -r '.nuevos | join(", ")' <<< "$r")."
      if [[ "$(docker inspect -f '{{.State.Running}}' skyway-traefik 2>/dev/null || true)" != true ]]; then r="$(jq -c '.nuevos = []' <<< "$r")"; break; fi
      docker restart -t 5 skyway-traefik >/dev/null || warn "  Traefik no ha arrancado: «docker start skyway-traefik»."
      sleep 2
    done
  fi
  rm -rf "$carpeta"
  if [[ -z "$r" || "$(jq '.nuevos | length' <<< "$r")" != 0 ]]; then
    warn "  No se han podido traer los certificados de $*. Se piden al cambiar su DNS: hasta entonces, unos minutos sin certificado válido."
  elif [[ "$(jq '.sin | length' <<< "$r")" != 0 ]]; then
    info "  Sin certificado en la copia: $(jq -r '.sin | join(", ")' <<< "$r"). Se piden al cambiar su DNS."
  fi
}
