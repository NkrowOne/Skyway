#!/usr/bin/env bash
# Comprueba que el complemento de Traefik del repositorio (escudo/bouncer) es el
# original de su autor: lo descarga con Go, que verifica su huella y la de sus
# dependencias en el registro público (sum.golang.org), y compara fichero a
# fichero. SHA256SUMS solo dice que nadie lo ha tocado desde que se copió; esto,
# que lo que se copió es lo publicado. Necesita Go y red.
set -euo pipefail
cd "$(dirname "$0")/../.."
unset GOFLAGS GONOSUMDB GONOSUMCHECK GOPRIVATE GOINSECURE
export GOSUMDB=sum.golang.org

modulo=github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin
version="$(sed -n 's#.*\./escudo/bouncer/\(v[0-9.]*\):/plugins-local/src:ro.*#\1#p' docker-compose.yml)"
carpeta="escudo/bouncer/$version"
[[ -n "$version" && -d "$carpeta/$modulo" ]] || { echo "✗ No existe el complemento que monta docker-compose.yml ($carpeta)" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'chmod -R u+w "$tmp"; rm -rf "$tmp"' EXIT
export GOMODCACHE="$tmp/cache"
origen="$(cd "$tmp" && go mod download -json "$modulo@$version" | sed -n 's/^\t"Dir": "\(.*\)",*$/\1/p')"
cp -R "$origen" "$tmp/original"
chmod -R u+w "$tmp/original"
(cd "$tmp/original" && rm -rf vendor && go mod vendor)

# De más: un fichero que no esté en el original. Distinto: uno cambiado.
fallos=0
while IFS= read -r f; do
  if ! cmp -s "$carpeta/$modulo/$f" "$tmp/original/$f"; then echo "✗ no coincide con el original: $f" >&2; fallos=1; fi
done < <(cd "$carpeta/$modulo" && find . -type f)
sobran="$(cd "$carpeta" && find . -type f ! -path "./$modulo/*" ! -name SHA256SUMS)"
if [[ -n "$sobran" ]]; then echo "✗ ficheros ajenos al complemento: $sobran" >&2; fallos=1; fi
(cd "$carpeta" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum) | cmp - "$carpeta/SHA256SUMS" || fallos=1

if (( fallos )); then exit 1; fi
echo "✓ El complemento es el original $modulo@$version"
