/**
 * Reconoce un audio por su contenido y dice con qué tipo servirlo. Nunca se usa el
 * tipo que declare quien lo envía: un fichero de otra clase acabaría abriéndose como
 * lo que no es. Solo los formatos que reproduce un navegador; AMR no es uno de ellos.
 */
export type TipoAudio = 'audio/ogg' | 'audio/mpeg' | 'audio/aac' | 'audio/mp4';
export const EXTENSION_AUDIO: Record<TipoAudio, string> = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/mp4': 'm4a' };

/** El tipo del audio, o null si no es OGG/Opus, MP3, AAC ni MP4 solo de audio. */
export function tipoAudio(b: Buffer): TipoAudio | null {
  if (b.length < 32) return null;
  // La primera página de un OGG lleva la cabecera de su códec: con otro códec podría ser un vídeo.
  if (b.toString('latin1', 0, 4) === 'OggS') return b.subarray(27, 512).includes('OpusHead') ? 'audio/ogg' : null;
  if (b.toString('latin1', 4, 8) === 'ftyp') return soloAudioMp4(b) ? 'audio/mp4' : null;
  if (b.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg';
  if (b[0] !== 0xff) return null;
  // ADTS: doce bits de sincronía y la capa a cero.
  if ((b[1] & 0xf6) === 0xf0) return 'audio/aac';
  // MPEG, capa III: once bits de sincronía, y una tasa y una frecuencia que existan.
  const capaTres = (b[1] & 0xe0) === 0xe0 && (b[1] & 0x18) !== 0x08 && (b[1] & 0x06) === 0x02;
  return capaTres && (b[2] & 0xf0) !== 0xf0 && (b[2] & 0x0c) !== 0x0c ? 'audio/mpeg' : null;
}

/** Cada pista dice lo que es en su caja `hdlr`: al menos una de sonido y ninguna de otra cosa que se vea. */
function soloAudioMp4(b: Buffer): boolean {
  let sonido = false;
  for (let i = b.indexOf('hdlr'); i !== -1; i = b.indexOf('hdlr', i + 4)) {
    const clase = b.toString('latin1', i + 12, i + 16);
    if (clase === 'soun') sonido = true;
    else if (['vide', 'auxv', 'pict', 'text', 'sbtl', 'subt'].includes(clase)) return false;
  }
  return sonido;
}
