import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { AiGatewayConfig } from '../../types';
import { AiProvidersSettings } from '../ai/AiProvidersSettings';
import { BeneficioModelos } from './BeneficioModelos';
import { SECCIONES_IA } from './contabilidad';
import { CambiosModelo } from './CambiosModelo';
import { GatewayIa } from './GatewayIa';
import { IaInterna } from './IaInterna';
import { useAncla } from '../useAncla';
import { ConIndice, ENLACE_TEXTO, Indice, idDeSeccion } from './Seccion';

/**
 * Lo que se configura una vez para revender IA: claves de los proveedores,
 * modelos, márgenes y modo de cobro. Va aparte del día a día de las facturas
 * porque casi nunca se toca.
 */
export function IaTab() {
  const config = useQuery({ queryKey: ['ai-gateway-config'], queryFn: () => api.get<AiGatewayConfig>('/ai/gateway/config') });
  useAncla(idDeSeccion);

  return (
    <ConIndice indice={<Indice secciones={SECCIONES_IA} etiqueta="Secciones de IA" />}>
      <p className="text-xs leading-5 text-sub">
        El gasto de cada cuenta está en{' '}
        <Link to="/ai-usage" className={ENLACE_TEXTO}>
          Consumo de IA
        </Link>
        .
      </p>
      <GatewayIa q={config} />
      <CambiosModelo />
      <IaInterna />
      <BeneficioModelos allowedModels={config.data?.allowedModels ?? []} />
      <div id="proveedores" className="scroll-mt-6">
        <AiProvidersSettings />
      </div>
    </ConIndice>
  );
}
