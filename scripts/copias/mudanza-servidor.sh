# shellcheck shell=bash
# El servidor entero a otro («skyway mudanza cerrar-servidor», docs/MUDANZA.md).
#
# Es la restauración completa de siempre (restaurar.sh) con una copia hecha a
# propósito: con todo cerrado, para que no quede nada escrito después de ella.
#
#   servidor nuevo                              servidor actual
#   restaurar.sh --preparar   días antes: baja
#                             la última copia
#                                               cerrar-servidor: detiene, copia y
#                                               lo deja todo apagado
#   restaurar.sh              baja la diferencia,
#                             cambia el DNS y arranca
#
# Aquí no se borra nada: «reabrir-servidor» lo deja como estaba.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# De «restaurar todo» (copias.sh): bajar los datos sin arrancar nada, y la IPv6 de
# este servidor («ninguna» retira los registros AAAA).
# shellcheck disable=SC2034
SOLO_PREPARAR=0
# shellcheck disable=SC2034
IPV6_NUEVA=''

fichero_cierre() { printf '%s/cierre-servidor.json' "$PROPIO_ESTADO_DIR"; }
espera_() { docker exec skyway node server/dist/tools/espera.js "$@"; }

# Los programas de los proyectos en marcha, sin sus bases: con ellas en marcha, la
# copia lleva también su volcado.
programas_en_marcha() {
  local id
  while IFS= read -r id; do docker ps -q --filter "label=skyway.service=$id"; done \
    < <(docker exec skyway node server/dist/tools/copias.js inventario | jq -r '.proyectos[].servicios[] | select(.tipo != "database") | .id')
}

# Los que Docker arranca con el servidor aunque se hayan detenido a mano, como la
# entrada de visitas. En un servidor cerrado no puede volver ninguno: al cerrarlo se
# les quita, y al abrirlo se les devuelve.
siempre_con_el_servidor() {
  docker ps -aq | xargs -r docker inspect -f '{{if eq .HostConfig.RestartPolicy.Name "always"}}{{slice .Name 1}}{{end}}' | grep . || true
}

# Uno a medias arrancaría su programa después de detenerlos todos, durante la copia final.
exigir_sin_despliegues() {
  local hay
  hay="$(herramienta_mudanza despliegues | jq -r 'join(", ")')" || die "Skyway no ha podido decir si hay despliegues en curso."
  [[ -z "$hay" ]] || die "Hay despliegues en curso: $hay. Espera a que terminen y repite la orden."
}

