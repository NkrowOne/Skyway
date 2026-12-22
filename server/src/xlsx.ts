/**
 * Escritor mínimo de Excel (.xlsx), sin dependencias: hojas de datos con su
 * cabecera, sobre `zip.ts`. Un texto se guarda siempre como texto, nunca como
 * fórmula: un nombre que empiece por «=» se ve tal cual.
 */
import { Writable } from 'stream';
import { ArchivoParaZip, escribirZip } from './zip';

/** Lo que cabe en una celda: texto, número, número con dos decimales, día AAAA-MM-DD o nada. */
export type Celda = string | null | { n: number } | { importe: number } | { dia: string };

export interface HojaXlsx {
  nombre: string;
  /** Cuántas de las primeras filas son cabecera: van en negrita y quedan fijas. */
  cabecera: number;
  /** Rangos combinados, como «A1:B1». */
  combinadas?: string[];
  filas: Celda[][];
}

const ESTILO = { texto: 0, cabecera: 1, importe: 2, dia: 3 } as const;

/** «A», «Z», «AA»… para la columna `i`, desde 0. */
export function columna(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const xml = (s: string): string =>
  s
    // XML 1.0 no admite caracteres de control: con uno, Excel no abre el fichero.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Número de serie de Excel: días desde el 30-12-1899. */
const serie = (dia: string): number => Math.round((Date.parse(`${dia}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);

const CABECERA_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PAQUETE = 'http://schemas.openxmlformats.org/package/2006';

const ESTILOS = `${CABECERA_XML}<styleSheet xmlns="${NS}"><fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;

function hojaXml(hoja: HojaXlsx, texto: (s: string) => number): string {
  const filas = hoja.filas.map((fila, f) => {
    const celdas = fila.map((c, i) => {
      if (c === null || c === '') return '';
      const r = `${columna(i)}${f + 1}`;
      if (typeof c === 'string') return `<c r="${r}" s="${f < hoja.cabecera ? ESTILO.cabecera : ESTILO.texto}" t="s"><v>${texto(c)}</v></c>`;
      if ('dia' in c) return `<c r="${r}" s="${ESTILO.dia}"><v>${serie(c.dia)}</v></c>`;
      return 'importe' in c ? `<c r="${r}" s="${ESTILO.importe}"><v>${c.importe}</v></c>` : `<c r="${r}"><v>${c.n}</v></c>`;
    });
    return `<row r="${f + 1}">${celdas.join('')}</row>`;
  });
  const ancho = Math.max(1, ...hoja.filas.map((f) => f.length));
  const combinadas = hoja.combinadas ?? [];
  return [
    CABECERA_XML,
    `<worksheet xmlns="${NS}">`,
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${hoja.cabecera}" topLeftCell="A${hoja.cabecera + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`,
    `<cols><col min="1" max="${ancho}" width="16" customWidth="1"/></cols>`,
    `<sheetData>${filas.join('')}</sheetData>`,
    combinadas.length ? `<mergeCells count="${combinadas.length}">${combinadas.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '',
    '</worksheet>',
  ].join('');
}

/** El fichero .xlsx entero. */
export async function escribirXlsx(hojas: HojaXlsx[]): Promise<Buffer> {
  const textos = new Map<string, number>();
  const texto = (s: string): number => {
    let i = textos.get(s);
    if (i === undefined) textos.set(s, (i = textos.size));
    return i;
  };
  const contenidos = hojas.map((h) => hojaXml(h, texto));
  const ficheros: [string, string][] = [
    [
      '[Content_Types].xml',
      `${CABECERA_XML}<Types xmlns="${NS_PAQUETE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${hojas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    ],
    ['_rels/.rels', `${CABECERA_XML}<Relationships xmlns="${NS_PAQUETE}/relationships"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      'xl/workbook.xml',
      `${CABECERA_XML}<workbook xmlns="${NS}" xmlns:r="${NS_REL}"><bookViews><workbookView/></bookViews><sheets>${hojas.map((h, i) => `<sheet name="${xml(h.nombre)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${CABECERA_XML}<Relationships xmlns="${NS_PAQUETE}/relationships">${hojas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${hojas.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/><Relationship Id="rId${hojas.length + 2}" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ],
    ['xl/styles.xml', ESTILOS],
    ['xl/sharedStrings.xml', `${CABECERA_XML}<sst xmlns="${NS}" uniqueCount="${textos.size}">${[...textos.keys()].map((s) => `<si><t xml:space="preserve">${xml(s)}</t></si>`).join('')}</sst>`],
    ...contenidos.map((c, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, c]),
  ];
  const trozos: Buffer[] = [];
  const salida = new Writable({
    write(trozo: Buffer, _codificacion, listo) {
      trozos.push(trozo);
      listo();
    },
  });
  await escribirZip(salida, async (): Promise<ArchivoParaZip | null> => {
    const f = ficheros.shift();
    return f ? { nombre: f[0], contenido: Buffer.from(f[1], 'utf8') } : null;
  });
  return Buffer.concat(trozos);
}
