import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Download } from 'lucide-react';
import { AjustesTab } from '../components/contabilidad/AjustesTab';
import { ClientesTab } from '../components/contabilidad/ClientesTab';
import { CobrosTab } from '../components/contabilidad/CobrosTab';
import { PESTANAS, Pestana, pestanaDe, rutaContabilidad } from '../components/contabilidad/contabilidad';
import { FacturasTab } from '../components/contabilidad/FacturasTab';
import { IaTab } from '../components/contabilidad/IaTab';
import { ResumenTab } from '../components/contabilidad/ResumenTab';
import { ENLACE_BOTON_MD } from '../components/contabilidad/Seccion';
import { PageHeader, Tabs } from '../components/ui';

/*
 * Contabilidad, en pestañas: el día a día (qué hay que hacer, facturas, cobros
 * y clientes) va primero y lo que se configura una vez (IA y ajustes), al
 * final. La pestaña vive en la URL (`/accounting?tab=cobros`) para poder
 * enlazarla; un ancla sin pestaña (`/accounting#correo`) abre la que la contiene.
 */
export default function AccountingPage() {
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const tab = pestanaDe(params.get('tab'), hash);

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Negocio"
        title="Contabilidad"
        description="Facturas, cobros y ajustes de facturación de todas las cuentas."
        actions={
          <a href="/api/accounting/export.csv" download className={ENLACE_BOTON_MD} title="Descargar el libro de facturas emitidas en CSV">
            <Download size={15} aria-hidden /> Exportar CSV
          </a>
        }
        className="mb-5"
      />

      <Tabs tabs={[...PESTANAS]} active={tab} onChange={(k) => navigate(rutaContabilidad(k as Pestana))} className="mb-6" />

      {/* `key`: cada pestaña se monta de nuevo, con su aparición y sus filtros leídos de la URL. */}
      <div key={tab} className="tab-in">
        {tab === 'resumen' && <ResumenTab />}
        {tab === 'facturas' && <FacturasTab />}
        {tab === 'cobros' && <CobrosTab />}
        {tab === 'clientes' && <ClientesTab />}
        {tab === 'ia' && <IaTab />}
        {tab === 'ajustes' && <AjustesTab />}
      </div>
    </div>
  );
}
