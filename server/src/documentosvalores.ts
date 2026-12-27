/** Valores del contrato de documentos, sin dependencias de sus operaciones.
 * Las rutas inicializan sus esquemas también cuando el CLI importa documentos
 * antes que el servidor. No leer estas constantes a través de un ciclo de imports.
 */
export const ESTADOS_DOCUMENTO = ['borrador', 'pendiente', 'por_revisar', 'firmado', 'rechazado', 'anulado', 'archivado'] as const;
export type EstadoDocumento = (typeof ESTADOS_DOCUMENTO)[number];
export const CLASES_FICHERO = ['original', 'firmado', 'justificante'] as const;
export type ClaseFichero = (typeof CLASES_FICHERO)[number];

/** En qué calidad firma cada persona (Legal, 22-12-2026). */
export const CALIDADES = ['Representante legal', 'Titular, en su propio nombre', 'Apoderado'] as const;
export type Calidad = (typeof CALIDADES)[number];

/** Cabe entero el mensaje al cliente: es la prueba de lo que se le dijo. */
export const MAX_DETALLE = 2000;
export const MAX_MOTIVO = 500;

/** Las columnas por las que se ordena la lista. */
export const ORDENES_DOCUMENTOS = ['fecha', 'documento', 'cliente', 'proveedor', 'vence'] as const;
export type OrdenDocumentos = (typeof ORDENES_DOCUMENTOS)[number];
