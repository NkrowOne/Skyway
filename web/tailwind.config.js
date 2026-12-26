/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  // En táctil el hover «se pega» tras cada toque: solo se emite donde hay puntero real.
  future: { hoverOnlyWhenSupported: true },
  theme: {
    extend: {
      colors: {
        /*
         * «La noche de Nubimio»: el oscuro de la web de Nubimio (la banda del
         * software) llevado al panel. Hex y no oklch para que coincidan al
         * carácter con la marca; Tailwind los convierte a rgb() con alfa, así
         * que `bg-acc/10` o `border-line/80` siguen funcionando. Los mismos
         * valores viven en `:root` de index.css (--color-*): `npm run
         * check:contrast` falla si se separan. Ratios en docs/DISENO.md.
         */
        bg: '#131928', // noche: fondo de página
        surface: '#1b2234', // noche 2: tarjetas, barra, menús
        surface2: '#242c41', // noche 3: superficie elevada / hover
        surface3: '#2e3750', // pulsado / fila elegida
        line: '#2d364b', // raya de la noche
        line2: '#3f4a63', // borde acentuado / hover
        txt: '#f4f4f7', // claro — 15,98:1 sobre bg
        sub: '#a7aebe', // claro 2 — 7,88:1 sobre bg
        subtle: '#8b93a6', // terciario / placeholders — 4,51:1 sobre surface2 (el par más justo)
        /*
         * La acción es CLARA: el botón principal de Nubimio sobre la noche es
         * papel con tinta encima (`bg-acc text-bg`), nunca blanco sobre color.
         * El acento que se lee sobre oscuro (enlaces, iconos) es el cian
         * aclarado; el cian puro de marca es `cursor` y solo marca «aquí estás».
         */
        acc: '#f4f4f7',
        'acc-soft': '#8ad9ec',
        ok: '#54c57a',
        warn: '#ebb143',
        err: '#ff7a6e',
        info: '#8ad9ec', // informativo = el mismo cian aclarado: una familia, no dos
        /*
         * Fondo de la cápsula de estado: el tono al 14 % sobre una tarjeta, ya
         * mezclado. Opaco para que el texto conserve 4,5:1 también en una fila
         * señalada o pulsada.
         */
        'ok-fondo': '#23393e',
        'warn-fondo': '#383636',
        'err-fondo': '#3b2e3c',
        'info-fondo': '#2b3c4e',
        'neutro-fondo': '#2f3647',
        term: '#0d1220', // fondo de terminales/logs: más hondo que la noche
        term2: '#131928', // cromo de la consola (cabecera, canalón, barra)
        cursor: '#0bb5d8', // cian de marca: guion del logo, foco y entrada activa. Nada más.
        /*
         * La serie categórica de las gráficas vive solo en index.css como
         * --color-chart-1..6: las consumen atributos SVG (fill/stroke), no
         * clases de Tailwind, y tenerla en dos sitios solo invita a que se
         * desincronicen.
         */
      },
      height: {
        // Lo que se rellena y se pulsa: src/medidas.css, la misma escala que la web y Mailway.
        campo: 'var(--alto-campo)',
        mini: 'var(--alto-mini)',
      },
      minHeight: {
        campo: 'var(--alto-campo)',
        mini: 'var(--alto-mini)',
        fila: 'var(--alto-fila)',
      },
      borderRadius: {
        // Radios de Nubimio con la densidad del panel: piezas pequeñas 8px,
        // controles 10px, tarjetas 16px, overlays 20px. Chips y pastillas, full.
        md: '8px',
        lg: 'var(--radio-campo)',
        xl: '16px',
        '2xl': '20px',
      },
      fontFamily: {
        sans: ['Figtree Variable', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'SF Mono', 'Menlo', 'Consolas', 'Liberation Mono', 'monospace'],
      },
      fontSize: {
        /*
         * Escala de 7 pasos. Antes había 20+ tamaños arbitrarios y casi todo
         * caía en 11–13px: de ahí la sensación de interfaz plana. Cada paso
         * lleva su interlineado y su tracking (los tamaños pequeños necesitan
         * algo de aire entre letras; los grandes, lo contrario). El tracking
         * negativo fuerte era para Inter: Figtree ya viene apretada y más
         * ancha, así que aquí solo se cierra un poco en los titulares.
         */
        micro: ['0.6875rem', { lineHeight: '0.875rem', letterSpacing: '0.01em' }],
        xs: ['0.75rem', { lineHeight: '1.0625rem', letterSpacing: '0' }],
        sm: ['0.8125rem', { lineHeight: '1.125rem', letterSpacing: '0' }],
        campo: ['var(--letra-campo)', { lineHeight: '1.4', letterSpacing: '0' }],
        base: ['0.875rem', { lineHeight: '1.3125rem', letterSpacing: '0' }],
        lg: ['1rem', { lineHeight: '1.4375rem', letterSpacing: '-0.005em' }],
        xl: ['1.25rem', { lineHeight: '1.6875rem', letterSpacing: '-0.01em' }],
        '2xl': ['1.625rem', { lineHeight: '2rem', letterSpacing: '-0.015em' }],
      },
      boxShadow: {
        /*
         * En oscuro las sombras casi no se ven: la separación la hace el borde.
         * Por eso solo quedan tres, y las dos grandes son para cosas que flotan
         * de verdad (overlays). Se acabaron las sombras teñidas de marca.
         */
        lvl1: '0 1px 2px rgba(0,0,0,.35)',
        lvl2: '0 4px 12px -4px rgba(0,0,0,.5)',
        lvl3: '0 24px 64px -16px rgba(0,0,0,.75)',
        // Alias histórico: varios sitios lo usaban sin estar definido (no pintaba nada).
        modal: '0 24px 64px -16px rgba(0,0,0,.75)',
        toast: '0 16px 40px -12px rgba(0,0,0,.65)',
        drawer: '-16px 0 40px -28px rgba(0,0,0,.7)',
      },
      screens: {
        nav: '1100px', // topbar: stats de host visibles a partir de aquí
        drawer: '900px', // el drawer es panel lateral a partir de aquí; debajo, pantalla completa
      },
    },
  },
  plugins: [],
};
