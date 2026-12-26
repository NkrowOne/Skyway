import { cx } from '../utils';

/*
 * Firma de Nubimio: la palabra «nubimio_» y, al lado, el nombre del producto en
 * texto. La llevan las páginas que ve un cliente. El panel lleva la marca de
 * Skyway (al final de este fichero), para que no se confunda con el de Nubimio.
 *
 * El logotipo va en línea (sin petición aparte y pintado con currentColor, así
 * sirve igual sobre la noche que sobre papel). El guion es el cursor: el cian
 * de marca, recto y sin radio; es el único sitio donde el cian es de verdad
 * la marca, y por eso en el resto del panel solo aparece para decir «aquí estás».
 */

/** Trazado de las letras «nubimio» (viewBox 0 0 4137 874), copiado del logotipo oficial. */
const LETRAS =
  'M0 723.2V223.2H123.4L128.5 291.2Q153 252.2 191.2 231.7Q229.5 211.2 279.5 211.2Q339.7 211.2 382.5 235.2Q425.3 259.2 447.8 309.7Q470.2 360.2 470.2 440.2V723.2H339.7V467.2Q339.7 415.2 327.4 385.7Q315.2 356.2 292.7 344.2Q270.3 332.2 240.7 331.2Q187.7 330.2 159.1 363.7Q130.6 397.2 130.6 461.2V723.2Z M760.4 735.2Q700.2 735.2 657.4 711.2Q614.5 687.2 592.1 636.7Q569.6 586.2 569.6 506.2V223.2H700.2V479.2Q700.2 531.2 712.4 560.7Q724.7 590.2 747.1 602.2Q769.6 614.2 798.1 615.2Q851.2 616.2 880.2 582.7Q909.3 549.2 909.3 485.2V223.2H1039.9V723.2H916.4L911.3 655.2Q885.8 693.2 847.6 714.2Q809.3 735.2 760.4 735.2Z M1455.9 735.2Q1402.9 735.2 1362.8 713.2Q1322.8 691.2 1287.4 651.2L1283.3 723.2H1156.4V23.2H1289.5V292.2Q1324.9 253.2 1364.4 232.2Q1403.9 211.2 1455.9 211.2Q1527.7 211.2 1580.2 243.2Q1632.7 275.2 1661.8 334.2Q1691 393.2 1691 473.2Q1691 552.2 1661.8 611.7Q1632.7 671.2 1580.2 703.2Q1527.7 735.2 1455.9 735.2ZM1422.6 618.2Q1460.1 618.2 1489.7 599.2Q1519.4 580.2 1536.5 547.7Q1553.7 515.2 1553.7 473.2Q1553.7 431.2 1537 398.7Q1520.4 366.2 1490.8 347.7Q1461.1 329.2 1423.7 329.2Q1387.3 329.2 1358.7 347.7Q1330.1 366.2 1309.8 398.7Q1289.5 431.2 1289.5 473.2Q1289.5 515.2 1309.8 548.2Q1330.1 581.2 1358.2 599.7Q1386.2 618.2 1422.6 618.2Z M1784.2 723.2V223.2H1914.7V723.2ZM1849.4 161Q1816.1 161 1791.7 137.1Q1767.3 113.2 1767.3 80.5Q1767.3 47.9 1791.7 23.9Q1816.1 0 1849.4 0Q1883.8 0 1907.7 23.9Q1931.6 47.9 1931.6 80.5Q1931.6 113.2 1907.7 137.1Q1883.8 161 1849.4 161Z M2034 723.2V223.2H2151.4L2156.2 289.2Q2178.5 251.2 2213.5 231.2Q2248.4 211.2 2292 211.2Q2350.2 211.2 2390.5 237.2Q2430.7 263.2 2449.2 318.2Q2471.5 266.2 2510.3 238.7Q2549.1 211.2 2599.5 211.2Q2684.9 211.2 2730 266.7Q2775.1 322.2 2774.1 437.2V723.2H2650.9V467.2Q2650.9 415.2 2639.8 385.7Q2628.6 356.2 2609.7 344.2Q2590.8 332.2 2564.6 331.2Q2517.1 330.2 2491.9 363.7Q2466.6 397.2 2466.6 461.2V723.2H2342.5V467.2Q2342.5 415.2 2331.3 385.7Q2320.2 356.2 2301.3 344.2Q2282.3 332.2 2256.1 331.2Q2208.6 330.2 2183.4 363.7Q2158.2 397.2 2158.2 461.2V723.2Z M2885.2 723.2V223.2H3015.8V723.2ZM2950.5 161Q2917.2 161 2892.8 137.1Q2868.4 113.2 2868.4 80.5Q2868.4 47.9 2892.8 23.9Q2917.2 0 2950.5 0Q2984.9 0 3008.7 23.9Q3032.6 47.9 3032.6 80.5Q3032.6 113.2 3008.7 137.1Q2984.9 161 2950.5 161Z M3375.1 735.2Q3297.6 735.2 3237.4 701.7Q3177.2 668.2 3143.1 609.2Q3108.9 550.2 3108.9 473.2Q3108.9 396.2 3142.6 337.2Q3176.2 278.2 3236.4 244.7Q3296.6 211.2 3373.1 211.2Q3451.6 211.2 3511.3 244.7Q3571 278.2 3604.6 337.2Q3638.3 396.2 3638.3 473.2Q3638.3 550.2 3605.1 609.2Q3572 668.2 3512.3 701.7Q3452.6 735.2 3375.1 735.2ZM3375.1 617.2Q3413.9 617.2 3442.9 598.7Q3472 580.2 3488.8 547.7Q3505.7 515.2 3505.7 473.2Q3505.7 431.2 3488.8 398.7Q3472 366.2 3441.9 347.7Q3411.8 329.2 3373.1 329.2Q3335.3 329.2 3305.2 347.7Q3275.2 366.2 3258.8 398.2Q3242.5 430.2 3242.5 473.2Q3242.5 515.2 3259.3 547.7Q3276.2 580.2 3306.3 598.7Q3336.4 617.2 3375.1 617.2Z';

