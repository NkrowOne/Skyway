/**
 * Dominios de proveedores de correo públicos: un cliente que los escribe como su
 * dominio está dando su dirección personal. Mailway tiene la misma lista y es
 * quien lo impide; aquí se le explica en el momento, sin preguntar a Mailway.
 */
const PROVEEDORES = new Set([
  'gmail.com', 'googlemail.com',
  'hotmail.com', 'hotmail.es', 'hotmail.fr', 'hotmail.it', 'hotmail.co.uk',
  'outlook.com', 'outlook.es', 'outlook.fr', 'live.com', 'live.co.uk', 'msn.com', 'passport.com',
  'yahoo.com', 'yahoo.es', 'yahoo.fr', 'yahoo.it', 'yahoo.co.uk', 'yahoo.com.ar', 'yahoo.com.mx', 'ymail.com', 'rocketmail.com',
  'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'gmx.com', 'gmx.es', 'gmx.net', 'gmx.de', 'web.de', 'mail.com', 'mail.ru', 'yandex.com', 'yandex.ru', 'zoho.com', 'zohomail.eu',
  'proton.me', 'protonmail.com', 'pm.me', 'tutanota.com', 'tuta.com', 'tuta.io', 'fastmail.com', 'hey.com',
  'telefonica.net', 'movistar.es', 'terra.es', 'terra.com', 'ya.com', 'wanadoo.es', 'orange.es', 'orange.fr', 'ono.com', 'vodafone.es',
  'euskaltel.net', 'jazztel.es', 'eresmas.com', 'eresmas.net', 'telecable.es', 'mundo-r.com', 'libero.it', 'free.fr', 'laposte.net', 'sapo.pt',
]);

/** ¿Es el dominio de un proveedor de correo público (o un subdominio suyo)? */
export function esProveedorDeCorreo(dominio: string): boolean {
  const partes = dominio.toLowerCase().split('.');
  for (let i = 0; i < partes.length - 1; i++) if (PROVEEDORES.has(partes.slice(i).join('.'))) return true;
  return false;
}
