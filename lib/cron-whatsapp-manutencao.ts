import { query } from "@/lib/db";
import { fecharChamadosInativos } from "@/lib/chamados-atendimento";
import { buscarEmpresasComMonitoramento, monitorarGruposDaEmpresa } from "@/lib/monitoramento-grupos";
import { notificarWhatsappChamadosAtrasados } from "@/lib/whatsapp";

// ============================================================
// Piggyback das 3 rotas de manutenção do WhatsApp (fechar-chamados-whatsapp,
// monitorar-grupos, alertar-chamados-atrasados) na ÚNICA rota de cron que
// está de fato agendada no Railway (/api/cron/agentes/varrer).
//
// Motivo: as 3 rotas sempre dependeram de um scheduler externo próprio
// (Railway Cron) que nunca foi configurado para elas — ficaram inertes desde
// que foram implementadas. Em vez de depender de infra adicional, elas
// passam a rodar reaproveitando o único agendamento que já existe e funciona.
//
// As rotas originais (app/api/cron/fechar-chamados-whatsapp,
// /monitorar-grupos, /alertar-chamados-atrasados) continuam existindo e
// podem ser agendadas separadamente no Railway se algum dia for preciso
// uma cadência diferente da do varrer — isto aqui é a rede de segurança.
// ============================================================

export interface ResultadoManutencaoWhatsapp {
  chamados_fechados: number;
  monitorar_grupos_erro?: string;
  alertar_atrasados_erro?: string;
}

export async function rodarManutencaoWhatsapp(): Promise<ResultadoManutencaoWhatsapp> {
  const resultado: ResultadoManutencaoWhatsapp = { chamados_fechados: 0 };

  try {
    resultado.chamados_fechados = await fecharChamadosInativos();
  } catch (e) {
    console.error("[cron-whatsapp-manutencao] fecharChamadosInativos:", e);
  }

  try {
    const empresaIds = await buscarEmpresasComMonitoramento();
    for (const empresaId of empresaIds) {
      await monitorarGruposDaEmpresa(empresaId);
    }
  } catch (e: any) {
    resultado.monitorar_grupos_erro = e?.message ?? String(e);
    console.error("[cron-whatsapp-manutencao] monitorarGrupos:", e);
  }

  try {
    const empresas = await query<{ empresa_id: string }>(
      `SELECT DISTINCT empresa_id FROM whatsapp_instancias WHERE ativo = TRUE AND status = 'conectado'`,
    );
    for (const { empresa_id } of empresas) {
      await notificarWhatsappChamadosAtrasados(empresa_id);
    }
  } catch (e: any) {
    resultado.alertar_atrasados_erro = e?.message ?? String(e);
    console.error("[cron-whatsapp-manutencao] alertarAtrasados:", e);
  }

  return resultado;
}
