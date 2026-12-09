/**
 * Backfill de whatsapp_grupos_chamados a partir do histórico já salvo em
 * whatsapp_grupos_mensagens — necessário só uma vez, depois que a migration
 * v1.8 for aplicada (o webhook já mantém tudo incrementalmente dali em diante).
 *
 * Idempotente: apaga e recria os chamados de cada grupo processado, então
 * pode ser rodado de novo sem duplicar.
 *
 * Uso:
 *   npx tsx scripts/backfill-chamados-whatsapp.ts
 *   npx tsx scripts/backfill-chamados-whatsapp.ts --empresa <empresaId>
 */
import { query } from "@/lib/db";
import {
  GAP_MS,
  ASK_ACCESS_RE,
  KEYWORDS,
  jidKey,
  buscarOperadoresPorJid,
  montarSessoesPorCliente,
  type MsgRow,
} from "@/lib/metricas-atendimento";

const MENCAO_RE = /@(\d{8,15})/g;

function mencionaOperador(msgs: MsgRow[], isSuporte: (jid: string) => boolean, operadores: Map<string, unknown>): boolean {
  for (const m of msgs) {
    if (isSuporte(m.remetente_jid)) continue;
    for (const match of (m.conteudo ?? "").matchAll(MENCAO_RE)) {
      if (operadores.has(match[1])) return true;
    }
  }
  return false;
}

async function main() {
  const empresaArgIdx = process.argv.indexOf("--empresa");
  const empresaFiltro = empresaArgIdx >= 0 ? process.argv[empresaArgIdx + 1] : null;

  const grupos = await query<{ id: string; empresa_id: string; nome: string }>(
    `SELECT g.id, g.empresa_id, g.nome
     FROM whatsapp_grupos g
     WHERE EXISTS (SELECT 1 FROM whatsapp_grupos_mensagens m WHERE m.grupo_id = g.id)
       ${empresaFiltro ? "AND g.empresa_id = $1" : ""}`,
    empresaFiltro ? [empresaFiltro] : [],
  );

  console.log(`Backfill: ${grupos.length} grupo(s) com mensagens.`);

  const operadoresPorEmpresa = new Map<string, Map<string, { id: string; nome: string }>>();

  for (const grupo of grupos) {
    if (!operadoresPorEmpresa.has(grupo.empresa_id)) {
      operadoresPorEmpresa.set(grupo.empresa_id, await buscarOperadoresPorJid(grupo.empresa_id));
    }
    const operadores = operadoresPorEmpresa.get(grupo.empresa_id)!;
    const isSuporte = (jid: string) => operadores.has(jidKey(jid));

    const msgs = await query<MsgRow>(
      `SELECT grupo_id, remetente_jid, remetente_nome, conteudo, criado_em
       FROM whatsapp_grupos_mensagens
       WHERE grupo_id = $1
       ORDER BY criado_em ASC`,
      [grupo.id],
    );
    if (msgs.length === 0) continue;

    const sessions = montarSessoesPorCliente(msgs, isSuporte);

    // Idempotência: remove o que já existia desse grupo antes de reinserir
    await query(`DELETE FROM whatsapp_grupos_chamados WHERE grupo_id = $1`, [grupo.id]);

    let criados = 0;
    let ruido = 0;
    for (const s of sessions) {
      const firstClientMsg = s.msgs.find((m) => !isSuporte(m.remetente_jid));
      const firstSupportMsg = s.msgs.find(
        (m) => isSuporte(m.remetente_jid) && (!firstClientMsg || m.criado_em >= firstClientMsg.criado_em),
      );
      const hasSupport = s.msgs.some((m) => isSuporte(m.remetente_jid));
      const mencionouSuporte = mencionaOperador(s.msgs, isSuporte, operadores);

      // Conversa sem nenhuma participação do suporte E sem o cliente mencionar
      // um operador — não endereçada à DigitalRF (ex.: TI do próprio cliente
      // ajudando um colega no mesmo grupo monitorado). Não vira chamado
      // persistido, igual ao motor de relatório on-demand.
      if (!hasSupport && !mencionouSuporte) {
        ruido++;
        continue;
      }

      const operadorAssumiu = firstSupportMsg ? operadores.get(jidKey(firstSupportMsg.remetente_jid)) : null;

      let primeiraRespostaSeg: number | null = null;
      if (firstSupportMsg && firstClientMsg) {
        primeiraRespostaSeg = Math.round(
          (firstSupportMsg.criado_em.getTime() - firstClientMsg.criado_em.getTime()) / 1000,
        );
      }

      // Acesso remoto: último pedido de suporte cuja entrega (próxima msg de
      // cliente após o pedido) define o fim efetivo do chamado.
      let acessoSolicitado = false;
      let acessoEntregueEm: Date | null = null;
      for (let i = 0; i < s.msgs.length; i++) {
        const m = s.msgs[i];
        if (isSuporte(m.remetente_jid) && ASK_ACCESS_RE.test(m.conteudo ?? "")) {
          acessoSolicitado = true;
          for (let j = i + 1; j < s.msgs.length; j++) {
            if (!isSuporte(s.msgs[j].remetente_jid)) {
              acessoEntregueEm = s.msgs[j].criado_em;
              break;
            }
          }
        }
      }

      const fimEfetivo = acessoEntregueEm ?? s.end;
      const duracaoSeg = Math.max(
        Math.round((fimEfetivo.getTime() - s.start.getTime()) / 1000),
        0,
      );

      const [chamado] = await query<{ id: string }>(
        `INSERT INTO whatsapp_grupos_chamados
           (empresa_id, grupo_id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
            operador_assumiu_id, iniciado_em, ultima_msg_em, finalizado_em,
            primeira_resposta_seg, duracao_seg, resolvido,
            acesso_remoto_solicitado, acesso_remoto_entregue_em,
            cliente_mencionou_suporte,
            status, total_msgs_cliente, total_msgs_operador)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'encerrado',$16,$17)
         RETURNING id`,
        [
          grupo.empresa_id,
          grupo.id,
          firstClientMsg?.remetente_jid ?? null,
          firstClientMsg?.remetente_nome ?? null,
          firstClientMsg?.criado_em ?? null,
          operadorAssumiu?.id ?? null,
          s.start,
          s.end,
          s.end,
          primeiraRespostaSeg,
          duracaoSeg,
          !!operadorAssumiu, // resolvido = todo chamado assumido (regra validada)
          acessoSolicitado,
          acessoEntregueEm,
          mencionouSuporte,
          s.msgs.filter((m) => !isSuporte(m.remetente_jid)).length,
          s.msgs.filter((m) => isSuporte(m.remetente_jid)).length,
        ],
      );
      criados++;

      // Classificação por palavra-chave sobre as mensagens de cliente da sessão
      const textoCliente = s.msgs
        .filter((m) => !isSuporte(m.remetente_jid))
        .map((m) => m.conteudo ?? "")
        .join(" \n ");
      for (const [label, re] of Object.entries(KEYWORDS)) {
        if (re.test(textoCliente)) {
          await query(
            `INSERT INTO whatsapp_chamados_assuntos (chamado_id, assunto, origem)
             VALUES ($1, $2, 'keyword') ON CONFLICT DO NOTHING`,
            [chamado.id, label],
          );
        }
      }
    }

    console.log(`  ${grupo.nome}: ${criados} chamado(s), ${ruido} ignorado(s) como ruído (${msgs.length} mensagens, gap=${GAP_MS / 60000}min).`);
  }

  console.log("Backfill concluído.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Erro no backfill:", err);
    process.exit(1);
  });
