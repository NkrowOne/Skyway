#!/bin/sh
# Arranque de Traefik con el escudo (docs/ESCUDO.md): el de la imagen, con dos
# pasos antes.
set -eu

# 1. El complemento es el revisado: los mismos ficheros, ni uno más ni uno
#    distinto. Se ejecuta dentro de Traefik, que ve todo el tráfico; si no
#    coincide, no se arranca. La lista la comprueba la CI contra el original
#    (scripts/escudo/verificar-complemento.sh).
complemento=/plugins-local/src
(cd "$complemento" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum) > /tmp/complemento.sha256
if ! cmp -s /tmp/complemento.sha256 "$complemento/SHA256SUMS"; then
  echo 'escudo: los ficheros del complemento de CrowdSec no coinciden con SHA256SUMS. Traefik no arranca.' >&2
  exit 1
fi

# 2. La clave entre Traefik y CrowdSec se genera aquí, en el servidor, la primera
#    vez. Vive en su propio volumen, que solo montan los dos.
clave=/escudo/clave/clave
if [ ! -s "$clave" ]; then
  umask 077
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$clave.nueva"
  # De una vez: CrowdSec nunca lee una clave a medias.
  mv "$clave.nueva" "$clave"
fi

exec /entrypoint.sh "$@"
