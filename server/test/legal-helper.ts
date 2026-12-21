/**
 * Contrato de encargo y condiciones de dominios configurados (`legal.ts`):
 * sin ellos no se acepta ningún presupuesto. Llamar después de `initDb()`.
 */
import { guardarDocumentoLegal, registrarAceptacionesLegales, getDocumentosLegales, DocumentoLegal, DocumentoLegalId } from '../src/legal';

export function configurarLegal(): void {
  guardarDocumentoLegal('encargo', { version: '1', url: 'https://nubimio.test/legal/contrato-encargo' });
  guardarDocumentoLegal('dominios', { version: '1', url: 'https://nubimio.test/legal/condiciones-dominios' });
}

/** Lo que añade el cliente al aceptar un presupuesto. */
export const ACEPTA_LEGAL = { acceptLegal: true, legalVersions: { encargo: '1', dominios: '1' } } as const;

/** La cuenta ya aceptó los documentos (para las que da de alta el administrador). */
export function cuentaAceptaLegal(workspaceId: string): void {
  const docs = Object.fromEntries(getDocumentosLegales().map((d) => [d.id, d])) as Record<DocumentoLegalId, DocumentoLegal>;
  registrarAceptacionesLegales(workspaceId, docs, { via: 'client_portal', ip: '203.0.113.9', ua: 'pruebas', nombre: 'Ana García', userId: null, quoteId: null });
}
