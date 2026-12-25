/** Fuentes públicas de ciclo de vida; no se envían modelos, claves ni datos de clientes. */
import type { AiProvider } from './aiproviders';

export const FUENTES_CICLO: Record<AiProvider, string> = {
  gemini: 'https://aistudio.google.com/docs/deprecations.md',
  anthropic: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md',
  openai: 'https://developers.openai.com/api/docs/deprecations.md',
};
export type EstadoCiclo = 'retirado' | 'redirigido' | 'anunciado' | 'fecha_minima' | 'heredado' | 'vigente';
export interface AvisoCiclo { model: string; estado: EstadoCiclo; fecha: string | null; reemplazos: string[] }
const ID = /^[a-z][a-z0-9._-]{1,149}$/;
const idValido = (s: string) => ID.test(s) && /^(?:gemini-|claude-|gpt-|o\d|chatgpt-|codex-|tts-|whisper-|text-|dall-e-|sora-|computer-use-|babbage-|davinci-|veo-|imagen-)/.test(s);
function ids(text: string): string[] {
  return [...new Set([...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(idValido))];
}
const limpiar = (s: string) => s.replace(/<[^>]*>/g, '').replace(/\*/g, '').trim();
const MESES = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
function fecha(text: string): string | null {
  const m = limpiar(text).match(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/);
  if (!m) return null;
  const mes = MESES.indexOf(m[1].slice(0,3).toLowerCase());
  if (mes < 0 || !/^(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/.test(m[1])) return null;
  const iso = `${m[3]}-${String(mes+1).padStart(2,'0')}-${m[2].padStart(2,'0')}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === iso ? iso : null;
}
function filas(md: string): string[][] {
  return md.split('\n').filter((s) => /^\s*\|.*\|\s*$/.test(s)).map((s) => s.trim().slice(1,-1).split('|').map((x) => x.trim()));
}
function seccion(md: string, title: string): string | null {
  const start = md.indexOf(`\n## ${title}\n`);
  if (start < 0) return null;
  const end = md.indexOf('\n## ',start+1);
  return md.slice(start, end < 0 ? undefined : end);
}
/** Devuelve null si cambió el formato, no una lista vacía interpretada como salud. */
export function interpretarCiclo(provider: AiProvider, md: string): AvisoCiclo[] | null {
  const out = new Map<string,AvisoCiclo>();
  const agregar = (model: string, estado: EstadoCiclo, dia: string | null, reemplazos: string[]) => {
    if (!idValido(model)) return;
    const previo=out.get(model);
    // OpenAI puede publicar el mismo ID para distintas superficies/API. Sin
    // evidencia de qué superficie usa cada servicio, conservamos el primer
    // plazo publicado (no retrasamos el aviso al leer una segunda fila).
    if (provider==='openai' && previo?.fecha && dia) {
      if (previo.fecha<dia || (previo.fecha===dia && previo.estado==='retirado' && estado!=='retirado')) return;
      if (previo.fecha===dia) reemplazos=[...new Set([...previo.reemplazos,...reemplazos])];
    }
    out.set(model,{model, estado, fecha:dia,reemplazos:reemplazos.filter((s)=>s!==model).slice(0,5)});
  };
  if (provider === 'openai') {
    for (const [titulo, estado] of [['Past deprecations','retirado'],['Upcoming deprecations','anunciado']] as const) {
      const sec = seccion(md,titulo);
      if (!sec || !/\|\s*Shutdown date\s*\|\s*Affected model/i.test(sec)) return null;
      for (const f of filas(sec)) {
        const dia = fecha(f[0]);
        if (!dia || (estado === 'anunciado' && limpiar(f[2] ?? '') !== 'Deprecated')) continue;
        for (const model of ids(f[1] ?? '')) agregar(model,estado,dia,ids(f[estado==='retirado'?2:3] ?? ''));
      }
    }
  } else if (provider === 'anthropic') {
    const sec = seccion(md,'Model status');
    const hist = seccion(md,'Deprecation history');
    if (!sec || !hist || !/\|\s*API model name\s*\|\s*Current state/i.test(sec)) return null;
    const reemplazos = new Map<string,string[]>();
    for (const f of filas(hist)) {
      if (!fecha(f[0])) continue;
      for (const model of ids(f[1] ?? '')) {
        reemplazos.set(model,ids(f[2] ?? ''));
        // Tablas de anuncios antiguos: conservan la fecha, sin declarar retirada
        // si la tabla de estado actual no lo confirma.
        agregar(model,'anunciado',fecha(f[0]),ids(f[2] ?? ''));
      }
    }
    for (const f of filas(sec)) {
      const model = limpiar(f[0]).replace(/`/g,'');
      const estado = ({Retired:'retirado',Deprecated:'anunciado',Legacy:'heredado'} as const)[limpiar(f[1] ?? '') as 'Retired'|'Deprecated'|'Legacy'];
      if (estado) agregar(model,estado,fecha(f[3] ?? ''),reemplazos.get(model) ?? []);
      else if (limpiar(f[1] ?? '')==='Active') agregar(model,'vigente',null,[]);
    }
    // La tabla nombra la versión con fecha; el alias sin ella («claude-opus-4-5») apunta a esa versión y se retira el mismo día.
    for (const a of [...out.values()]) {
      const alias=a.model.replace(/-\d{8}$/,'');
      if (!out.has(alias)) out.set(alias,{...a,model:alias,reemplazos:a.reemplazos.filter((s)=>s!==alias)});
    }
  } else {
    // La edición Markdown contiene tablas HTML; solo el primer id de la celda es el modelo.
    let tablas = 0;
    for (const t of md.matchAll(/<table>[\s\S]*?<\/table>/gi)) {
      const table = t[0];
      if (!/Shutdown date/i.test(table) || !/Recommended replacement/i.test(table)) continue;
      tablas++;
      const heading = [...md.slice(0,t.index).matchAll(/^#{2,3}\s+(.+)$/gm)].at(-1)?.[1] ?? '';
      const deprecated = /^Deprecated models\b/i.test(heading);
      for (const r of table.matchAll(/<tr>[\s\S]*?<\/tr>/gi)) {
        const f = [...r[0].matchAll(/<t[dh]>([\s\S]*?)<\/t[dh]>/gi)].map((m)=>m[1].trim());
        if (f.length !== 4) continue;
        const model = ids(f[0])[0];
        if (!model) continue;
        const dia=fecha(f[2]);
        const redirige = /automatically rout(?:es?|ed)|automatically redirect/i.test(f[3]);
        if (redirige) agregar(model,'redirigido',dia,ids(f[3]));
        else if (deprecated && dia) agregar(model,'retirado',dia,ids(f[3]));
        else if (dia) agregar(model,'fecha_minima',dia,ids(f[3]));
        else if (!deprecated && /No shutdown date announced/i.test(f[2])) agregar(model,'vigente',null,[]);
      }
    }
    if (!tablas) return null;
  }
  return out.size ? [...out.values()] : null;
}

/** Tres GET fijos, sin redirecciones ni credenciales; respuesta acotada y no persistimos el texto. */
export async function leerFuenteCiclo(provider: AiProvider): Promise<AvisoCiclo[] | null> {
  try {
    const res = await fetch(FUENTES_CICLO[provider], {redirect:'error', signal:AbortSignal.timeout(12_000),headers:{Accept:'text/markdown'}});
    if (!res.ok || !res.body) return null;
    const reader=res.body.getReader();
    const decoder=new TextDecoder();
    let size=0, md='';
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        size+=value.byteLength;
        if (size>1_000_000) { await reader.cancel(); return null; }
        md+=decoder.decode(value,{stream:true});
      }
      md+=decoder.decode();
    } finally { reader.releaseLock(); }
    return interpretarCiclo(provider,md);
  } catch { return null; }
}
