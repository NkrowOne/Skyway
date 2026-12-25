# Diagnóstico de Cloudflare sin navegador (solo lectura)

Ruta de administración `GET /api/cloudflare/diagnostic/summary`. Devuelve estado y cobertura de una única zona de la empresa; no modifica DNS, SSL, WAF, reglas ni el token.

## Habilitar y consultar

1. El operador declara fuera de la API `SKYWAY_CLOUDFLARE_DIAGNOSTIC_ZONE=example.test` con el nombre exacto de una zona propia expresamente autorizada. Por defecto está inhabilitado. No se infiere ninguna zona de los clientes ni se acepta una zona por URL, parámetro o cuerpo.
2. Reutiliza el token Cloudflare que ya guarda Skyway. Si no está configurado, responde con ese estado sin red. No muestra ni amplía la credencial.
3. Un administrador de Skyway, con sesión o token de API de administrador, consulta la ruta. No se permite la clave de gestión ni el perfil de operación. El perfil de consulta admite únicamente esta ruta GET exacta, clase `nadie`, y no recibe nombres de zona u host: apex/www son etiquetas. Nunca ampliar a las rutas de configuración, registros o borrado.

## Cobertura e interpretación

- Busca solo la zona exacta, sin fallback a la zona padre. Lee registros A, AAAA y CNAME de apex y www; muestra cantidad y si todos usan proxy, sin direcciones ni destinos. El modo SSL es el del ajuste de zona, no prueba TLS efectivo del origen.
- Revisa Security Events del proveedor con la consulta GraphQL fija (acción y user agent, 100 eventos recientes como máximo, una hora UTC). POST contiene una consulta de lectura, no una mutación. No pide IP, ruta, parámetros ni payload. UA y resultados brutos no salen del proceso; solo recuentos de muestra. Un Googlebot declarado por UA no es un bot verificado, y un desafío no demuestra acceso definitivamente denegado. No se usa este dato para modificar seguridad o permitir bots.
- El conjunto es una muestra reciente de eventos de seguridad de la **zona**, no todos los accesos ni solo los dos nombres DNS. Puede estar truncada o muestreada y no incluye tráfico que no pasa por Cloudflare. Cero en los campos de muestra jamás significa ausencia de bloqueo. `coberturaProxy` expresa configuración observada, no tráfico probado.
- La API puede exigir Zone Read, DNS Read, Zone Settings Read y Analytics Read para partes distintas. Si faltan permisos, no se solicitan ni amplían automáticamente. Un fallo de GraphQL con HTTP 200 también queda como no disponible, no cero. Contrastar cobertura con Search Console (prueba en vivo) y eventos de bot verificado cuando exista acceso autorizado. No desactivar WAF global ni autorizar UA de manera ciega.

Fuentes de API oficiales: [Security Events GraphQL](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-firewall-events/), [muestreo](https://developers.cloudflare.com/analytics/graphql-api/sampling/), [ajustes de zona](https://developers.cloudflare.com/api/zones/settings/methods/get/).

## Pruebas

`npm run test -w server -- test/cloudflarediagnostic.test.ts test/cloudflarediagnostic-routes.test.ts`
No necesitan Cloudflare real, no leen tokens de producción. Las respuestas HTTP tienen `Cache-Control: no-store`, y el límite de llamadas se comparte por zona entre usuarios y agentes. 