cmd_mudanza_cerrar_servidor() {
  [[ $# -eq 0 ]] || die "«cerrar-servidor» no lleva nada detrás."
  abrir_mudanza
  cargar_config
  exigir_conexion
  [[ ! -f "$(fichero_cierre)" ]] || die "Este servidor ya está cerrado. Para abrirlo otra vez: sudo skyway mudanza reabrir-servidor"
  [[ "$(espera_ estado | jq -r '.enEspera')" == false ]] || die "Este servidor está en espera: no es el que está en uso."
  localizar_mailway
  exigir_sin_despliegues
  titulo "Cerrar este servidor para pasarlo a otro"
  confirmar "Las webs, el correo y el panel dejan de funcionar hasta que arranquen en el servidor nuevo. ¿Empezar?" || { info "Cancelado."; return 0; }

  local id t0=$SECONDS temporizadores='' c
  if hay_systemd; then temporizadores="$(systemctl list-unit-files --state=enabled --no-legend 'skyway-*.timer' 'mailway-*.timer' 2>/dev/null | awk '{ print $1 }')"; fi
  jq -n --arg d "$(ahora_iso)" --arg c "$(docker ps --format '{{.Names}}')" --arg t "$temporizadores" --arg s "$(siempre_con_el_servidor)" \
    '{desde: $d, siempre: ($s | split("\n") | map(select(. != ""))), contenedores: ($c | split("\n") | map(select(. != ""))), temporizadores: ($t | split("\n") | map(select(. != "")))}' | escribir_atomico "$(fichero_cierre)" 600
  # shellcheck disable=SC2034 # la lee mudanza_al_salir
  MUDANZA_SI_FALLA=reabrir-servidor
  # Primero lo que trabaja sin que nadie lo pida (cobros, renovaciones, correos) y la entrada de visitas.
  espera_ poner --motivo mudanza >/dev/null || die "Skyway no ha podido quedar en espera."
  for c in $temporizadores; do systemctl disable --now "$c" >/dev/null 2>&1 || true; done
  for c in $(jq -r '.siempre[]' "$(fichero_cierre)"); do docker update --restart=no "$c" >/dev/null || die "«$c» volvería a arrancar con el servidor: no se ha podido cambiar."; done
  docker stop -t 30 skyway-traefik >/dev/null || die "No se ha podido detener la entrada de visitas."
  # Otra vez, ahora que ya no puede llegar ninguno más.
  exigir_sin_despliegues
  if [[ -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]] && ! correo_en_otro_servidor; then parar_pila_de_correo; fi
  programas_en_marcha | xargs -r docker stop -t 60 >/dev/null || die "Hay programas que no se han detenido."
  ok "Detenido. Solo quedan en marcha las bases, para copiarlas."
  id="$(copia_final todo)" || die "La copia final no ha terminado bien."
  docker ps -q | xargs -r docker stop -t 60 >/dev/null || die "Hay contenedores que no se han detenido."
  MUDANZA_SI_FALLA=''
  ok "Servidor cerrado en $(duracion_legible $((SECONDS - t0))). La copia final es la $id."
  info "Ahora, en el servidor nuevo: sudo bash restaurar.sh"
  info "Este no tiene que volver a encenderse con el otro en marcha: apágalo en el panel de su proveedor."
  info "Para volver a este servidor, con los datos de ahora: sudo skyway mudanza reabrir-servidor"
}

# Arranca lo que estaba en marcha. Lo usan la vuelta atrás y un cierre cortado.
reabrir_servidor() {
  local nombre fallidos='' t
  while IFS= read -r nombre; do
    docker update --restart=always "$nombre" >/dev/null 2>&1 || fallidos+="$nombre "
  done < <(jq -r '.siempre // [] | .[]' "$(fichero_cierre)")
  # El panel primero y la entrada de visitas al final.
  while IFS= read -r nombre; do
    docker start "$nombre" >/dev/null 2>&1 || fallidos+="$nombre "
  done < <(jq -r '.contenedores | ([.[] | select(. == "skyway")] + [.[] | select(. != "skyway" and . != "skyway-traefik" and (startswith("mailway-") | not))] + [.[] | select(. == "skyway-traefik")])[]' "$(fichero_cierre)")
  localizar_mailway
  if [[ -n "$MAILWAY_DIR" ]] && jq -e '.contenedores | index("mailway-mail")' "$(fichero_cierre)" >/dev/null; then arrancar_pila_de_correo || fallidos+="correo "; fi
  for t in $(jq -r '.temporizadores[]' "$(fichero_cierre)"); do systemctl enable --now "$t" >/dev/null 2>&1 || true; done
  esperar_panel 300 || fallidos+="panel "
  [[ -z "$fallidos" ]] || { fallo "No ha arrancado: $fallidos"; return 1; }
  rm -f "$(fichero_cierre)"
}

# Volver a cobrar, renovar y escribir a los clientes lo decide una persona, en el
# panel y con su sesión (docs/FUNCIONALIDAD.md §9.3): ningún programa lo activa.
decir_que_sigue_en_espera() {
  warn "Skyway está en espera: no cobra, no renueva ni escribe a nadie. Entra en su panel y pulsa «Activar este servidor»."
}

# devolver_direcciones <IP del nuevo> <IPv6 del nuevo o vacía> <IP de este>
devolver_direcciones() {
  local ipv6 salida
  local -a v6=()
  ipv6="$(docker exec skyway node server/dist/tools/copias.js inventario | jq -r '.ajustes.serverIpv6 // empty')"
  if [[ -n "$2" && -n "$ipv6" ]]; then v6=(--ipv6-anterior "$2" --ipv6-nueva "$ipv6"); fi
  salida="$(herramienta_mudanza dns --pieza todo --ip-anterior "$1" --ip-nueva "$3" ${v6[@]+"${v6[@]}"} --aplicar si)" \
    || warn "Alguna dirección no ha vuelto a este servidor. Cámbiala en Cloudflare."
  mostrar_dns "${salida:-null}"
}

cmd_mudanza_reabrir_servidor() {
  local desde='' desde_ipv6='' ip=''
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --desde) desde="${2:-}"; shift;;
      --desde-ipv6) desde_ipv6="${2:-}"; shift;;
      --ip) ip="${2:-}"; shift;;
      *) die "Opción desconocida para «reabrir-servidor»: $1";;
    esac
    shift
  done
  exigir_root; need jq; docker_disponible
  tomar_cerrojo
  trap mudanza_al_salir EXIT
  [[ -f "$(fichero_cierre)" ]] || die "Este servidor no está cerrado."
  warn "Vuelve con los datos de $(jq -r '.desde' "$(fichero_cierre)") (UTC). Lo que se haya guardado después en el servidor nuevo no está aquí."
  confirmar "¿Está apagado el servidor nuevo y quieres abrir este?" || { info "Cancelado."; return 0; }
  if [[ -z "$desde" && "$ASUMIR_SI" != 1 ]]; then desde="$(preguntar 'Dirección IPv4 del servidor nuevo, si las direcciones ya habían cambiado')"; fi
  [[ -z "$desde" || "$desde" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "«$desde» no es una dirección IPv4."
  if [[ -n "$desde" ]]; then ip="$(direccion_de_aqui "$ip")"; fi
  reabrir_servidor || die "Revisa lo que no ha arrancado y repite la orden."
  if [[ -n "$desde" ]]; then devolver_direcciones "$desde" "$desde_ipv6" "$ip"; fi
  ok "Este servidor vuelve a estar en marcha."
  decir_que_sigue_en_espera
}

# ---------- los demás servicios ----------

# Stripe, Dondominio, Cloudflare, GitHub, Telegram, la IA y el correo, preguntados
# desde este servidor: con otra IP, alguno puede no admitirlo. 1 si falla alguno que
# funcionaba. No guarda nada ni avisa por los canales, que son los del anterior.
revisar_conexiones() {
  local salida perdidas
  salida="$(herramienta_mudanza conexiones 2>/dev/null)" || return 2
  titulo "Servicios conectados"
  jq -r '.[] | if .error then "  ✗ \(.nombre): \(.error)\(if .funcionaba then "" else " Ya fallaba antes." end)" else "  ✓ \(.nombre)" end' <<< "$salida"
  perdidas="$(jq -r '[.[] | select(.error and .funcionaba) | .nombre] | join(", ")' <<< "$salida")"
  [[ -z "$perdidas" ]] || { warn "Desde este servidor no funciona: $perdidas. Si el servicio limita la IP, da de alta la de este servidor en su panel."; return 1; }
}

cmd_mudanza_conexiones() {
  [[ $# -eq 0 ]] || die "«conexiones» no lleva nada detrás."
  exigir_root; need jq; docker_disponible
  local codigo=0
  revisar_conexiones || codigo=$?
  [[ "$codigo" != 2 ]] || die "Skyway no ha podido comprobarlos: tiene que estar en marcha y en la versión de esta orden."
  return "$codigo"
}
