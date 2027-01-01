# Cobertura de copia y recuperación

La copia diaria correcta, la de Skyway por hora, la de correo por hora y una prueba de restauración no son intercambiables. El estado que escribe el host mantiene sus campos separados. El planificador lee esos campos sin acceder a almacenamiento remoto ni ejecutar copias o restauraciones.

## Avisos de cobertura

- **Correo horario**: solo si está activado el horario y hay evidencia de que se observó antes la copia del correo. Si la marca deja de avanzar (más de tres horas) o desaparece, el último momento observado se conserva y se distingue la incertidumbre de la pérdida de datos. Una instalación sin historia de correo no se considera caída; no se presume que todos los servidores tengan Mailway local. Una retirada o traslado deliberado debe revisarse en la configuración; si se resuelve manualmente el mismo episodio no se reenvía indefinidamente.
- **Restauración de prueba**: la diaria programada del host intenta la prueba después de 27 días. Si no consta una prueba en 35 días (margen ante retrasos y primera instalación), se avisa de cobertura incompleta. Si una prueba registrada ha fallado, se deja además un aviso en el panel sin duplicar la notificación externa que ya realiza el host. El host solo registra una prueba como correcta si ha podido comprobar positivamente la integridad SQLite del panel y superar el resto de comprobaciones. Si no está disponible la imagen del panel o no se puede ejecutar su comprobación, registra la prueba como fallida (recuperación no verificada), no presume daño de los datos. La fecha es de la última **prueba registrada**, no de una recuperación garantizada.
- **Reloj**: las fechas por delante más de cinco minutos no renuevan evidencias. Se avisa por cobertura no verificable; una marca válida posterior permite cerrar el aviso. Una pausa declarada con fecha incoherente no se toma por pausa confirmada.
- **Pausas y ausencias**: una pausa deliberada con fecha válida o la desactivación de la programación detienen los avisos correspondientes. Un estado ausente o ilegible no borra evidencia histórica ni demuestra disponibilidad. Los avisos de cobertura se agrupan por episodio, no por ejecución diaria.

No se envían mensajes a clientes, no aparecen nombres de buzones, destinos ni rutas del almacenamiento en estos avisos, y no se cambia el comportamiento de las copias existentes. Ver una copia diaria al día solo significa que se registró una copia diaria reciente.

## Regresiones

`npm run test -w server -- test/copiascobertura.test.ts test/copias-externas.test.ts`
Los fixtures simulan ausencia y recuperación de marcas, pausa, fecha futura, atraso y prueba fallida. No se conectan a Mailway o almacenamiento de producción.
