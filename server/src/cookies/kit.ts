import { createHash } from "node:crypto";

/**
 * The cookie notice of the sites: the tools that a site can use, and every text that comes out of them (the notice, the
 * box in the place of a tool, the cookie policy and the paragraphs of the legal page). `aviso.js`, next to this file, is
 * what runs in the browser.
 *
 * A site only names its tools: `{ "herramientas": ["mapa"] }`. With none, it has no notice, no script and no policy.
 *
 * The rules and the texts belong to Legal (aviso-cookies.md, 23-12-2026): they are not changed without asking, and a tool
 * that is not here (chats, bookings of others, Google Analytics, advertising) is asked about before it is added.
 *
 * Only erasable types: Node reads this file as it is, and the generator of Nubimio keeps a copy.
 */

export type Trato = "usted" | "tu";
/** A text with links: `["política de privacidad", "https://…"]`. */
export type Trozo = string | [texto: string, direccion: string];

const CATEGORIAS = {
  analitica: { nombre: "Análisis", nota: "Cuentan visitantes únicos y las páginas que recorren, para mejorar la web." },
  externo: {
    nombre: "Contenido externo",
    nota: "Muestra mapas, vídeos o reseñas de otras empresas dentro de la web. Esas empresas reciben la dirección IP y los datos del navegador, y pueden utilizar cookies.",
  },
} as const;
export type Categoria = keyof typeof CATEGORIAS;

const HERRAMIENTAS = {
  medicion: { categoria: "analitica", nombre: "", origenes: [] },
  mapa: { categoria: "externo", nombre: "Google Maps", que: "el mapa", quien: "Google", boton: "Ver el mapa", enlace: "Abrir en Google Maps", origenes: ["https://www.google.com"] },
  resenas: { categoria: "externo", nombre: "Google Maps", que: "las reseñas", origenes: ["https://maps.googleapis.com", "https://places.googleapis.com", "https://fonts.googleapis.com", "https://fonts.gstatic.com", "https://lh3.googleusercontent.com", "https://maps.gstatic.com"] },
  youtube: { categoria: "externo", nombre: "YouTube", que: "los vídeos", quien: "YouTube, de Google", boton: "Ver el vídeo", enlace: "Ver en YouTube", origenes: ["https://www.youtube-nocookie.com"] },
} as const satisfies Record<string, { categoria: Categoria; nombre: string; origenes: readonly string[]; que?: string; quien?: string; boton?: string; enlace?: string }>;
export type Herramienta = keyof typeof HERRAMIENTAS;
/** The reviews have no box: until they are accepted, their section is not in the page (Eduardo, 23-12-2026). */
export type ConRecuadro = "mapa" | "youtube";

/** A row of the table of the policy. */
export type Cookie = { nombre: string; gestiona: string; finalidad: string; duracion: string };

export type AjustesCookies = {
  herramientas: Herramienta[];
  trato?: Trato;
  /**
   * The site reveals something of whoever visits it: health, legal problems, ideology, religion, sexual life. Nothing is
   * measured and there are no reviews; the map and the videos load only with their button, and there is no notice.
   */
  delicada?: boolean;
  /** The cookies seen in the real site once the tools are loaded, or an empty list if there were none. Never copied from another list. */
  detectadas?: Cookie[];
  /** Paths that the measurement never counts: secret links, the panel. */
  sinMedir?: string[];
  /** When the policy last changed: `2026-12-23`. */
  actualizada: string;
};

/** The same for who accepts and for who does not. */
export const MESES = 12;
/** Where the answer is kept in the browser. */
export const CLAVE = "web:cookies";
const PRIVACIDAD_GOOGLE = "https://policies.google.com/privacy";

const enumerar = (partes: readonly string[]) => (partes.length < 2 ? partes.join("") : `${partes.slice(0, -1).join(", ")} y ${partes.at(-1)}`);
const unicos = <T>(partes: readonly T[]) => [...new Set(partes)];
const punto = (frase: string) => (/[.!?…]$/.test(frase) ? frase : `${frase}.`);

