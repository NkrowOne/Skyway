import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, FileArchive, FolderOpen, TriangleAlert } from 'lucide-react';
import { api } from '../api';
import { useRootDomain } from '../hooks';
import { Me, Project, Service } from '../types';
import { fmtBytes } from '../utils';
import {
  ArchivoParaSubir,
  esUnZip,
  nombreSugerido,
  paginaDeInicio,
  ProgresoSubida,
  quitarCarpetaComun,
  subirArchivos,
  subirZip,
} from '../webEstatica';
import { slugDe } from './estado';
import { Boton, Progreso, Subida, useAviso } from './piezas';

type Fase = 'creando' | 'subiendo' | 'publicando';

/**
 * Nueva web en tres gestos: subir los archivos, ponerle nombre y publicar. La
 * dirección la pone Skyway (`<nombre>.<dominio raíz>`), así que quien la crea
 * no necesita saber de dominios para verla en línea.
 */
export default function NuevaWeb() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const avisar = useAviso();
  const rootDomain = useRootDomain();
  const [archivos, setArchivos] = useState<ArchivoParaSubir[]>([]);
  const [carpeta, setCarpeta] = useState<string | null>(null);
  const [nombre, setNombre] = useState('');
  const [proyecto, setProyecto] = useState('');
  const [fase, setFase] = useState<Fase | null>(null);
  const [progreso, setProgreso] = useState<ProgresoSubida | null>(null);

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const proyectos = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.get<{ projects: Project[] }>('/projects'),
    staleTime: 30_000,
  });
  const lista = proyectos.data?.projects ?? [];
  const elegido = proyecto || lista[0]?.id || '';
  // Sin ningún proyecto, quien administra puede crear el suyo; a un cliente se lo tienen que dar.
  const puedeCrearProyecto = me.data?.user?.role !== 'member';
  const sinSitio = proyectos.isSuccess && lista.length === 0 && !puedeCrearProyecto;

  const zip = esUnZip(archivos);
  const bytes = useMemo(() => archivos.reduce((n, a) => n + a.file.size, 0), [archivos]);
  const inicio = useMemo(() => (zip ? null : paginaDeInicio(archivos.map((a) => a.path))), [archivos, zip]);
  const slug = slugDe(nombre);

  const elegir = (nuevos: ArchivoParaSubir[]) => {
    const { archivos: limpios, carpeta: quitada } = quitarCarpetaComun(nuevos);
    setArchivos(limpios);
    setCarpeta(quitada);
    if (!nombre.trim()) setNombre(nombreSugerido(limpios, quitada));
  };

  const publicar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (fase || archivos.length === 0 || !nombre.trim()) return;
    setFase('creando');
    let id: string | null = null;
    try {
      let destino = elegido;
      if (!destino) {
        const creado = await api.post<{ project: Project }>('/projects', { name: 'Mis webs' });
        destino = creado.project.id;
      }
      const alta = await api.post<{ service: Service }>(`/projects/${destino}/services`, {
        type: 'static',
        name: nombre.trim(),
        // La primera publicación la lanza la subida, con los archivos ya dentro.
        deploy: false,
        autoDomain: true,
      });
      id = alta.service.id;
      setFase('subiendo');
      if (zip) {
        await subirZip(id, archivos[0].file, true);
      } else {
        const res = await subirArchivos(id, archivos, setProgreso);
        if (res.fallos.length > 0) {
          avisar(`No se han podido subir ${res.fallos.length} de ${archivos.length} archivos. Vuelve a subirlos.`, 'mal');
        }
      }
      setFase('publicando');
      await api.post(`/services/${id}/site/publish`);
      void queryClient.invalidateQueries({ queryKey: ['websites'] });
      navigate(`/webs/${id}`);
    } catch (err) {
      avisar((err as Error).message, 'mal');
      // Si la web llegó a crearse, se abre: desde su página se vuelve a subir.
      if (id) navigate(`/webs/${id}`);
    } finally {
      setFase(null);
      setProgreso(null);
    }
  };

  const porcentaje = progreso && progreso.bytesTotal > 0 ? Math.round((progreso.bytes / progreso.bytesTotal) * 100) : 0;

  return (
    <main className="mw-pagina mw-estrecha">
      <Link to="/webs" className="mw-enlace inline-flex items-center gap-2">
        <ArrowLeft size={18} aria-hidden /> Mis webs
      </Link>
      <h1 className="mw-h1 mt-5">Nueva web</h1>

      {sinSitio ? (
        <p className="mw-aviso mw-aviso-nota mt-6">Tu cuenta todavía no puede crear webs. Contacta con tu administrador.</p>
      ) : (
        <form onSubmit={publicar} className="mt-6 flex flex-col gap-6">
          {fase ? (
            <Progreso
              porcentaje={fase === 'subiendo' && !zip ? porcentaje : null}
              texto={
                fase === 'creando'
                  ? 'Creando la web…'
                  : fase === 'publicando'
                    ? 'Publicando…'
                    : zip
                      ? 'Subiendo el ZIP…'
                      : `Subiendo ${progreso?.hechos ?? 0} de ${progreso?.total ?? archivos.length} archivos…`
              }
            />
          ) : archivos.length === 0 ? (
            <Subida onArchivos={elegir} detalle="Carpeta, archivos HTML o ZIP." />
          ) : (
            <div className="mw-tarjeta flex items-start gap-4" style={{ padding: 18 }}>
              <span className="mw-fila-icono mw-fila-icono-carpeta" aria-hidden>
                {zip ? <FileArchive size={20} /> : <FolderOpen size={20} />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold" style={{ margin: 0 }}>
                  {zip ? archivos[0].file.name : carpeta ? `Carpeta «${carpeta}»` : archivos.length === 1 ? archivos[0].path : 'Archivos elegidos'}
                </p>
                <p className="mw-suave" style={{ margin: 0 }}>
                  {zip ? `ZIP · ${fmtBytes(bytes)}` : `${archivos.length} ${archivos.length === 1 ? 'archivo' : 'archivos'} · ${fmtBytes(bytes)}`}
                </p>
                {!zip && (
                  <p className="flex items-start gap-2" style={{ margin: '8px 0 0', color: inicio ? 'var(--mw-hoja)' : 'var(--mw-ambar)', fontWeight: 600 }}>
                    {inicio ? <CheckCircle2 size={19} className="mt-0.5 shrink-0" aria-hidden /> : <TriangleAlert size={19} className="mt-0.5 shrink-0" aria-hidden />}
                    {inicio ? `Página de inicio: ${inicio}` : 'Falta index.html: la web no tendrá página de inicio.'}
                  </p>
                )}
              </div>
              <button
                type="button"
                className="mw-enlace shrink-0"
                onClick={() => {
                  setArchivos([]);
                  setCarpeta(null);
                }}
              >
                Cambiar
              </button>
            </div>
          )}

          <label className="mw-campo">
            <span className="mw-etiqueta">Nombre</span>
            <input
              className="mw-input"
              value={nombre}
              onChange={(e) => setNombre(e.target.value)}
              placeholder="Mi web"
              maxLength={60}
              required
              disabled={!!fase}
            />
            {rootDomain && slug && (
              <span className="mw-suave mw-pequeno">
                Dirección: {slug}.{rootDomain}
              </span>
            )}
          </label>

          {lista.length > 1 && (
            <label className="mw-campo">
              <span className="mw-etiqueta">Proyecto</span>
              <select className="mw-input" value={elegido} onChange={(e) => setProyecto(e.target.value)} disabled={!!fase}>
                {lista.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.client ? ` · ${p.client}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="flex justify-end">
            <Boton
              type="submit"
              variante="principal"
              className="mw-btn-ancho-movil"
              cargando={!!fase}
              disabled={archivos.length === 0 || !nombre.trim() || proyectos.isLoading}
            >
              Publicar web
            </Boton>
          </div>
        </form>
      )}
    </main>
  );
}
