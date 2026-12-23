#!/usr/bin/env bash
# Solo para las pruebas de GitHub. Algunas de sus máquinas llevan un programa
# propio en 127.0.0.2:443 (https://github.com/actions/runner-images/issues/15496)
# y Docker no puede publicar el 443 en todas las direcciones. En esas máquinas, y
# solo en esas, Docker publica en 127.0.0.1, que es por donde entran las pruebas,
# y `ss` no enseña ese programa: una restauración no empieza con el 443 ocupado.
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true ]] || { echo "Este ajuste es solo para GitHub Actions." >&2; exit 1; }
if [[ -z "$(ss -Hltn 'src 127.0.0.2:443')" ]]; then echo "El 443 está libre."; exit 0; fi

echo "El 443 lo ocupa un programa de GitHub en 127.0.0.2: Docker publicará en 127.0.0.1."
ajustes="$(sudo cat /etc/docker/daemon.json 2>/dev/null || echo '{}')"
jq '."default-network-opts".bridge."com.docker.network.bridge.host_binding_ipv4" = "127.0.0.1"' <<< "$ajustes" | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
# Lo que ya dice su dirección en el docker-compose.yml no sigue ese ajuste: se cambia
# en esta copia del código, que es la que instalan las pruebas.
sed -i -E 's/^( *- ")0\.0\.0\.0:/\1127.0.0.1:/' docker-compose.yml
ss_real="$(command -v ss)"
printf '#!/bin/sh\n%s "$@" | grep -v "127[.]0[.]0[.]2:443 "\n' "$ss_real" | sudo tee /usr/local/bin/ss
sudo chmod 755 /usr/local/bin/ss
# La entrada de las webs dice su dirección en el docker-compose.yml y ese ajuste
# de Docker no la cambia: la prueba la escribe en los ajustes locales de Compose.
echo 'PRUEBA_ENTRADA=127.0.0.1' >> "$GITHUB_ENV"
