# shellcheck shell=bash
# Restaurar todo con lo último que haya: la copia completa de la noche y, encima,
# las parciales que se hicieron después (las de cada hora y las de antes de
# actualizar). Sin esto, un servidor perdido por la tarde volvería con las
# facturas y el correo de la noche anterior.
#
# No cambia cómo se restaura: se prepara un manifiesto que combina los de las
# copias elegidas, y restaurar_todo lo lee como uno normal. De las posteriores
# salen el panel de Skyway y el correo, con el código que tenían: una base solo
# funciona con la versión que la escribió o con una posterior. Las webs, sus
# bases y sus imágenes salen siempre de la completa.
#
# Se aplica al restaurar la completa más reciente. Quien pide una copia o una
# fecha concretas recibe justo esa.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

es_la_ultima_completa() {
  jq -e --arg id "$EJECUCION" "$JQ_EJECUCIONES"' | map(select(.alcance == "todo" and .resultado != "incompleta")) | first | .id == $id' \
    >/dev/null 2>&1 <<< "$INSTANTANEAS"
}

# posterior_de <skyway|correo> <skyway|mailway: su clave en el manifiesto>: deja en
# POSTERIOR el manifiesto de la última copia válida de esa parte hecha después de
# la completa, o nada si no hay o no se puede usar.
POSTERIOR=''
posterior_de() {
  local parte="$1" clave="$2" id f
  POSTERIOR=''
  id="$(jq -r --arg a "$parte" --arg id "$EJECUCION" "$JQ_EJECUCIONES"' | map(select(.alcance == $a and .resultado != "incompleta" and .id > $id))
    | first | .id // empty' <<< "$INSTANTANEAS")"
  [[ -n "$id" ]] || return 0
  # En un subshell: si no se puede leer, esa parte vuelve a la completa y se dice.
  if ! ( cargar_manifiesto "$id" ) 2>/dev/null; then
    warn "La copia $id, posterior a la completa, no se puede leer: se usa la completa para esa parte."
    return 0
  fi
  f="$ESTADO_DIR/ejecuciones/$id.json"
  if ! jq -e --slurpfile c "$MANIFIESTO" --arg k "$clave" '
      .[$k].git.commit as $commit
      | ($commit != null and $commit == $c[0][$k].git.commit) or any(.elementos[]; .tipo == "codigo" and .snapshot != null)' "$f" >/dev/null 2>&1; then
    warn "La copia $id es de otra versión y no lleva su código: se usa la completa para esa parte. Cuando el servidor esté actualizado, «sudo skyway copias restaurar $parte --ejecucion $id» la recupera."
    return 0
  fi
  POSTERIOR="$f"
}

combinar_posteriores() {
  local sky mw combinado
  posterior_de skyway skyway; sky="$POSTERIOR"
  posterior_de correo mailway; mw="$POSTERIOR"
  [[ -n "$sky$mw" ]] || return 0
  [[ -n "$TRABAJO" && -d "$TRABAJO" ]] || nuevo_trabajo
  combinado="$TRABAJO/manifiesto-combinado.json"
  jq --slurpfile sky "${sky:-/dev/null}" --slurpfile mw "${mw:-/dev/null}" '
    . as $completa
    | def pieza($m; $t): [$m.elementos[] | select(.tipo == $t and .snapshot != null)] | first | .snapshot // null;
      def origen($m): {ejecucion: $m.ejecucion, inicio: $m.inicio, config: pieza($m; "config"), codigo: pieza($m; "codigo")};
      # Los volúmenes de la posterior sustituyen a los suyos. Con «conservar», lo
      # que ella no lleva sale antes de la completa («previo»).
      def cambiar_volumenes($m; $de):
        [$m.elementos[] | select(.tipo == "volumen" and .snapshot != null and .origen == $de)] as $nuevos
        | .elementos |= (
            . as $antes
            | map(select(.tipo != "volumen" or (.nombre as $n | any($nuevos[]; .nombre == $n) | not)))
              + ($nuevos | map(. as $v | . + {previo: (if .conservar then [$antes[] | select(.tipo == "volumen" and .nombre == $v.nombre) | .snapshot] | first else null end)})));
    if $mw[0] then .mailway = $mw[0].mailway | cambiar_volumenes($mw[0]; "mailway") | .posteriores.correo = origen($mw[0]) else . end
    | if $sky[0] then
        ($sky[0].skyway.inventario.proyectos // []) as $proyectos
        | .skyway = ($sky[0].skyway | if ($proyectos | length) == 0 then .inventario = $completa.skyway.inventario else . end)
        | .servidor.ipv4 = ($sky[0].servidor.ipv4 // .servidor.ipv4)
        | cambiar_volumenes($sky[0]; "sistema")
        | .posteriores.skyway = origen($sky[0])
        # La imagen que lleva la completa de cada web, por si la versión publicada
        # después no se puede volver a construir. El panel de Mailway solo si su
        # base es de la misma versión.
        | (.mailway.version == $completa.mailway.version) as $mismo_mailway
        | (.mailway.panel.contenedor // "") as $panel
        | ([$completa.skyway.inventario.proyectos[]?.servicios[] | {key: .id, value: .despliegue}] | from_entries) as $antes
        | if ($proyectos | length) > 0 then
            .skyway.inventario.proyectos |= map(.servicios |= map(
              .despliegueCompleta = (if $mismo_mailway or ((.contenedores // []) | index($panel)) == null then $antes[.id] else null end)))
            # Un proyecto o un servicio eliminado después de la completa no vuelve.
            | ([$proyectos[].servicios[].id]) as $vivos
            | .elementos |= map(select((.servicio // null) as $s | $s == null or ($vivos | index($s)) != null))
          else . end
      else . end' "$MANIFIESTO" > "$combinado" || die "No se han podido combinar las copias. Repite la orden con «--solo-completa»."
  MANIFIESTO="$combinado"
}

resumen_posteriores() {
  jq -r 'def hora: .inicio[0:16] | sub("T"; " ");
    if .posteriores == null then empty else
      "Panel de Skyway: \(if .posteriores.skyway then "copia \(.posteriores.skyway.ejecucion) (\(.posteriores.skyway | hora) UTC)" else "el de la copia completa" end)",
      (if .mailway then "Correo: \(if .posteriores.correo then "copia \(.posteriores.correo.ejecucion) (\(.posteriores.correo | hora) UTC)" else "el de la copia completa" end)" else empty end)
    end' "$MANIFIESTO"
}

# superponer <config|codigo> <carpeta con lo de la completa>: pone encima lo de las posteriores.
superponer() {
  local tipo="$1" destino="$2" parte pieza snap
  while IFS=$'\t' read -r parte snap; do
    [[ -n "$snap" ]] || continue
    if [[ "$parte" == correo ]]; then pieza=mailway; else pieza=skyway; fi
    [[ "$tipo" == codigo ]] && pieza+=.bundle
    rm -rf "${destino:?}/$pieza"
    restic_ -v "$destino:/salida" -- restore "$snap:/elementos/$tipo" --target /salida --include "/$pieza" >/dev/null \
      || die "No se ha podido leer la copia posterior ($tipo). Repite la orden con «--solo-completa»."
  done < <(jq -r --arg t "$tipo" '.posteriores // {} | to_entries[] | select(.value[$t] != null) | "\(.key)\t\(.value[$t])"' "$MANIFIESTO")
}
