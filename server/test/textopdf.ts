import { inflateSync } from 'node:zlib';

/** Texto de los flujos de contenido del PDF, descomprimidos. */
export function textoPdf(pdf: Buffer): string {
  const bruto = pdf.toString('latin1');
  const partes: string[] = [];
  // Sin «endstream»: si no, se saltaría un flujo de cada dos.
  const re = /(?<!end)stream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bruto))) {
    const inicio = m.index + m[0].length;
    const fin = bruto.indexOf('\nendstream', inicio);
    if (fin < 0) break;
    try {
      partes.push(inflateSync(pdf.subarray(inicio, fin)).toString('latin1'));
    } catch {
      /* un flujo que no es de contenido */
    }
    re.lastIndex = fin;
  }
  return partes.join('\n');
}
