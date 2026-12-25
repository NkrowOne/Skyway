/**
 * Los ajustes del negocio que lee la clave de los agentes
 * (`GET /api/agentes/configuracion`, docs/AGENTES.md). Los usan las herramientas
 * que comprueban que la web, Skyway y Mailway dicen lo mismo y que no falta nada
 * por configurar.
 *
 * Como en `agentesvistas.ts`, se monta campo a campo. Del titular (nombre, NIF y
 * dirección) sale si está puesto y si coincide en los dos sitios donde Skyway lo
 * guarda, nunca el dato: comparar no exige leerlo. De una conexión sale si está
 * configurada, nunca su cuenta ni su clave.
 */
import { getBillingAutomation } from './billingsettings';
import { getPortalSettings } from './brandmail';
import { getBillingProfile, getStripePublishableKey, getStripeSecretKey, getStripeWebhookSecret } from './company';
import { getMailTransport, getMailwaySender, mailReady } from './correo';
import { plantillaAlDia } from './documentos';
import { getDocumentosLegales } from './legal';
import { listPlans, mailwayConfigured } from './mailway';
import { PLANTILLAS } from './plantillasdocumentos';
import { getQuoteSettings } from './quotes';
import { vistaAjustesRegistrador } from './registrador';
import { getRemitente } from './remitente';
import { vistaAjustesRespuestas } from './respuestascorreo';
import { leerAjustesWhatsapp } from './whatsappavisos';

/** Sin tildes, signos ni saltos de línea: «C/ Mayor, 1» en dos líneas es la misma dirección. Igual que la web (`titular.ts` de Nubimio). */
const llano = (t: string) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const mismo = (a: string, b: string) => llano(a) === llano(b);

export function ajustesParaAgentes() {
  const perfil = getBillingProfile();
  const q = getQuoteSettings();
  const portal = getPortalSettings();
  const remitente = getRemitente();
  const whatsapp = leerAjustesWhatsapp();
  const registrador = vistaAjustesRegistrador();
  const correo = getMailwaySender();
  const titular = (enPerfil: string, enRemitente: string) => ({ puesto: enPerfil.trim() !== '', igualEnElRemitente: mismo(enPerfil, enRemitente) });

  return {
    marca: { nombre: perfil.tradeName, correo: perfil.email, whatsapp: whatsapp.activo ? whatsapp.numeroPublico : '' },
    titular: {
      nombre: titular(perfil.companyName, remitente.titular),
      nif: titular(perfil.taxId, remitente.nif),
      direccion: titular(perfil.address, remitente.direccion),
    },
    remitente: { correo: remitente.correo, whatsapp: remitente.whatsapp },
    areaDeClientes: { nombre: portal.brandName, correo: portal.supportEmail, url: portal.publicUrl },
    facturacion: getBillingAutomation(),
    plazoDePagoDias: perfil.paymentTermsDays,
    topeDeDominioCents: registrador.topeCents,
    presupuestos: {
      diasDeValidez: q.validDays,
      alAceptar: q.onAccept,
      recordatorioDias: q.reminderDays,
      inicioDeCuotas: q.defaultStart,
      recordatorioDePagoDias: q.paymentReminderDays,
      cancelarSinPagoDias: q.cancelUnpaidDays,
      presupuestoDeAmpliacion: q.autoQuoteUpgrades,
      // El texto que recibe todo cliente con su presupuesto: lleva plazos y precios que comparar.
      condiciones: { web: q.defaultTerms, soloCorreo: q.mailOnlyTerms, soloCorreoConDominio: q.mailDomainTerms, soloCorreoConTraslado: q.mailTransferTerms, dominio: q.domainTerms, traslado: q.transferTerms },
    },
    textosLegales: getDocumentosLegales().map((d) => ({ id: d.id, version: d.version, url: d.url })),
    plantillas: PLANTILLAS.map((p) => ({ tipo: p.tipo, version: p.version, alDia: plantillaAlDia(p) })),
    conexiones: {
      correo: { lista: mailReady(), via: getMailTransport(), remitente: correo.connected ? correo.senderEmail : null },
      respuestas: vistaAjustesRespuestas().configurado,
      cloudflare: registrador.cloudflare.configurado,
      dondominio: registrador.dondominio.configurado,
      stripe: { claveSecreta: !!getStripeSecretKey(), webhook: !!getStripeWebhookSecret(), clavePublicable: !!getStripePublishableKey() },
    },
  };
}

/** Los planes de correo de Mailway, o null si no hay conexión: la herramienta sabe que falta el dato. */
export async function planesDeCorreo() {
  if (!mailwayConfigured()) return null;
  try {
    return (await listPlans()).map((p) => ({ id: p.id, nombre: p.name, dominios: p.maxDomains, buzones: p.maxMailboxes, mbPorBuzon: p.mailboxQuotaMb }));
  } catch {
    // El motivo puede llevar la dirección interna de Mailway.
    return null;
  }
}