const externasDe = ({ herramientas }: AjustesCookies) => (["mapa", "resenas", "youtube"] as const).filter((id) => herramientas.includes(id));
/** «el mapa y las reseñas de Google y vídeos de YouTube». */
function contenidos(ajustes: AjustesCookies): string {
  const externas = externasDe(ajustes);
  const google = externas.filter((id) => id !== "youtube").map((id) => HERRAMIENTAS[id].que);
  return [...(google.length ? [`${enumerar(google)} de Google`] : []), ...(externas.includes("youtube") ? ["vídeos de YouTube"] : [])].join(" y ");
}

/** What is wrong with the settings, for whoever fills them in. Empty when they are right. */
export function erroresDe(valor: unknown): string[] {
  const { herramientas, trato, delicada, detectadas, sinMedir, actualizada } = (valor ?? {}) as Partial<Record<keyof AjustesCookies, unknown>>;
  if (!Array.isArray(herramientas) || herramientas.length === 0) return ["falta «herramientas»: una web que no usa ninguna no lleva «cookies»"];
  const errores: string[] = [];
  const conocidas = Object.keys(HERRAMIENTAS);
  for (const id of herramientas) if (!conocidas.includes(id)) errores.push(`«${String(id)}» no está entre las herramientas aprobadas (${conocidas.join(", ")}): se consulta antes a Legal`);
  if (new Set(herramientas).size < herramientas.length) errores.push("hay una herramienta repetida");
  if (trato !== undefined && trato !== "tu" && trato !== "usted") errores.push("«trato» es «tu» o «usted»");
  if (delicada !== undefined && typeof delicada !== "boolean") errores.push("«delicada» es true o false");
  if (delicada) for (const id of ["medicion", "resenas"]) if (herramientas.includes(id)) errores.push(`una web «delicada» (salud, abogados…) no puede llevar «${id}»`);
  const escrito = (texto: unknown) => typeof texto === "string" && texto.trim() !== "" && texto.length <= 300;
  if (detectadas !== undefined && !(Array.isArray(detectadas) && detectadas.every((c) => ["nombre", "gestiona", "finalidad", "duracion"].every((campo) => escrito(c?.[campo]))))) errores.push("cada una de «detectadas» lleva «nombre», «gestiona», «finalidad» y «duracion»");
  if (detectadas === undefined && herramientas.some((id) => id !== "medicion")) errores.push("falta «detectadas», las cookies que aparecen en la web real al aceptar: con ninguna, una lista vacía");
  if (sinMedir !== undefined && !(Array.isArray(sinMedir) && sinMedir.every((ruta) => typeof ruta === "string" && /^\/[^\s,]*$/.test(ruta)))) errores.push("«sinMedir» es una lista de rutas como «/cita»");
  if (typeof actualizada !== "string" || !/^\d{4}-\d\d-\d\d$/.test(actualizada) || Number.isNaN(Date.parse(actualizada))) errores.push("falta «actualizada», la fecha de la política, como «2026-12-23»");
  return errores;
}

/** The addresses that the site's CSP has to let through. */
export const origenesDe = (ajustes: AjustesCookies | undefined): string[] => unicos((ajustes?.herramientas ?? []).flatMap((id) => [...HERRAMIENTAS[id].origenes]));

/** The box in the place of a tool, until it is accepted. Its link needs no permission. */
export function recuadroDe({ trato, herramientas }: AjustesCookies, id: ConRecuadro) {
  if (!herramientas.includes(id)) throw new Error(`«${id}» no está en las herramientas de «cookies».`);
  const { quien, boton, enlace } = HERRAMIENTAS[id];
  const su = trato === "tu" ? "tu" : "su";
  return {
    texto: `Al pulsar el botón, ${su} navegador se conecta con ${quien}, que recibe ${su} dirección IP y puede utilizar cookies. El permiso vale solo para esta visita a la página.`,
    privacidad: ["Privacidad de Google", PRIVACIDAD_GOOGLE] as [string, string],
    boton: boton as string,
    enlace: enlace as string,
  };
}

