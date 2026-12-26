# Revisión automática de seguridad

El flujo «Revisión de seguridad» complementa Dependabot y la CI habitual.
Revisa las dependencias diariamente, y el código y las imágenes semanalmente.
También se puede iniciar manualmente desde Actions en la rama principal.

En Actions se muestran cifras agregadas y si hay revisión prioritaria o un
análisis incompleto. El detalle se conserva en las alertas de Security;
revisarlo con acceso autorizado. No adjuntar informes completos a PRs públicos.
La ejecución no publica imágenes, no aplica parches ni toca el despliegue.

## Operación

- Comprobar que Security recibe los informes y que las ejecuciones programadas
  están activas. Validar también que no se ha configurado otro análisis
  equivalente que duplique resultados.
- Atender primero los avisos críticos y los altos de producción; comprobar
  aplicabilidad, versión y parche, y preparar una corrección revisada y probada.
- Los avisos que se repiten se identifican por componente y aviso; no crear un
  nuevo issue por cada pasada. Si se descarta un falso positivo, dejar motivo,
  responsable y fecha de revisión en el registro privado de seguridad. Una
  ejecución completada puede tener avisos; su estado se sigue en Security,
  no se convierte cada repetición de un aviso en un error de ejecución.
- Un escáner que falla no confirma ausencia de avisos; repetir su comprobación.
- Las versiones fijadas de herramientas se revisan de forma periódica. Renovar
  la herramienta y su huella juntas y verificar la CI antes de fusionar.

Prueba local sin red ni credenciales:
`node --test scripts/seguridad/informes.test.mjs`.
