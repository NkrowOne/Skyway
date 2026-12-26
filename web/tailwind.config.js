/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  // En táctil el hover «se pega» tras cada toque: solo se emite donde hay puntero real.
  future: { hoverOnlyWhenSupported: true },
  theme: {
    extend: {
      // Los valores viven en src/index.css, uno por aspecto (claro y noche).
      colors: {
        'bg': 'rgb(var(--c-bg) / <alpha-value>)',
        'surface': 'rgb(var(--c-surface) / <alpha-value>)',
        'surface2': 'rgb(var(--c-surface-2) / <alpha-value>)',
        'surface3': 'rgb(var(--c-surface-3) / <alpha-value>)',
        'line': 'rgb(var(--c-line) / <alpha-value>)',
        'line2': 'rgb(var(--c-line-2) / <alpha-value>)',
        'txt': 'rgb(var(--c-txt) / <alpha-value>)',
        'sub': 'rgb(var(--c-sub) / <alpha-value>)',
        'subtle': 'rgb(var(--c-subtle) / <alpha-value>)',
        'acc': 'rgb(var(--c-acc) / <alpha-value>)',
        'acc-encima': 'rgb(var(--c-acc-encima) / <alpha-value>)',
        'acc-soft': 'rgb(var(--c-acc-soft) / <alpha-value>)',
        'ok': 'rgb(var(--c-ok) / <alpha-value>)',
        'warn': 'rgb(var(--c-warn) / <alpha-value>)',
        'err': 'rgb(var(--c-err) / <alpha-value>)',
        'info': 'rgb(var(--c-info) / <alpha-value>)',
        'ok-fondo': 'rgb(var(--c-ok-fondo) / <alpha-value>)',
        'warn-fondo': 'rgb(var(--c-warn-fondo) / <alpha-value>)',
        'err-fondo': 'rgb(var(--c-err-fondo) / <alpha-value>)',
        'info-fondo': 'rgb(var(--c-info-fondo) / <alpha-value>)',
        'neutro-fondo': 'rgb(var(--c-neutro-fondo) / <alpha-value>)',
        'ok-vivo': 'rgb(var(--c-ok-vivo) / <alpha-value>)',
        'warn-vivo': 'rgb(var(--c-warn-vivo) / <alpha-value>)',
        'err-vivo': 'rgb(var(--c-err-vivo) / <alpha-value>)',
        'info-vivo': 'rgb(var(--c-info-vivo) / <alpha-value>)',
        foco: 'rgb(var(--c-foco) / <alpha-value>)',
        chart: 'var(--color-chart-1)',
        'ficha': 'rgb(var(--c-ficha) / <alpha-value>)',
        'term': 'rgb(var(--c-term) / <alpha-value>)',
        'term2': 'rgb(var(--c-term-2) / <alpha-value>)',
        'cursor': 'rgb(var(--c-cursor) / <alpha-value>)',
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
        // controles 10px, tarjetas 16px, overlays 20px. Estados, etiquetas y contadores, 6px.
        chip: '6px',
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
        lvl1: '0 1px 2px rgb(var(--c-sombra) / .12)',
        lvl2: '0 4px 12px -4px rgb(var(--c-sombra) / .2)',
        lvl3: '0 24px 64px -16px rgb(var(--c-sombra) / .35), 0 2px 8px rgb(var(--c-sombra) / .08)',
        // Alias histórico: varios sitios lo usaban sin estar definido (no pintaba nada).
        modal: '0 24px 64px -16px rgb(var(--c-sombra) / .4)',
        toast: '0 16px 40px -12px rgb(var(--c-sombra) / .3)',
        drawer: '-16px 0 40px -28px rgb(var(--c-sombra) / .3)',
      },
      screens: {
        nav: '1100px', // topbar: stats de host visibles a partir de aquí
        drawer: '900px', // el drawer es panel lateral a partir de aquí; debajo, pantalla completa
      },
    },
  },
  plugins: [],
};