/** What `aviso.js` reads from the page: `<script type="application/json" data-cookies-ajustes>`. */
export function configAviso(negocio: string, ajustes: AjustesCookies, politica: string) {
  const { herramientas, trato, delicada = false, sinMedir = [] } = ajustes;
  const deTu = trato === "tu";
  const externas = externasDe(ajustes);
  const mide = herramientas.includes("medicion");
  const categorias = (["analitica", "externo"] as const).filter((id) => (id === "analitica" ? mide : externas.length > 0));
  const su = deTu ? "tu" : "su";
  const contenido = externas.length === 1 && externas[0] === "youtube" ? "vídeos de YouTube, de Google" : contenidos(ajustes);
  const recibe = `recibe ${su} dirección IP y puede utilizar cookies.`;
  const propias = `${negocio} utiliza cookies propias para contar visitantes únicos y conocer las páginas que recorren`;
  const frase = !mide ? `esta web muestra ${contenido}. Para ello, ${su} navegador se conecta con Google, que ${recibe}` : externas.length ? `${propias} y muestra ${contenido}. Google ${recibe}` : `${propias}.`;
  /** What the visitor reads before deciding. The server keeps each version of it, next to the permissions. */
  const mostrado = {
    titulo: "Cookies",
    texto: `Con ${su} permiso, ${frase} Si ${mide ? "las" : "lo"} ${deTu ? "rechazas, puedes" : "rechaza, puede"} seguir utilizando la web.`,
    botones: { rechazar: "Rechazar", aceptar: "Aceptar", configurar: "Configurar", guardar: "Guardar selección" },
    categorias: categorias.map((id) => ({
      id,
      ...CATEGORIAS[id],
      ...(id === "externo" ? { empresas: punto(unicos(externas.map((e) => HERRAMIENTAS[e].nombre)).join(", ")) } : {}),
    })),
    recuadros: Object.fromEntries(externas.flatMap((id) => (id === "resenas" ? [] : [[id, recuadroDe(ajustes, id).texto]]))),
  };
  return {
    /** Changes with the tools, not with the wording: then the visitor is asked again. */
    version: [...herramientas].sort().join("+"),
    /** Of the texts, for the proof. */
    huella: createHash("sha256").update(JSON.stringify(mostrado)).digest("hex").slice(0, 16),
    mostrado,
    clave: CLAVE,
    meses: MESES,
    politica: ["Política de cookies", politica],
    numero: `${deTu ? "Tu" : "Su"} número de visitante:`,
    soloBoton: delicada,
    herramientas: herramientas.map((id) => ({ id, categoria: HERRAMIENTAS[id].categoria })),
    sinMedir: sinMedir.join(","),
  };
}

/** For a `<script type="application/json">`: nothing in it can close the element. */
export const comoJson = (config: ReturnType<typeof configAviso>): string => JSON.stringify(config).replace(/</g, "\\u003c");

/** The table goes before the paragraphs. `id`: where a link of the site leads. */
export type Apartado = { titulo: string; id?: string; parrafos: Trozo[][]; tabla?: Cookie[] };

