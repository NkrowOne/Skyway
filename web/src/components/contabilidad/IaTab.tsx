import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { AiGatewayConfig } from '../../types';
import { AiProvidersSettings } from '../ai/AiProvidersSettings';
import { BeneficioModelos } from './BeneficioModelos';
import { SECCIONES_IA } from './contabilidad';
import { GatewayIa } from './GatewayIa';
import { IaInterna } from './IaInterna';
import { ConIndice, ENLACE_TEXTO, Indice, useAncla } from './Seccion';

/**
 * Lo que se configura una vez para revender IA: claves de los proveedores,
 * modelos, márgenes y modo de cobro. Va aparte del día a día de las facturas
 * porque casi nunca se toca.
 */
export function IaTab() {
  const config = useQuery({ queryKey: ['ai-gateway-config'], queryFn: () => api.get<AiGatewayConfig>('/ai/gateway/config') });
  useAncla(!config.isLoading);

  return (
    <ConIndice indice={<Indice secciones={SECCIONES_IA} etiqueta="Secciones de IA" />}>
      <p className="max-w-2xl text-xs leading-5 text-sub">
        Claves, modelos y márgenes de la IA que se revende a los clientes. El consumo de cada cuenta se consulta en{' '}
        <Link to="/ai-usage" className={ENLACE_TEXTO}>
          Consumo de IA
        </Link>
        .
      </p>
      <GatewayIa q={config} />
      <IaInterna />
      <BeneficioModelos allowedModels={config.data?.allowedModels ?? []} />
      <div id="proveedores" className="scroll-mt-6">
        <AiProvidersSettings />
      </div>
    </ConIndice>
  );
}
