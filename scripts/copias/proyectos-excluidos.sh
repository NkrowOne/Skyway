# shellcheck shell=bash
# Proyectos que no salen del servidor: se quedan fuera de las copias externas
# (EXCLUIR_PROYECTOS) y se puede retirar lo que ya se copió. Hace falta cuando
# el dueño de los datos no autoriza el destino (RGPD, art. 28.2).
#
# Lo carga copias.sh con «source»: usa sus funciones y variables (restic_,
# CFG_*, INSTANTANEAS, MANIFIESTO…). Lo que NO alcanza, en docs/COPIAS.md §8.1.

# EXCLUIR_PROYECTOS guarda, por proyecto, <prj>:<svc,svc…>:<volumen,volumen…>.
# Los servicios y los volúmenes se anotan porque el inventario los olvida al
# borrar el proyecto, pero sus datos pueden seguir en el servidor: sin la nota,
# el volumen se copiaría «sin regla» y las copias locales, con el panel.

# separar_excluidos <EXCLUIR_PROYECTOS> < inventario de Skyway
# → {ajuste, inventario, volumenes, carpetas}: el ajuste puesto al día con lo
# que dice hoy el inventario, el inventario sin esos proyectos, sus volúmenes
# (menos los que use otro proyecto) y, dentro de los datos del panel, las
# carpetas con las copias locales de sus bases.
separar_excluidos() {
  jq -c --arg ajuste "$1" '
    def lista: split(",") | map(select(. != ""));
    ($ajuste | split(" ") | map(select(. != "") | split(":") | {id: .[0], servicios: ((.[1] // "") | lista), volumenes: ((.[2] // "") | lista)})) as $anotados
    | ($anotados | map(.id)) as $ids
    | .proyectos as $todos
    | .proyectos |= map(select(.id as $i | $ids | index($i) | not))
    | [.proyectos[].servicios[].volumenes[]?] as $en_uso
    | [$anotados[] | .id as $i | [$todos[] | select(.id == $i) | .servicios[]] as $hoy
        | {id: $i, servicios: ((.servicios + [$hoy[].id]) | unique),
           volumenes: ((.volumenes + [$hoy[].volumenes[]?]) | unique | map(select(. as $v | $en_uso | index($v) | not)))}] as $excluidos
    | {ajuste: ([$excluidos[] | "\(.id):\(.servicios | join(",")):\(.volumenes | join(","))"] | join(" ")),
       inventario: .,
       volumenes: ([$excluidos[].volumenes[]] | unique),
       carpetas: [$excluidos[].servicios[] | "backups/" + .]}'
}

# aplicar_exclusion: deja fuera de INV_SKYWAY los proyectos excluidos y pone al
# día la nota si han cambiado (un servicio nuevo, por ejemplo).
aplicar_exclusion() {
  local ajuste
  EXCLUSION="$(separar_excluidos "$CFG_EXCLUIR_PROYECTOS" <<< "$INV_SKYWAY")"
  INV_SKYWAY="$(jq -c '.inventario' <<< "$EXCLUSION")"
  ajuste="$(jq -r '.ajuste' <<< "$EXCLUSION")"
  if [[ "$ajuste" != "$CFG_EXCLUIR_PROYECTOS" ]]; then CFG_EXCLUIR_PROYECTOS="$ajuste"; escribir_config; fi
}

# quitar_retirados < manifiesto, con las instantáneas que quedan en el fichero $1
# Un elemento cuya instantánea ya no está no se puede restaurar. Se quita, y su
# proyecto sale del inventario, para que la copia se comporte como si nunca lo
# hubiera llevado: si no, restaurar todo se pararía a la mitad. Un volumen que
# comparte con otro proyecto conserva su instantánea y se queda.
quitar_retirados() {
  jq --slurpfile quedan "$1" '
    ($quedan[0] | map({key: .id, value: true}) | from_entries) as $hay
    | [.elementos[] | select(.snapshot != null and ($hay[.snapshot] | not) and .proyecto != null) | .proyecto] as $retirados
    | if ($retirados | length) == 0 then . else
        .elementos |= map(select(.proyecto as $p | $p == null or ($retirados | index($p) | not) or (.snapshot != null and $hay[.snapshot])))
        | .skyway.inventario.proyectos |= map(select(.id as $i | $retirados | index($i) | not))
        | .retirados = (((.retirados // []) + $retirados) | unique)
      end'
}

# Aplica quitar_retirados al manifiesto cargado. En un kit no: solo trae parte.
ajustar_manifiesto_retirados() {
  [[ -z "$REPO_LOCAL" && -n "$INSTANTANEAS" ]] || return 0
  local lista="$MANIFIESTO.instantaneas"
  printf '%s' "$INSTANTANEAS" > "$lista"
  if quitar_retirados "$lista" < "$MANIFIESTO" > "$MANIFIESTO.tmp"; then mv -f "$MANIFIESTO.tmp" "$MANIFIESTO"; else rm -f "$MANIFIESTO.tmp"; fi
  rm -f "$lista"
  local r; r="$(jq -r '(.retirados // []) | join(", ")' "$MANIFIESTO")"
  [[ -z "$r" ]] || warn "La copia $(jq -r '.ejecucion' "$MANIFIESTO") ya no tiene los datos de: $r."
}

proyecto_excluido() { [[ " $CFG_EXCLUIR_PROYECTOS" == *" $1:"* ]]; }

# por_retirar <prj> < manifiesto → {instantaneas, compartidos}. Un volumen que
# usan dos proyectos se anota solo en el primero: retirarlo se lo quitaría
# también al otro.
por_retirar() {
  jq -c --arg p "$1" '
    [.skyway.inventario.proyectos[]? | select(.id != $p) | .servicios[].volumenes[]?] as $de_otros
    | [.elementos[] | select(.proyecto == $p and .snapshot != null) | . + {compartido: (.tipo == "volumen" and (.nombre as $v | $de_otros | index($v) != null))}]
    | {instantaneas: map(select(.compartido | not) | .snapshot), compartidos: map(select(.compartido) | .nombre)}'
}

# Retira de todas las copias lo copiado por separado de un proyecto.
retirar_proyecto() {
  local id="$1" ej s plan
  local -a lote=()
  while IFS= read -r ej; do
    [[ -n "$ej" ]] || continue
    cargar_manifiesto "$ej"
    plan="$(por_retirar "$id" < "$MANIFIESTO")"
    while IFS= read -r s; do [[ -n "$s" ]] && lote+=("$s"); done < <(jq -r '.instantaneas[]' <<< "$plan")
    while IFS= read -r s; do
      [[ -z "$s" ]] || warn "La copia $ej conserva el volumen $s: también lo usa otro proyecto."
    done < <(jq -r '.compartidos[]' <<< "$plan")
  done < <(jq -r "$JQ_EJECUCIONES | .[].id" <<< "$INSTANTANEAS")
  if (( ${#lote[@]} == 0 )); then info "No queda nada copiado por separado de $id."; return 0; fi
  info "Retirando ${#lote[@]} instantáneas de $id…"
  local i
  for (( i = 0; i < ${#lote[@]}; i += 200 )); do restic_ -- forget "${lote[@]:i:200}" >/dev/null || return 1; done
  # Sin margen (0): con el 10 % habitual podrían quedar datos suyos sin borrar.
  restic_ -- prune --max-unused 0 >/dev/null || return 1
  leer_instantaneas
  # Los manifiestos guardados aquí se ajustan ya, para que la lista no los enseñe.
  while IFS= read -r ej; do [[ -z "$ej" ]] || cargar_manifiesto "$ej"; done < <(jq -r "$JQ_EJECUCIONES | .[].id" <<< "$INSTANTANEAS")
  actualizar_lista
}

# proyectos-excluidos [lista | excluir <prj_…> | incluir <prj_…> | retirar <prj_…>]
cmd_proyectos_excluidos() {
  local orden="${1:-lista}" id="${2:-}" inv respuesta=''
  exigir_root; need jq; docker_disponible
  cargar_config
  if [[ "$orden" == lista ]]; then tr ' ' '\n' <<< "${CFG_EXCLUIR_PROYECTOS:-(ninguno)}" | cut -d: -f1; return 0; fi
  [[ "$orden" =~ ^(excluir|incluir|retirar)$ && "$id" =~ ^prj_[0-9a-f]{16}$ ]] || die "Uso: skyway copias proyectos-excluidos [lista | excluir <prj_…> | incluir <prj_…> | retirar <prj_…>]"
  tomar_cerrojo
  case "$orden" in
    excluir)
      if proyecto_excluido "$id"; then info "$id ya estaba excluido."; return 0; fi
      localizar_skyway
      inv="$(inventario_skyway)"
      [[ -n "$inv" ]] || die "No se ha podido leer el inventario de Skyway."
      jq -e --arg id "$id" '.proyectos | any(.id == $id)' >/dev/null <<< "$inv" || die "No existe el proyecto $id en Skyway."
      # El correo de todos los clientes está en los mismos volúmenes.
      localizar_mailway
      local panel_mw; panel_mw="$(inventario_mailway | jq -r '.panel.contenedor // empty')"
      if [[ -n "$panel_mw" ]] && jq -e --arg id "$id" --arg c "$panel_mw" '.proyectos[] | select(.id == $id) | [.servicios[].contenedores[]?] | index($c) != null' >/dev/null <<< "$inv"; then
        die "Es el proyecto de Mailway: el correo es de todos los clientes y no se puede excluir."
      fi
      CFG_EXCLUIR_PROYECTOS="${CFG_EXCLUIR_PROYECTOS:+$CFG_EXCLUIR_PROYECTOS }$id::"
      INV_SKYWAY="$inv"
      aplicar_exclusion
      ok "$id se queda fuera de las próximas copias externas. Lo ya copiado sigue allí hasta que se retire.";;
    incluir)
      CFG_EXCLUIR_PROYECTOS="$(tr ' ' '\n' <<< "$CFG_EXCLUIR_PROYECTOS" | grep -v "^$id:" | paste -sd ' ' - || true)"
      escribir_config
      ok "$id vuelve a entrar en las copias externas.";;
    retirar)
      proyecto_excluido "$id" || die "Exclúyelo antes: si no, la próxima copia volvería a subirlo."
      printf '%s ' "Se retiran de todas las copias la base, los ficheros y las imágenes de $id. No se puede deshacer. Escribe RETIRAR para confirmarlo:" >&2
      IFS= read -r respuesta || true
      [[ "$respuesta" == RETIRAR ]] || { info "Cancelado."; return 0; }
      exigir_conexion
      leer_instantaneas
      nuevo_trabajo
      retirar_proyecto "$id" || die "No se ha podido retirar todo: vuelve a ejecutar la orden."
      ok "$id retirado de las copias. Con el bloqueo del bucket, el borrado definitivo llega unos 31 días después.";;
  esac
}