/** The cookie policy. The same for tú and usted. `tecnicas`: the ones of the site itself, such as the session of its panel. */
export function politicaDe(negocio: string, ajustes: AjustesCookies, tecnicas: Cookie[] = []): Apartado[] {
  const { herramientas, delicada, detectadas = [], actualizada } = ajustes;
  const externas = externasDe(ajustes);
  const conRecuadro = externas.some((id) => id !== "resenas");
  const fecha = new Intl.DateTimeFormat("es-ES", { dateStyle: "long", timeZone: "UTC" }).format(new Date(actualizada));
  const sinDetectar = externas.length && !detectadas.length ? [[`En la última comprobación de este contenido, el ${fecha}, Google no guardó ninguna cookie. Puede leer las que ya haya en el navegador y añadir otras.`]] : [];
  const tabla: Cookie[] = [
    ...(delicada ? [] : [{ nombre: CLAVE, gestiona: negocio, finalidad: "Guarda la elección hecha en el aviso de cookies", duracion: `${MESES} meses` }]),
    ...(herramientas.includes("medicion")
      ? [{ nombre: "nubimio_visitante", gestiona: negocio, finalidad: "Contiene un número aleatorio que permite contar visitantes únicos y conocer las páginas que recorren, su orden y el tiempo en cada una", duracion: `${MESES} meses desde que se acepta` }]
      : []),
    ...tecnicas,
    ...detectadas,
  ];
  return [
    {
      titulo: "Qué son",
      parrafos: [["Las cookies son pequeños archivos que una web guarda en el navegador. Esta política se aplica también a sistemas parecidos, como el almacenamiento del navegador."]],
    },
    ...(tabla.length || sinDetectar.length ? [{ titulo: "Cuáles utiliza esta web", parrafos: sinDetectar, tabla }] : []),
    ...(externas.length
      ? [
          {
            titulo: "Contenido de otras empresas",
            parrafos: [
              [
                `Esta web puede mostrar ${contenidos(ajustes)}. Solo ${externas.length === 1 && externas[0] === "mapa" ? "se carga" : "se cargan"} si ${delicada ? "" : "se acepta «Contenido externo»"}${delicada ? "se pulsa el botón de ese contenido" : conRecuadro ? " o se pulsa el botón de ese contenido" : ""}. Google explica `,
                ["qué cookies utiliza y cuánto duran", "https://policies.google.com/technologies/cookies"],
                " y puede tratar los datos fuera de la Unión Europea, también en Estados Unidos, con las garantías que indica en su ",
                ["política de privacidad", PRIVACIDAD_GOOGLE],
                ".",
              ] as Trozo[],
            ],
          },
        ]
      : []),
    {
      titulo: delicada ? "Cómo elegir" : "Cómo aceptar, rechazar o cambiar la elección",
      parrafos: [
        [
          delicada
            ? "El contenido de otras empresas no se carga hasta que se pulsa su botón. El permiso vale solo para esa visita a la página: para retirarlo, basta con salir de ella o volver a cargarla. Las cookies que esas empresas ya hayan guardado se eliminan en los ajustes del navegador."
            : `Las cookies que necesitan permiso no se utilizan hasta que se aceptan en el aviso. La elección se conserva ${MESES} meses y puede cambiarse en cualquier momento en «Preferencias de cookies», al pie de la página. Al retirar el permiso, esta web elimina sus propias cookies${externas.length ? " y deja de cargar el contenido de otras empresas. Las cookies que esas empresas ya hayan guardado se eliminan en los ajustes del navegador." : ". Los recorridos guardados se eliminan en un máximo de 24 horas."}`,
        ],
      ],
    },
    {
      titulo: "Prueba de la elección",
      parrafos: [
        [
          delicada
            ? "Cuando se pulsa el botón de un contenido, se guardan un número aleatorio, la fecha, la versión del texto y el contenido elegido, sin la dirección IP. Se conservan durante 3 años, para poder demostrarlo."
            : `Cuando se acepta el aviso${conRecuadro ? " o se pulsa el botón de un contenido" : ""}, se guardan un número aleatorio, la fecha, la versión del texto y las opciones elegidas, sin la dirección IP. Se conservan mientras el permiso sea válido y durante 3 años más, para poder demostrarlo.`,
        ],
        [`Última actualización: ${fecha}.`],
      ],
    },
  ];
}

/** The last sentence about who receives the data, with Google in the site. */
const CESION = "Salvo lo indicado en «Contenido de Google», no se ceden datos a terceros, excepto por obligación legal.";

