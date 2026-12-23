# shellcheck shell=bash
# Traer certificados de la copia al Traefik de este servidor. Sirve al mover solo
# una parte a otro servidor: sin ellos, al cambiar el DNS los navegadores y los
# programas de correo verían un certificado no válido hasta que Let's Encrypt
# emitiera otro.
#
# Solo los nombres que se piden: las claves privadas de los demás no hacen falta
# aquí. Un nombre que este Traefik ya tiene no se toca.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# La primera parte vale también para un certificado comodín (*.ejemplo.es).
JQ_CERTIFICADOS='
  def cubre($n): . == $n or (startswith("*.") and .[2:] == ($n | sub("^[^.]+\\."; "")));
  def dominios: .domain | .main, .sans[]? | select(type == "string");
  def para($n): any(dominios; cubre($n));
  $ARGS.positional as $nombres
  | ($aqui[0] // {}) as $actual
  | [$nombres[] as $n | select(any($actual[]?.Certificates[]?; para($n)) | not) | $n] as $faltan
  | [($copia[0] // {}) | to_entries[] | .key as $r | .value.Certificates[]? | . as $c
      | select(any($faltan[]; . as $n | $c | para($n))) | {r: $r, c: $c}] as $traer'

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

# traer_certificados <nombre>…: nunca detiene la restauración. Traefik los pide
# él mismo cuando el DNS ya apunta aquí.
traer_certificados() {
  local mp copia aqui unido traidos en_marcha
  [[ $# -gt 0 ]] || return 0
  mp="$([[ -z "$VOL_CERTS" ]] || docker volume inspect -f '{{.Mountpoint}}' "$VOL_CERTS" 2>/dev/null || true)"
  [[ -n "$TRABAJO" && -d "$TRABAJO" ]] || nuevo_trabajo
  copia="$TRABAJO/certificados-copia.json"; unido="$TRABAJO/certificados.json"
  if [[ -z "$mp" || ! -d "$mp" ]] || ! certificados_de_la_copia "$copia"; then
    warn "  No se han podido traer los certificados de $*. Se piden al cambiar su DNS: hasta entonces, unos minutos sin certificado válido."
    return 0
  fi
  aqui="$mp/acme.json"; [[ -s "$aqui" ]] || aqui=/dev/null
  traidos="$(jq -rn --slurpfile aqui "$aqui" --slurpfile copia "$copia" "$JQ_CERTIFICADOS"' | [$traer[].c.domain.main] | unique | join(", ")' --args "$@")"
  if [[ -n "$traidos" ]]; then
    # Traefik guarda el fichero entero desde su memoria: parado, no pisa el cambio.
    en_marcha="$(docker inspect -f '{{.State.Running}}' skyway-traefik 2>/dev/null || true)"
    if [[ "$en_marcha" == true ]]; then docker stop -t 10 skyway-traefik >/dev/null; fi
    if ( umask 077; jq -n --slurpfile aqui "$aqui" --slurpfile copia "$copia" "$JQ_CERTIFICADOS"'
        | reduce $traer[] as $t ($actual; .[$t.r].Certificates += [$t.c])' --args "$@" > "$unido" ); then
      escribir_atomico "$mp/acme.json" 600 < "$unido"
      ok "  Certificados traídos de la copia: $traidos."
    else
      warn "  No se han podido añadir los certificados de la copia. Se piden al cambiar el DNS."
    fi
    if [[ "$en_marcha" == true ]]; then docker start skyway-traefik >/dev/null || warn "  Traefik no ha arrancado: «docker start skyway-traefik»."; fi
  fi
  rm -f "$copia" "$unido"
}
