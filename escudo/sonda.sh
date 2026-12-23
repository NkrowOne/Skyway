#!/bin/sh
# ¿Protege el escudo ahora mismo? La ejecuta el panel dentro del contenedor de
# Traefik (server/src/vigiaescudo.ts), con su misma red y su misma clave: hace la
# consulta que hace Traefik por cada visita, con un ataque conocido que CrowdSec
# tiene que cortar. Sale con:
#   0 protege   3 apagado o reducido en .env   4 CrowdSec no responde
#   5 CrowdSec responde, pero no corta el ataque
if ! tr '\0' '\n' < /proc/1/cmdline | grep -qx -- '--entrypoints.websecure.http.middlewares=escudo@file'; then exit 3; fi
# 192.0.2.1 es una dirección de documentación: no es de ningún visitante.
respuesta="$(wget -S -T 3 -O /dev/null \
  --header "X-Crowdsec-Appsec-Api-Key: $(cat /escudo/clave/clave)" \
  --header 'X-Crowdsec-Appsec-Ip: 192.0.2.1' \
  --header 'X-Crowdsec-Appsec-Host: sonda.invalid' \
  --header 'X-Crowdsec-Appsec-Verb: GET' \
  --header 'X-Crowdsec-Appsec-Uri: /.env' \
  http://skyway-crowdsec:7422/ 2>&1)"
case "$respuesta" in
  *' 403 '*) exit 0 ;;
  *HTTP/1.*) exit 5 ;;
  *) exit 4 ;;
esac
