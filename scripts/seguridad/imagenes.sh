#!/usr/bin/env bash
# Construye/descarga imágenes exclusivamente para el análisis del runner.
# No las ejecuta, publica ni arranca un compose.
set -euo pipefail
umask 077

dir="${1:?Indica un directorio temporal de análisis}"
mkdir -p "$dir"
dir="$(cd "$dir" && pwd)"
rm -f "$dir/imagenes.sarif"
error() { echo "Revisión de imágenes incompleta. Repetir y revisar el escáner." >&2; exit 1; }

# Versión y huella del asset oficial Linux x86_64 de Trivy. Renovarlas juntas
# cuando se revise la herramienta; no usar un instalador o etiqueta flotante.
version=0.77.0
sha=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
[ "$(uname -m)" = x86_64 ] || error
curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
  -o "$dir/trivy.tgz" "https://github.com/aquasecurity/trivy/releases/download/v$version/trivy_${version}_Linux-64bit.tar.gz" 2>"$dir/descarga.log" || error
printf '%s  %s\n' "$sha" "$dir/trivy.tgz" | sha256sum -c - >/dev/null || error
tar -xzf "$dir/trivy.tgz" -C "$dir" trivy || error
"$dir/trivy" --version

# La imagen propia es la del Dockerfile real. Las dos configuraciones de Compose
# se resuelven sin archivo de entorno de producción; no se arranca ningún servicio.
docker build --pull -t skyway-panel:security . >"$dir/build.log" 2>&1 || error
docker compose --env-file /dev/null -f docker-compose.yml config --format json >"$dir/base.json" 2>"$dir/compose.log" || error
docker compose --env-file /dev/null -f docker-compose.yml -f docker-compose.ipv6.yml config --format json >"$dir/ipv6.json" 2>>"$dir/compose.log" || error
node scripts/seguridad/informes.mjs lista-imagenes "$dir/base.json" "$dir/ipv6.json" >"$dir/imagenes.tsv" || error

: > "$dir/informes.tsv"
numero=0
analizar() {
  local componente="$1" ubicacion="$2" imagen="$3" fichero
  numero=$((numero + 1))
  fichero="$dir/imagen-$numero.json"
  # Solo vulnerabilidades, sin datos de contenedores en marcha. El EOL o un
  # error de red se consideran análisis incompleto, nunca un informe limpio.
  "$dir/trivy" --cache-dir "$dir/cache" image --image-src docker --scanners vuln \
    --format json --output "$fichero" --quiet --no-progress --ignore-unfixed=false \
    --exit-code 0 --exit-on-eol 3 --timeout 10m "$imagen" >"$dir/trivy-$numero.log" 2>&1 || error
  [ -s "$fichero" ] || error
  printf '%s\t%s\t%s\n' "$componente" "$ubicacion" "$fichero" >> "$dir/informes.tsv"
}
analizar panel Dockerfile skyway-panel:security
while IFS=$'\t' read -r componente ubicacion imagen; do
  [ -n "$imagen" ] || error
  docker pull "$imagen" >"$dir/pull.log" 2>&1 || error
  analizar "$componente" "$ubicacion" "$imagen"
done < "$dir/imagenes.tsv"

# Las incidencias prioritarias (2) se distinguen de un informe roto (1);
# el workflow sube el informe antes de marcar la revisión como necesaria.
node scripts/seguridad/informes.mjs imagenes "$dir/informes.tsv" "$dir/imagenes.sarif"