/** Alto total del dibujo y línea base de las letras: el guion baja por debajo de ella. */
const ALTO_VB = 874;
const BASE_VB = 723.2;
const ANCHO_VB = 4137;

/**
 * Logotipo «nubimio_» con el nombre del producto. `alto` es la altura del
 * dibujo completo (letras y guion) en píxeles; el nombre se alinea con la línea
 * base de las letras, no con el guion.
 */
export function Marca({
  producto = 'Skyway',
  alto = 18,
  className,
  productoClassName,
}: {
  producto?: string;
  alto?: number;
  className?: string;
  /** Clases del nombre del producto (tamaño o visibilidad); por defecto, el color `sub`. */
  productoClassName?: string;
}) {
  // El nombre del producto, un paso por debajo de las letras del logotipo.
  const letra = Math.round(alto * 0.74);
  return (
    <span
      role="img"
      aria-label={producto ? `Nubimio ${producto}` : 'Nubimio'}
      translate="no"
      className={cx('inline-block shrink-0 whitespace-nowrap leading-none', className)}
    >
      <svg
        aria-hidden
        viewBox={`0 0 ${ANCHO_VB} ${ALTO_VB}`}
        height={alto}
        width={(alto * ANCHO_VB) / ALTO_VB}
        className="inline-block"
        // En línea, la base de un SVG es su borde inferior: se baja lo que mide
        // el guion por debajo de las letras, y así el nombre del producto se
        // apoya en la misma línea base que «nubimio».
        style={{ verticalAlign: -((ALTO_VB - BASE_VB) / ALTO_VB) * alto }}
      >
        <path fill="currentColor" d={LETRAS} />
        <rect x="3667" y="741" width="470" height="133" fill="#0bb5d8" />
      </svg>
      {producto && (
        <span aria-hidden className={cx('font-medium', productoClassName ?? 'text-sub')} style={{ fontSize: letra, marginLeft: Math.round(alto * 0.36) }}>
          {producto}
        </span>
      )}
    </span>
  );
}

/**
 * Avatar de Nubimio: círculo noche con la «n» y el guion. Para donde cabe un
 * icono cuadrado pequeño y no la firma entera (la barra en un móvil estrecho).
 */
