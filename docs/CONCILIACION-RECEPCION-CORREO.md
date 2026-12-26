# Confirmación del cierre y reapertura de correo

Complementa el registro de corte de `corteimpago.ts` y la política de fin
del contrato de [FUNCIONALIDAD.md](FUNCIONALIDAD.md). El objetivo solicitado
y el resultado comprobado se mantienen separados; no se cambia cuándo
corresponde suspender, reabrir, transferir dominios o borrar datos.

- Al cerrar o abrir la recepción, el estado local de Mailway y su confirmación
  de aplicación en el servidor de correo deben coincidir. Mientras no se
  confirme, Skyway mantiene pendiente la operación y la repite en el ciclo.
  Mailway conserva además su propio vigilante. La fecha pública de cierre
  informa de una operación confirmada, no de una petición aún pendiente.
- Al reactivar, se confirma también la recepción abierta antes de retirar al
  cliente de la lista pendiente; la operación es repetible. En las versiones
  de Mailway que no admiten cerrar la recepción, la reactivación anterior sigue
  siendo compatible. No se toca un cliente que el corte no suspendió.
- Si se desconecta la integración, una cuenta con correo conocido por Skyway
  conserva su suspensión pendiente hasta poder verificarla. No se da por
  desaparecido el correo solo por una configuración ausente. Si no consta un
  servicio de correo, no se bloquea el corte. Un servicio configurado fuera
  de Skyway sin evidencia local no se puede descubrir mientras esté desconectado.
- Un error de comunicación no demuestra que un cliente ya no exista.

Pruebas con motor e integraciones simulados: petición almacenada pero no
aplicada, reintento, reapertura pendiente, conexión ausente y restablecida,
cliente sin correo y compatibilidad anterior. Sin migraciones ni servicios
reales.
