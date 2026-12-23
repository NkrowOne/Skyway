#!/usr/bin/env bash
# Prueba de con qué herramientas restaura restaurar.sh. Docker, restic y curl son de
# mentira y no hace falta ser root en la máquina: tarda unos segundos. La restauración
# de verdad, con versiones distintas, es prueba-servidor-nuevo.sh con
# COPIAS_PRUEBA_ANTERIORES. La CI la ejecuta en copias.yml.
#
#   sudo bash scripts/copias/prueba-herramientas.sh     # código 1 si algo falla
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$(id -u)" == 0 ]] || { echo "Ejecútala como root: restaurar.sh lo exige." >&2; exit 2; }
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export TMP COPIAS_CONFIG_DIR="$TMP/etc" COPIAS_ESTADO_DIR="$TMP/var" NO_COLOR=1
FALLOS=0
bien() { printf '  ✓ %s\n' "$*"; }
mal() { printf '  ✗ %s\n' "$*"; FALLOS=$((FALLOS + 1)); }

mkdir -p "$TMP/bin" "$TMP/copias"
printf '#!/bin/sh\necho 200\n' > "$TMP/bin/curl"
# De restic solo entiende lo que usa restaurar.sh: la lista de manifiestos, el código
# de una copia y sacarlo a una carpeta.
cat > "$TMP/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
salida=''; args=("$@")
for ((i = 0; i < $#; i++)); do
  case "${args[$i]}" in
    *:/salida) salida="${args[$i]%:/salida}";;
    tipo:manifiesto) cat "$TMP/manifiestos.json"; exit 0;;
    ejecucion:*,tipo:codigo)
      id="${args[$i]#ejecucion:}"; id="${id%,tipo:codigo}"
      if [[ -d "$TMP/copias/$id" ]]; then printf '[{"id":"%s","time":"2026-12-23T00:00:00Z"}]' "$id"; else echo '[]'; fi
      exit 0;;
    *:/elementos/codigo) mkdir -p "$salida/copias"; cp "$TMP/copias/${args[$i]%:/elementos/codigo}"/* "$salida/copias/"; exit 0;;
  esac
done
DOCKER
chmod 755 "$TMP/bin/"*
cat > "$TMP/datos.txt" <<'DATOS'
S3_ENDPOINT=http://127.0.0.1:1
S3_REGION=r
S3_BUCKET=b
S3_PREFIJO=p
S3_ACCESS_KEY=a
S3_SECRET_KEY=s
CONTRASENA=c
DATOS

# copia <id> <alcance> <nuevas|antiguas|sin-codigo> [resultado]
copia() {
  jq -c --arg id "$1" --arg a "$2" --arg r "${4:-correcta}" \
    '. + [{time: "2026-12-23T00:00:00Z", tags: ["tipo:manifiesto", "ejecucion:\($id)", "alcance:\($a)", "resultado:\($r)"]}]' "$TMP/manifiestos.json" > "$TMP/m" && mv "$TMP/m" "$TMP/manifiestos.json"
  [[ "$3" != sin-codigo ]] || return 0
  mkdir -p "$TMP/copias/$1"
  { printf 'echo "herramientas=%s $*"\n' "$1"; if [[ "$3" == nuevas ]]; then echo '# --con-posteriores'; fi; } > "$TMP/copias/$1/copias.sh"
  if [[ "$3" == nuevas ]]; then : > "$TMP/copias/$1/por-partes.sh"; fi
}
de_cero() { rm -rf "$TMP/copias" "$COPIAS_CONFIG_DIR"* "$COPIAS_ESTADO_DIR"*; mkdir -p "$TMP/copias"; echo '[]' > "$TMP/manifiestos.json"; }
# espera <descripción> <lo que recibe copias.sh> [opciones de restaurar.sh…]
espera() {
  local d="$1" quiero="$2" hay; shift 2
  hay="$(PATH="$TMP/bin:$PATH" bash "$DIR/restaurar.sh" --datos "$TMP/datos.txt" -y "$@" 2> "$TMP/err" < /dev/null || true)"
  if [[ "$hay" == "$quiero" ]]; then bien "$d"; else mal "$d (esperado: $quiero; hay: $hay)"; tail -n 5 "$TMP/err" >&2; fi
}
dice() { if grep -qF -- "$1" "$TMP/err"; then bien "y lo dice"; else mal "No dice «$1»"; tail -n 5 "$TMP/err" >&2; fi; }

C=20261223-023509
de_cero; copia "$C" todo nuevas; copia 20261223-042100 skyway nuevas
espera "La completa sabe unir: con sus propias herramientas" "herramientas=$C restaurar todo --ejecucion $C --con-posteriores -y"

de_cero; copia "$C" todo antiguas; copia 20261223-022000 skyway nuevas; copia 20261223-042100 skyway nuevas; copia 20261223-042200 correo nuevas
espera "La completa no sabe: con las de la última de cada hora" "herramientas=20261223-042200 restaurar todo --ejecucion $C --con-posteriores -y"
dice 'Con las herramientas de la copia 20261223-042200'
espera "Solo el correo, también" "herramientas=20261223-042200 restaurar correo -y" --solo-correo
espera "Con una copia pedida a propósito, las suyas" "herramientas=$C restaurar todo --ejecucion $C -y" --ejecucion "$C"
espera "Con «--solo-completa», también" "herramientas=$C restaurar todo --ejecucion $C -y" --solo-completa

de_cero; copia "$C" todo antiguas; copia 20261223-042100 skyway nuevas; copia 20261223-042200 correo sin-codigo; copia 20261223-052100 skyway nuevas incompleta
espera "Si la última no trae su código, con las de la anterior; una incompleta no cuenta" "herramientas=20261223-042100 restaurar todo --ejecucion $C --con-posteriores -y"

de_cero; copia "$C" todo antiguas; copia 20261223-042100 skyway sin-codigo; copia 20261223-042200 correo antiguas
espera "Si ninguna sirve, restaura la completa" "herramientas=$C restaurar todo --ejecucion $C -y"
dice 'ninguna trae herramientas que sepan unirlas'

de_cero; copia "$C" todo antiguas; copia 20261223-022000 skyway nuevas
espera "Sin copias posteriores, la completa y sin avisos" "herramientas=$C restaurar todo --ejecucion $C -y"
if grep -q '!' "$TMP/err"; then mal "Avisa sin motivo"; else bien "sin avisos"; fi

echo
if (( FALLOS > 0 )); then echo "$FALLOS comprobaciones fallidas."; exit 1; fi
echo "Todo correcto."
