#!/bin/bash
# Arranque de CrowdSec en el escudo: el de la imagen, más la actualización
# diaria de las reglas. La imagen solo las actualiza al arrancar, y los parches
# virtuales de fallos nuevos sirven si llegan en horas, no en el siguiente
# reinicio. Si la descarga falla, se queda con las que tiene.
set -u

# La clave la genera Traefik en su primer arranque (escudo/arranque-traefik.sh).
until [ -s /escudo/clave/clave ]; do sleep 1; done
BOUNCER_KEY_traefik="$(cat /escudo/clave/clave)"
export BOUNCER_KEY_traefik

(
  # La primera, al minuto de arrancar: las reglas que trae la imagen son las del
  # día en que se instaló.
  espera=60
  while sleep "$espera"; do
    espera=86400
    if cscli hub update --with-content && cscli hub upgrade; then
      kill -HUP 1
    else
      echo 'escudo: no se han podido actualizar las reglas; se reintenta mañana.' >&2
    fi
  done
) &
exec /bin/bash /docker_start.sh
