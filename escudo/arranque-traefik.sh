#!/bin/sh
# Arranque de Traefik con el escudo (docs/ESCUDO.md): el de la imagen, con unos
# pasos antes. Sin «set -e» a propósito: por aquí entran todas las webs, así que
# nada de lo que falle aquí impide arrancar. Si falta algo de CrowdSec, Traefik
# arranca sin él y con el tope de visitas; la sonda del panel lo ve y avisa.
set -u

complemento=/plugins-local/src
clave=/escudo/clave/clave
modo=
motivo=
for a in "$@"; do
  case "$a" in --entrypoints.websecure.http.middlewares=*@file) modo="${a#*=}"; modo="${modo%@file}" ;; esac
done

# 1. El modo existe: con un nombre mal escrito en .env, Traefik no serviría nada.
case "$modo" in
  escudo | escudo-tope | escudo-apagado) ;;
  *) motivo="SKYWAY_ESCUDO=$modo no existe" ;;
esac

# 2. El complemento es el revisado: los mismos ficheros, ni uno más ni uno
#    distinto. Se ejecuta dentro de Traefik, que ve todo el tráfico; si no
#    coincide, no se carga. La lista la comprueba la CI contra el original
#    (scripts/escudo/verificar-complemento.sh).
sumas="$(cd "$complemento" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum)"
if [ -z "$sumas" ] || [ "$sumas" != "$(cat "$complemento/SHA256SUMS")" ]; then
  motivo='los ficheros del complemento de CrowdSec no coinciden con SHA256SUMS'
fi

# 3. La clave entre Traefik y CrowdSec se genera aquí, en el servidor, la primera
#    vez. Vive en su propio volumen, que solo montan los dos. Se mueve de una vez:
#    CrowdSec nunca lee una clave a medias.
if [ ! -s "$clave" ]; then
  (umask 077 && od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$clave.nueva") &&
    [ "$(wc -c < "$clave.nueva")" -eq 64 ] && mv "$clave.nueva" "$clave" ||
    motivo='no se ha podido guardar la clave de CrowdSec'
fi

if [ -n "$motivo" ]; then
  echo "escudo: $motivo. Traefik arranca sin CrowdSec, solo con el tope de visitas." >&2
  # Quien lo ha apagado en .env lo sigue teniendo apagado.
  [ "$modo" = escudo-apagado ] || modo=escudo-tope
  # Los mismos argumentos, sin el complemento y con otro modo.
  n=$#
  while [ "$n" -gt 0 ]; do
    a="$1"
    shift
    n=$((n - 1))
    case "$a" in
      --experimental.localPlugins.*) ;;
      --entrypoints.websecure.http.middlewares=*) set -- "$@" "--entrypoints.websecure.http.middlewares=$modo@file" ;;
      *) set -- "$@" "$a" ;;
    esac
  done
fi

exec /entrypoint.sh "$@"
