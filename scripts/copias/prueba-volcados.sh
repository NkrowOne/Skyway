# shellcheck shell=bash
# Parte de la restauración de prueba mensual (copias.sh, prueba_restauracion):
# lee enteros los volcados de las bases de los proyectos de una copia, tal
# como están en el destino, y comprueba que están completos. No los carga en
# una base: el servidor es el de producción, y una carga gastaría su memoria.
#
# Lo carga copias.sh con «source»: usa su función restic_.

# Texto con el que cada motor cierra un volcado entero. Uno cortado se
# descomprime bien, pero no lo lleva. El archivo de Mongo no es texto: de él
# se comprueba que se descomprime hasta el final y que no está vacío.
marca_final_volcado() {
  case "$1" in
    postgres) printf 'PostgreSQL database dump complete';;
    mysql) printf 'Dump completed';;
  esac
}

# volcado_completo <instantánea> <ruta> <plantilla>
volcado_completo() {
  local snap="$1" ruta="$2" marca final
  marca="$(marca_final_volcado "$3")"
  # pipefail en su propio subshell: un fallo de restic o de gunzip cuenta.
  # Sin bytes nulos: bash los quitaría con un aviso por cada archivo de Mongo.
  final="$(set -o pipefail; restic_ -- dump "$snap" "$ruta" 2>/dev/null | gunzip -c 2>/dev/null | tail -c 4096 | tr -d '\0')" || return 1
  [[ -n "$final" ]] || return 1
  [[ -z "$marca" || "$final" == *"$marca"* ]]
}

# comprobar_volcados_copia <manifiesto> → frase para el detalle de la prueba.
# Falla si algún volcado de la copia no se puede leer entero.
comprobar_volcados_copia() {
  local manifiesto="$1" snap ruta plantilla nombre bien=0 sin_volcado
  local -a mal=()
  # Por el descriptor 4: restic corre en un contenedor y podría leer la entrada.
  while IFS=$'\t' read -r -u 4 snap ruta plantilla nombre; do
    if volcado_completo "$snap" "$ruta" "$plantilla"; then bien=$((bien + 1)); else mal+=("$nombre"); fi
  done 4< <(jq -r '
    ([(.skyway.inventario.proyectos // [])[] | . as $p | .servicios[] | {key: .id, value: "\($p.slug)/\(.slug)"}] | from_entries) as $nombres
    | .elementos[] | select(.tipo == "volcado" and .estado == "ok")
    | [.snapshot, .ruta, (.plantilla // "-"), ($nombres[.servicio] // .servicio)] | @tsv' "$manifiesto")
  sin_volcado="$(jq '[.elementos[] | select(.tipo == "volcado" and .estado != "ok")] | length' "$manifiesto")"
  printf ' Bases de los proyectos leídas enteras: %s.' "$bien"
  (( sin_volcado == 0 )) || printf ' Sin volcado en esta copia: %s.' "$sin_volcado"
  (( ${#mal[@]} == 0 )) || { printf ' No se pueden leer enteras: %s.' "${mal[*]}"; return 1; }
}