/** What the legal page says about these tools: first about privacy, then as terms of use. */
export function parrafosLegales(ajustes: AjustesCookies): { privacidad: Apartado[]; condiciones: Apartado[]; cesion?: string } {
  const { herramientas, trato, delicada } = ajustes;
  const deTu = trato === "tu";
  const su = deTu ? "tu" : "su";
  const externas = externasDe(ajustes);
  const que = enumerar(externas.map((id) => (id === "resenas" ? "las reseñas de nuestra ficha" : HERRAMIENTAS[id].que)));
  const consentimiento = (retirada: string) => `La base jurídica es ${su} consentimiento (artículo 6.1.a del RGPD). ${retirada}`;
  const conRecuadro = externas.some((id) => id !== "resenas");
  const retirar = `${deTu ? "Puedes" : "Puede"} retirarlo ${delicada ? "al salir de la página o volver a cargarla" : "en «Preferencias de cookies»"}.`;
  return {
    ...(externas.length ? { cesion: CESION } : {}),
    privacidad: [
      ...(herramientas.includes("medicion")
        ? [
            {
              titulo: "Estadísticas detalladas",
              parrafos: [
                [
                  `Solo si lo ${deTu ? "aceptas" : "acepta"} en el aviso de cookies, esta web utiliza un número aleatorio, guardado en una cookie propia, para contar visitantes únicos y conocer las páginas que recorren, su orden y el tiempo en cada una, la procedencia, el tipo de dispositivo, el navegador, el idioma, el país y la provincia aproximados y el uso de los botones de contacto. No se guarda la dirección IP con ese fin, no se registra lo que ${deTu ? "escribes" : "escribe"} y no se une a ${su} nombre. ${consentimiento(retirar)} Los recorridos se conservan 13 meses y la prueba de ${su} consentimiento, hasta 3 años después de que termine.`,
                ],
              ],
            },
          ]
        : []),
      ...(externas.length
        ? [
            {
              titulo: "Contenido de Google",
              parrafos: [
                [
                  `Si ${delicada ? "" : `lo ${deTu ? "aceptas" : "acepta"} en el aviso de cookies${conRecuadro ? " o " : ""}`}${conRecuadro ? `${deTu ? "pulsas" : "pulsa"} el botón de ese contenido` : ""}, ${su} navegador se conecta con Google para mostrar ${que}. Google Ireland Limited recibe ${su} dirección IP, los datos de ${su} navegador y la página que ${deTu ? "visitas" : "visita"}, y los trata como responsable según su `,
                  ["política de privacidad", PRIVACIDAD_GOOGLE],
                  `. Nosotros respondemos de que ese contenido no se cargue sin ${su} permiso y no recibimos esos datos. ${consentimiento(retirar)}`,
                ] as Trozo[],
              ],
            },
          ]
        : []),
    ],
    condiciones: externas.some((id) => id !== "youtube")
      ? [
          {
            titulo: "Contenido de Google Maps",
            parrafos: [
              [
                "Esta web incluye funciones y contenido de Google Maps. Su uso está sujeto a los ",
                ["términos adicionales de Google Maps", "https://maps.google.com/help/terms_maps/"],
                " y a la ",
                ["política de privacidad de Google", PRIVACIDAD_GOOGLE],
                ".",
              ],
            ],
          },
          ...(externas.includes("resenas")
            ? [
                {
                  titulo: "Reseñas",
                  id: "resenas",
                  parrafos: [
                    [
                      "Las reseñas se publican en Google, que decide cuáles se muestran y calcula la nota media. No las seleccionamos ni comprobamos que quien las escribe haya sido cliente ni en qué fecha. ",
                      ["Cómo trata Google las reseñas", "https://support.google.com/contributionpolicy/answer/7400114"],
                      ".",
                    ] as Trozo[],
                  ],
                },
              ]
            : []),
        ]
      : [],
  };
}
