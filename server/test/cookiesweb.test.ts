import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { conEnlaceAlAviso, fueraDelModelo } from '../src/avisoweb';
import { ajustesDeCookies, conAvisoDeCookies, paginaCookies, programaCookies, sinAvisoDeCookies, sinMarcosPermitidos } from '../src/cookiesweb';

const MAPA = '<iframe src="https://www.google.com/maps?q=Calle%20Mayor%201&hl=es&output=embed" title="Mapa" loading="lazy"></iframe>';
const pagina = (dentro: string) => `<!doctype html><html lang="es"><head><link rel="stylesheet" href="/css/estilo.css"></head><body class="casa"><main>${dentro}</main><footer><div><p>Pie</p></div></footer></body></html>`;
const CON_MAPA = pagina(`<div data-cookies-bloque="mapa"><button type="button" data-cookies-cargar hidden>Ver el mapa</button><template>${MAPA}</template></div>`);
const CON_RESENAS = pagina('<section data-cookies-bloque="resenas" hidden><template><h2>Reseñas</h2></template></section>');
const normal = { delicada: false, resenas: false };
const configDe = (html: string) => JSON.parse(/data-cookies-ajustes>(.*?)<\/script>/s.exec(html)![1]);

describe('aviso de cookies de las webs estáticas', () => {
  it('las copias del kit son las que dice su origen', () => {
    const carpeta = path.resolve(__dirname, '../cookies');
    const origen = JSON.parse(fs.readFileSync(path.join(carpeta, 'ORIGEN.json'), 'utf8')) as Record<string, { sha256: string }>;
    expect(Object.keys(origen)).toHaveLength(2);
    for (const [copia, { sha256 }] of Object.entries(origen)) {
      expect(createHash('sha256').update(fs.readFileSync(path.join(carpeta, copia))).digest('hex'), copia).toBe(sha256);
    }
  });

  it('una web sin nada que lo necesite no lleva aviso', () => {
    expect(ajustesDeCookies([pagina('<h1>Hola</h1>')], normal)).toBeNull();
    expect(conAvisoDeCookies(pagina(''), 'Horno', null)).toBe(pagina(''));
  });

  it('las reseñas solo cuentan con una ficha elegida', () => {
    expect(ajustesDeCookies([CON_RESENAS], normal)).toBeNull();
    expect(ajustesDeCookies([CON_RESENAS, CON_MAPA], { ...normal, resenas: true })?.herramientas).toEqual(['mapa', 'resenas']);
  });

  it('una herramienta sin comprobar, o las reseñas en una web de salud, no se publican solas', () => {
    expect(() => ajustesDeCookies([pagina('<div data-cookies-bloque="youtube"></div>')], normal)).toThrow('no está comprobada');
    expect(() => ajustesDeCookies([CON_RESENAS], { delicada: true, resenas: true })).toThrow('delicada');
  });

  it('pone el aviso y sus enlaces una sola vez, y al quitarlo la página queda como estaba', () => {
    const ajustes = ajustesDeCookies([CON_MAPA], normal)!;
    const base = conEnlaceAlAviso(CON_MAPA);
    const con = conAvisoDeCookies(base, 'Horno </script> Ruiz', ajustes);
    expect(conAvisoDeCookies(con, 'Horno </script> Ruiz', ajustes)).toBe(con);
    expect(sinAvisoDeCookies(con)).toBe(base);
    expect(con.match(/aviso-cookies\.js/g)).toHaveLength(1);
    expect(con.match(/data-cookies-abrir/g)).toHaveLength(1);
    expect(con.indexOf('data-cookies-ajustes')).toBeLessThan(con.indexOf('</head>'));
    // El nombre del negocio no puede cerrar el programa antes de tiempo.
    expect(configDe(con).mostrado.categorias).toHaveLength(1);
    expect(con).not.toContain('Horno </script>');
  });

  it('una web de salud lleva la política, pero ni preferencias ni aviso al entrar', () => {
    const con = conAvisoDeCookies(CON_MAPA, 'Clínica', ajustesDeCookies([CON_MAPA], { ...normal, delicada: true }));
    expect(con).toContain('href="/cookies.html"');
    expect(con).not.toContain('data-cookies-abrir');
    expect(configDe(con).soloBoton).toBe(true);
  });

  it('la política nombra a Google, enlaza su privacidad y se ve como la portada', () => {
    const html = paginaCookies('Horno & Ruiz', ajustesDeCookies([CON_MAPA], normal)!, CON_MAPA);
    expect(html).toContain('<h1>Política de cookies</h1>');
    expect(html).toContain('href="https://policies.google.com/privacy"');
    expect(html).toContain('/css/estilo.css');
    expect(html).not.toMatch(/undefined|\[object/);
  });

  it('solo se admite el marco exacto del mapa, y dentro de su plantilla', () => {
    expect(fueraDelModelo(sinMarcosPermitidos(CON_MAPA))).toBeNull();
    const rechazados = [
      MAPA,
      `<template>${MAPA.replace('www.google.com/maps', 'www.google.com.otra.test/maps')}</template>`,
      `<template>${MAPA.replace(' title=', ' onload="x()" title=')}</template>`,
      `<template>${MAPA}<iframe src="https://otra.test"></iframe></template>`,
    ];
    for (const mal of rechazados) expect(fueraDelModelo(sinMarcosPermitidos(pagina(mal))), mal).toContain('incrustado');
  });

  it('el programa está donde lo busca Skyway', () => {
    expect(programaCookies().toString('utf8')).toContain('data-cookies-ajustes');
  });
});
