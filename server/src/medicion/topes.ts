/**
 * Topes y plazos de la analítica completa (docs/ANALITICA.md). Cualquiera puede
 * inventar envíos: los topes limitan el daño, no lo evitan. Los fija
 * Ciberseguridad; los plazos, Legal.
 */
const DIA_MS = 86_400_000;

export const TOPES = {
  /** Cuerpo del envío. También en Traefik (`webs.ts`). */
  bytesEnvio: 4096,
  /** Por IP (IPv6: por /64). */
  enviosMinuto: 60,
  permisosHora: 20,
  /** Por web y día. */
  permisosDia: 2000,
  visitasDia: 5000,
  /** La prueba del permiso de cookies (`prueba.ts`): por IP, y por web. */
  pruebasHora: 60,
  pruebasWebMinuto: 60,
  pruebasWebDia: 2000,
  /** El texto de cada versión del aviso, y el envío que lo lleva. */
  bytesTexto: 6 * 1024,
  bytesPrueba: 8 * 1024,
  textosWeb: 50,
  textosWebDia: 5,
  rutasDia: 200,
  origenesDia: 60,
  campanasDia: 60,
  nombresDia: 60,
  /** Páginas y acciones de una visita. */
  pasosVisita: 200,
  segundosPagina: 1800,
  texto: 60,
  /** Envíos en memoria a la espera de guardarse. Lleno, se descartan. */
  cola: 5000,
  /** Direcciones que se recuerdan para los topes por IP. */
  ips: 50_000,
  /** Consultas del panel: van de una en una, en otro hilo (`consultor.ts`). */
  consultaMs: 20_000,
  consultasEnEspera: 10,
  /** Tamaño de cada fichero. Al alcanzarlo se deja de guardar y se avisa. */
  bytesRecorridos: 2 * 1024 ** 3,
  bytesMedicion: 512 * 1024 ** 2,
  /** Lo que se dejan el medidor y Skyway en la carpeta común (`fichero.ts`). */
  bytesWebs: 4 * 1024 ** 2,
  bytesEstado: 4096,
};

/**
 * El reparto por día de la semana y hora, solo cuando no señala la hora de una
 * visita. Periodos fijos: restar el de 29 días del de 30 daría las horas de un día.
 */
export const HORAS = { periodos: [30, 90, 365], visitasMinimas: 50 };

/** Media hora sin actividad cierra la visita: lo siguiente es otra. */
export const FIN_DE_VISITA_MS = 30 * 60_000;

export const PLAZOS_MEDICION = {
  /** Cookie y permiso: 12 meses desde que se acepta, sin alargarse. */
  permisoMs: 365 * DIA_MS,
  /** Recorridos, desde cada visita. */
  mesesRecorridos: 13,
  /** Totales por día, sin número. */
  mesesTotales: 25,
  /** La prueba del permiso, desde que deja de valer. */
  mesesPrueba: 36,
};
