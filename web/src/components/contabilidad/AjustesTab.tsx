import { AjustesActividad } from './AjustesActividad';
import { AjustesAutomatizacion, AjustesImpago } from './AjustesAutomatizacion';
import { AjustesCalendario } from './AjustesCalendario';
import { AjustesBanco, AjustesStripe } from './AjustesCobro';
import { AjustesCorreo } from './AjustesCorreo';
import { AjustesQonto } from './AjustesQonto';
import { AjustesEmpresa, AjustesImpuestos } from './AjustesEmpresa';
import { SECCIONES_AJUSTES } from './contabilidad';
import { useAutomatizacion, useCorreo, usePerfil } from './datos';
import { useAncla } from '../useAncla';
import { ConIndice, Indice, idDeSeccion } from './Seccion';

/**
 * Lo que se configura una vez: quién factura, cómo se cobra y qué se
 * automatiza. Cada sección se guarda por separado y tiene su propia dirección
 * (`/accounting?tab=ajustes#banco`), para poder enlazarla desde donde haga falta.
 */
export function AjustesTab() {
  const perfil = usePerfil();
  const automatizacion = useAutomatizacion();
  const correo = useCorreo();
  useAncla(idDeSeccion);

  const p = perfil.data?.profile;
  // Un punto en el índice donde falta algo para facturar, cobrar o enviar.
  const pendientes = {
    empresa: !!p && (!p.companyName.trim() || !p.taxId.trim()),
    banco: !!p && !p.iban.trim(),
    correo: !!correo.data && !correo.data.ready,
  };

  return (
    <ConIndice indice={<Indice secciones={SECCIONES_AJUSTES} pendientes={pendientes} etiqueta="Secciones de los ajustes" />}>
      <AjustesEmpresa q={perfil} />
      <AjustesImpuestos q={perfil} />
      <AjustesActividad />
      <AjustesCalendario />
      <AjustesBanco q={perfil} />
      <AjustesQonto />
      <AjustesStripe q={perfil} />
      <AjustesAutomatizacion q={automatizacion} correo={correo.data} />
      <AjustesImpago perfil={perfil} q={automatizacion} correo={correo.data} />
      <AjustesCorreo q={perfil} correo={correo.data} />
    </ConIndice>
  );
}