export function AvatarNubimio({ size = 28, className, etiqueta }: { size?: number; className?: string; etiqueta?: string }) {
  return (
    <svg
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={cx('shrink-0', className)}
      role={etiqueta ? 'img' : undefined}
      aria-label={etiqueta}
      aria-hidden={etiqueta ? undefined : true}
    >
      <circle cx="256" cy="256" r="256" fill="#131928" />
      <path
        fill="#fff"
        d="M132.2 314.1V184.3H164.3L165.6 201.9Q172 191.8 181.9 186.5Q191.8 181.1 204.8 181.1Q220.4 181.1 231.6 187.4Q242.7 193.6 248.5 206.7Q254.3 219.8 254.3 240.6V314.1H220.4V247.6Q220.4 234.1 217.3 226.5Q214.1 218.8 208.3 215.7Q202.4 212.6 194.7 212.3Q181 212.1 173.5 220.8Q166.1 229.5 166.1 246.1V314.1Z"
      />
      <rect x="275.6" y="317.6" width="119" height="32.1" fill="#0bb5d8" />
    </svg>
  );
}

/** El azul de Skyway: el mismo `--c-bg` de `[data-tema='skyway']` (index.css), el favicon y el icono de la aplicación. */
export const AZUL_SKYWAY = '#2c4272';

/**
 * Icono de Skyway: cuadrado azul con la «s» y el guion de la casa. El de Nubimio
 * es un círculo de noche con la «n»: cambian la forma, el color y la letra, y se
 * distinguen también en la pestaña del navegador. `sobreAzul`: invertido, para el menú.
 */
export function IconoSkyway({ size = 32, sobreAzul, className }: { size?: number; sobreAzul?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 512 512" width={size} height={size} className={cx('shrink-0', className)} aria-hidden>
      <rect width="512" height="512" rx="128" fill={sobreAzul ? '#fff' : AZUL_SKYWAY} />
      <path fill={sobreAzul ? AZUL_SKYWAY : '#fff'} d="M197.9 345.5Q175.4 345.5 155.9 339Q136.3 332.4 121.9 320.2Q107.5 308 100.7 290.6L159.5 265.7Q165.5 277.4 176.1 283.2Q186.7 288.9 197.9 288.9Q209.2 288.9 215.7 285.1Q222.1 281.4 222.1 274.2Q222.1 266.9 215.5 262.7Q209 258.6 196.6 255.6L176.6 250.5Q144.6 242.2 127.2 223Q109.8 203.8 109.8 178.5Q109.8 143.1 134.2 123.8Q158.6 104.5 201.9 104.5Q226.2 104.5 244.9 111Q263.5 117.6 276.1 129.3Q288.8 141 294.5 156.5L237.5 180.2Q234.3 170.9 224.3 166Q214.3 161.1 202.5 161.1Q192.4 161.1 186.9 165.5Q181.4 170 181.4 177.2Q181.4 182.9 187.9 186.8Q194.5 190.7 207.4 193.9L231.8 199.9Q253.6 205.2 268.2 216.5Q282.8 227.8 290.3 242.8Q297.8 257.9 297.8 274.9Q297.8 296.5 285 312.4Q272.2 328.3 249.8 336.9Q227.4 345.5 197.9 345.5Z" />
      <rect x="312" y="334" width="126" height="40" fill="#0bb5d8" />
    </svg>
  );
}

/** Icono, nombre del producto en grande y, debajo, de quién es. */
export function MarcaSkyway({ sobreAzul, grande, className }: { sobreAzul?: boolean; grande?: boolean; className?: string }) {
  return (
    <span role="img" aria-label="Skyway, de Nubimio" translate="no" className={cx('inline-flex shrink-0 items-center whitespace-nowrap leading-none', grande ? 'gap-3.5' : 'gap-2.5', className)}>
      <IconoSkyway size={grande ? 52 : 34} sobreAzul={sobreAzul} />
      <span aria-hidden className="flex flex-col">
        <span className={cx('font-bold tracking-tight text-txt', grande ? 'text-[1.75rem] leading-8' : 'text-[1.1875rem] leading-[1.375rem]')}>Skyway</span>
        <span className={cx('font-medium text-subtle', grande ? 'text-sm' : 'text-micro')}>de Nubimio</span>
      </span>
    </span>
  );
}
