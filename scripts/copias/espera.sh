# shellcheck shell=bash
# Dos servidores con la misma base (tras restaurar en otro, o en una mudanza): solo
# uno puede trabajar. Aquí va lo que toca a las copias:
#
#  - Un servidor restaurado arranca en espera (marcar_espera).
#  - El que está en espera, o ya no atiende el nombre del panel, no sube copias
#    (exigir_servidor_activo). Si el servidor de antes vuelve a encenderse, su
#    base antigua pasaría a ser la copia más reciente, y con ella se
#    restauraría la próxima vez.
#
# La marca y su significado son de Skyway (server/src/espera.ts).
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

FICHERO_ESPERA='en-espera.json'

# En un servidor nuevo, el panel arranca en espera: sin cobros, renovaciones ni
# correos hasta que una persona lo active. Una versión que no lo conoce arranca
# como siempre.
marcar_espera() {
  local herramienta=server/dist/tools/espera.js
  if ! docker run --rm --network none --entrypoint test "$IMAGEN_SKYWAY" -f "$herramienta" >/dev/null 2>&1; then
    warn "  Esta versión de Skyway no tiene modo en espera: comprueba que el servidor anterior está apagado."
    return 0
  fi
  docker run --rm --network none --entrypoint node -e DATA_DIR=/data -v "$1:/data" "$IMAGEN_SKYWAY" \
    "$herramienta" poner --motivo restauracion --copia "$EJECUCION" >/dev/null \
    || die "No se ha podido dejar Skyway en espera. No se arranca: con el servidor anterior en marcha, los cobros y los correos saldrían dos veces."
  info "  Skyway arranca en espera: actívalo en el panel cuando el servidor anterior esté apagado."
}

# La marca se lee del disco: vale también con el panel parado.
en_espera() {
  local mp
  [[ -n "$VOL_DATOS" ]] || return 1
  mp="$(docker volume inspect -f '{{.Mountpoint}}' "$VOL_DATOS" 2>/dev/null)" || return 1
  [[ -n "$mp" && -e "$mp/$FICHERO_ESPERA" ]]
}

# El parámetro evita una respuesta guardada por el camino (un CDN), que sería de otro arranque.
instancia_de() { curl -fsS -m 10 "$1/api/health?t=$(date +%s)" 2>/dev/null | jq -r '.instancia? // empty' 2>/dev/null || true; }

# ¿Contesta otro Skyway en el nombre público del panel? Recién encendido, este
# puede no haberse dado cuenta aún. Si nadie contesta, o la versión no lo dice,
# se copia como siempre: ante la duda, mejor una copia.
otro_atiende_el_panel() {
  local dominio publica intento
  dominio="$(sed -nE "s/^SKYWAY_DOMAIN=[\"']?([A-Za-z0-9.-]+)[\"']?[[:space:]]*$/\1/p" "$SKYWAY_DIR/.env" 2>/dev/null | tail -n 1)"
  [[ -n "$dominio" ]] || return 1
  # Dos veces: el identificador cambia en cada arranque, y este puede estar arrancando.
  for intento in 1 2; do
    publica="$(instancia_de "https://$dominio")"
    [[ -n "$publica" && "$publica" != "$(instancia_de "$URL_PANEL")" ]] || return 1
    if [[ "$intento" == 1 ]]; then sleep "${COPIAS_ESPERA_INSTANCIA:-10}"; fi
  done
}

# El panel lo muestra mientras dure: las copias que faltan no son un fallo.
anotar_sin_copias() {
  if [[ -n "$1" ]]; then estado_set '.sinCopias = {desde: (.sinCopias.desde // $ahora), motivo: $m}' --arg m "$1"
  elif jq -e '.sinCopias' "$ESTADO_DIR/estado.json" >/dev/null 2>&1; then estado_set 'del(.sinCopias)'; fi
}

# exigir_servidor_activo <motivo de la copia>: 0 si se puede copiar; 1 si se omite.
# Una copia pedida por una persona no se omite en silencio: falla y dice por qué.
exigir_servidor_activo() {
  local por=''
  # La de una mudanza se hace justo así: con el servidor ya cerrado.
  [[ "$1" != mudanza ]] || return 0
  if en_espera; then por="Este servidor está en espera"
  elif otro_atiende_el_panel; then por="Otro servidor atiende ya el nombre de este panel"
  else anotar_sin_copias ''; return 0; fi
  por+=": no se hacen copias, para no ponerlas por delante de las del servidor en uso."
  # No ha empezado ninguna: que no quede anotada como fallida (al_salir, en copias.sh).
  # shellcheck disable=SC2034
  COPIA_EN_MARCHA=0
  [[ ! "$1" =~ ^(manual|panel)$ ]] || die "$por"
  warn "$por"
  anotar_sin_copias "$por"
  return 1
}
