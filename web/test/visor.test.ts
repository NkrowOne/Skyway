import { describe, expect, it } from 'vitest';
import { pareceImagen, tipoDeImagen } from '../src/visor';

const texto = (t: string) => new TextEncoder().encode(t);

describe('visor de imágenes', () => {
  it('solo el contenido decide qué se pinta: ni SVG, ni HTML, ni PDF', () => {
    expect(tipoDeImagen(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(tipoDeImagen(new Uint8Array([0xff, 0xd8, 0xff, 0xdb]))).toBe('image/jpeg');
    expect(tipoDeImagen(texto('GIF89a'))).toBe('image/gif');
    expect(tipoDeImagen(texto('RIFF0000WEBP'))).toBe('image/webp');
    for (const otro of ['<svg>', '<!DOCTYPE html>', '%PDF-1.7', 'RIFF0000WAVE']) expect(tipoDeImagen(texto(otro))).toBeNull();
    expect(pareceImagen('logo.PNG')).toBe(true);
    expect(pareceImagen('logo.svg')).toBe(false);
  });
});
