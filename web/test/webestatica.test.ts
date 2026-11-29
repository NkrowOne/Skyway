import { describe, expect, it } from 'vitest';
import {
  ArchivoParaSubir,
  esEditable,
  esUnZip,
  esWebDeRepositorio,
  esWebSubida,
  nombreSugerido,
  paginaDeInicio,
  quitarCarpetaComun,
} from '../src/webEstatica';

const archivo = (path: string, nombre = path.split('/').pop()!): ArchivoParaSubir => ({ file: new File(['x'], nombre), path });

describe('qué servicio es una web estática', () => {
  it('una web subida es un servicio de imagen con staticSite', () => {
    expect(esWebSubida({ type: 'image', config: { staticSite: {} } as never })).toBe(true);
    expect(esWebSubida({ type: 'image', config: { image: 'nginx' } as never })).toBe(false);
    expect(esWebSubida({ type: 'git', config: { staticSite: {} } as never })).toBe(false);
  });

  it('una web de repositorio es un servicio git con el constructor static', () => {
    expect(esWebDeRepositorio({ type: 'git', config: { builder: 'static' } as never })).toBe(true);
    expect(esWebDeRepositorio({ type: 'git', config: { builder: 'nixpacks' } as never })).toBe(false);
  });
});

describe('carpeta que envuelve la web', () => {
  it('se quita cuando todo cuelga de ella y dentro hay páginas', () => {
    const r = quitarCarpetaComun([archivo('mi-web/index.html'), archivo('mi-web/css/a.css')]);
    expect(r.carpeta).toBe('mi-web');
    expect(r.archivos.map((a) => a.path)).toEqual(['index.html', 'css/a.css']);
  });

  it('se conserva si hay archivos fuera de ella', () => {
    const elegidos = [archivo('mi-web/index.html'), archivo('suelto.html')];
    expect(quitarCarpetaComun(elegidos)).toEqual({ archivos: elegidos, carpeta: null });
  });

  it('se conserva si no contiene páginas directamente (una carpeta de recursos)', () => {
    const elegidos = [archivo('img/a.png'), archivo('img/b.png')];
    expect(quitarCarpetaComun(elegidos).carpeta).toBeNull();
  });

  it('sin carpetas no hay nada que quitar', () => {
    expect(quitarCarpetaComun([archivo('index.html')]).carpeta).toBeNull();
    expect(quitarCarpetaComun([]).carpeta).toBeNull();
  });
});

describe('página de inicio', () => {
  it('index.html, o la única página de la raíz', () => {
    expect(paginaDeInicio(['index.html', 'otra.html'])).toBe('index.html');
    expect(paginaDeInicio(['index.htm'])).toBe('index.htm');
    expect(paginaDeInicio(['informe.html', 'css/a.css'])).toBe('informe.html');
  });

  it('ninguna si hay varias páginas sin index, o si el index está en una subcarpeta', () => {
    expect(paginaDeInicio(['a.html', 'b.html'])).toBeNull();
    expect(paginaDeInicio(['docs/index.html'])).toBeNull();
    expect(paginaDeInicio([])).toBeNull();
  });
});

describe('selección', () => {
  it('un único ZIP en la raíz lo extrae el servidor', () => {
    expect(esUnZip([archivo('web.zip')])).toBe(true);
    expect(esUnZip([archivo('WEB.ZIP')])).toBe(true);
    expect(esUnZip([archivo('web.zip'), archivo('index.html')])).toBe(false);
    expect(esUnZip([archivo('carpeta/web.zip')])).toBe(false);
  });

  it('propone el nombre a partir de la carpeta, del ZIP o del archivo', () => {
    expect(nombreSugerido([archivo('index.html')], 'mi-web')).toBe('mi-web');
    expect(nombreSugerido([archivo('portfolio.zip')], null)).toBe('portfolio');
    expect(nombreSugerido([archivo('informe.html')], null)).toBe('informe');
    expect(nombreSugerido([archivo('a.html'), archivo('b.html')], null)).toBe('');
  });

  it('el editor abre texto y no archivos grandes ni binarios', () => {
    expect(esEditable('index.html', 2000)).toBe(true);
    expect(esEditable('css/estilo.CSS', 2000)).toBe(true);
    expect(esEditable('foto.png', 2000)).toBe(false);
    expect(esEditable('datos.json', 5 * 1024 * 1024)).toBe(false);
  });
});
