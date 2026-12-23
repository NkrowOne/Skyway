/**
 * El doble de Cloudflare de las pruebas (`server/test/cloudflarefake.ts`) como
 * servidor HTTPS, para `prueba-dos-servidores.sh`: los Skyway de esas pruebas
 * son los de verdad y llegan a «api.cloudflare.com» por su `/etc/hosts`.
 *
 *   node cloudflare-de-prueba.mjs <cloudflarefake.ts> <certificado> <clave>
 *
 * El puerto 80 es el mando de la prueba: `GET /registros` y `PUT /registros`
 * con `{token, zonas: [{nombre, registros: [{type, name, content}]}]}`, y
 * `POST /rechazar` con `{name}` para que ese registro no se pueda cambiar.
 *
 * El puerto 53 es el DNS de los servidores de la prueba: responde con esos mismos
 * registros (A y MX) y, a cualquier otro nombre, que no existe.
 */
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const [doble, cert, key] = process.argv.slice(2);
const { cf, cloudflareFetch, registro, reiniciarCloudflare, zona } = await import(pathToFileURL(doble).href);

const cuerpo = async (req) => {
  const trozos = [];
  for await (const t of req) trozos.push(t);
  return Buffer.concat(trozos).toString('utf8');
};
const json = (res, codigo, datos) => {
  res.writeHead(codigo, { 'content-type': 'application/json' });
  res.end(JSON.stringify(datos));
};

https
  .createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, async (req, res) => {
    const body = await cuerpo(req);
    const r = await cloudflareFetch(new URL(req.url, 'https://api.cloudflare.com'), {
      method: req.method,
      headers: { authorization: req.headers.authorization ?? '' },
      ...(body ? { body } : {}),
    });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
    res.end(await r.text());
  })
  .listen(443);

http
  .createServer(async (req, res) => {
    if (req.method === 'GET') return json(res, 200, cf.records.map(({ type, name, content }) => ({ type, name, content })));
    const datos = JSON.parse(await cuerpo(req));
    if (req.method === 'PUT') {
      reiniciarCloudflare();
      cf.admiteDestino = true;
      const zoneIds = datos.zonas.map(({ nombre, registros }) => {
        const z = zona(nombre);
        for (const r of registros) registro(z, r);
        return z.id;
      });
      cf.tokens.set(datos.token, { kind: 'user', accountId: 'cuenta1', zoneIds, status: 'active' });
    } else {
      cf.rechazados.clear();
      for (const r of cf.records) if (r.name === datos.name) cf.rechazados.add(r.id);
    }
    return json(res, 200, { ok: true });
  })
  .listen(80);

const TIPOS = { 1: 'A', 15: 'MX' };
const nombreDns = (n) => Buffer.concat([...n.split('.').map((x) => Buffer.from([x.length, ...Buffer.from(x)])), Buffer.from([0])]);
const datosDns = ({ type, content }) => (type === 'A' ? Buffer.from(content.split('.').map(Number)) : Buffer.concat([Buffer.from([0, 10]), nombreDns(content)]));

const dns = dgram.createSocket('udp4');
dns.on('message', (pregunta, remite) => {
  const partes = [];
  let i = 12;
  for (; pregunta[i]; i += pregunta[i] + 1) partes.push(pregunta.toString('latin1', i + 1, i + 1 + pregunta[i]).toLowerCase());
  const fin = i + 5;
  const suyos = cf.records.filter((r) => r.name === partes.join('.'));
  const respuestas = suyos
    .filter((r) => r.type === TIPOS[pregunta.readUInt16BE(i + 1)])
    .map((r) => {
      const datos = datosDns(r);
      // El nombre, por referencia al de la pregunta; clase IN y un segundo de vida.
      return Buffer.concat([Buffer.from([0xc0, 12]), pregunta.subarray(i + 1, i + 5), Buffer.from([0, 0, 0, 1, 0, datos.length]), datos]);
    });
  const cabecera = Buffer.from([pregunta[0], pregunta[1], 0x85, suyos.length ? 0x80 : 0x83, 0, 1, 0, respuestas.length, 0, 0, 0, 0]);
  dns.send(Buffer.concat([cabecera, pregunta.subarray(12, fin), ...respuestas]), remite.port, remite.address);
});
dns.bind(53);
