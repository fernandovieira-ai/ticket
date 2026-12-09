import type { PoolClient } from "pg";
import { query } from "@/lib/db";
import { classificarAssuntoWhatsApp } from "@/lib/ia";
import { KEYWORDS, ASK_ACCESS_RE } from "@/lib/metricas-atendimento";

// ============================================================
// CHAMADOS DE ATENDIMENTO — manutenção incremental
//
// Mantém whatsapp_grupos_chamados sempre atualizado a cada mensagem nova
// (chamado no webhook, dentro da mesma transação da mensagem), em vez de
// recalcular tudo "ao vivo" a partir do histórico de mensagens.
//
// v1.18: chamado passou a ser por CLIENTE, não por grupo inteiro (um grupo
// pode ter vários chamados "aberto" simultâneos, um por cliente — ver
// migração chamados_schema_v1.18_chamado_por_cliente.sql). Mesmo modelo do
// motor de relatório on-demand (lib/metricas-atendimento.ts::
// montarSessoesPorCliente): chamado = sessão de 60min por cliente, mensagem
// de operador só entra num chamado se houver cliente esperando (menção
// explícita > fila FIFO > mais recente), assumiu = 1ª resposta, resolvido =
// todo chamado assumido, duração até o acesso remoto.
// ============================================================

const GAP_MS = 60 * 60 * 1000;

// Extrai números marcados com "@" no texto (menção nativa do WhatsApp grava o
// número cru no texto, ex.: "bom dia @5511999998888"). Mesmo padrão usado em
// lib/metricas-atendimento.ts.
const MENCAO_RE = /@(\d{8,15})/g;

function jidKeySemDominio(jid: string): string {
  return jid.split("@")[0];
}

function mencionaOperador(texto: string, operadoresJids: Set<string>): boolean {
  for (const match of texto.matchAll(MENCAO_RE)) {
    if (operadoresJids.has(match[1])) return true;
  }
  return false;
}

type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface RegistrarMensagemParams {
  client: PoolClient;
  empresaId: string;
  grupoId: string;
  remetenteJid: string;
  remetenteNome: string | null;
  conteudo: string | null;
  criadoEm: Date;
  isOperador: boolean;
  operadorId: string | null;
  // jidKey (sem domínio) de todos os operadores ativos da empresa — usado só
  // pra detectar que o CLIENTE mencionou explicitamente um operador (sinal de
  // pedido endereçado ao suporte, mesmo que ninguém tenha respondido ainda).
  operadoresJids: Set<string>;
}

interface ChamadoRow {
  id: string;
  cliente_jid: string | null;
  cliente_nome: string | null;
  cliente_primeira_msg_em: Date | null;
  operador_assumiu_id: string | null;
  iniciado_em: Date;
  ultima_msg_em: Date;
  acesso_remoto_pendente: boolean;
  acesso_remoto_entregue_em: Date | null;
  cliente_mencionou_suporte: boolean;
  aguardando_desde: Date | null;
}

const CHAMADO_FIELDS = `id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
  operador_assumiu_id, iniciado_em, ultima_msg_em, acesso_remoto_pendente,
  acesso_remoto_entregue_em, cliente_mencionou_suporte, aguardando_desde`;

/**
 * Fecha um chamado — duração vai até o acesso remoto entregue, quando
 * houver (truncamento validado com o usuário: depois do acesso, o
 * trabalho é remoto, sem troca de mensagem no grupo, então não conta como
 * demora), senão até a última mensagem.
 */
async function fecharChamado(q: Query, chamado: ChamadoRow): Promise<void> {
  const fimEfetivo = chamado.acesso_remoto_entregue_em ?? chamado.ultima_msg_em;
  const duracaoSeg = Math.round((fimEfetivo.getTime() - chamado.iniciado_em.getTime()) / 1000);
  await q(
    `UPDATE whatsapp_grupos_chamados
     SET status = 'encerrado', finalizado_em = $2, duracao_seg = $3
     WHERE id = $1`,
    [chamado.id, chamado.ultima_msg_em, Math.max(duracaoSeg, 0)],
  );
}

/** Classificação rápida por palavra-chave (síncrona, sem custo de API). */
function classificarPorKeyword(texto: string): string[] {
  const labels: string[] = [];
  for (const [label, re] of Object.entries(KEYWORDS)) {
    if (re.test(texto)) labels.push(label);
  }
  return labels;
}

/**
 * Entre os chamados abertos de um grupo, escolhe a qual uma mensagem de
 * suporte pertence — mesma regra de escolherClienteAlvo em
 * lib/metricas-atendimento.ts:
 *   1. Menção explícita ("@numero") ao cliente de um chamado aberto;
 *   2. Chamado com cliente esperando resposta há mais tempo (aguardando_desde
 *      mais antigo);
 *   3. Se nenhum está "aguardando" (grupo só com conversa já respondida
 *      rolando), o chamado mais recentemente ativo.
 */
function escolherChamadoAlvo(abertos: ChamadoRow[], texto: string): ChamadoRow | null {
  if (abertos.length === 0) return null;

  const mencoes = Array.from(texto.matchAll(MENCAO_RE), (m) => m[1]);
  for (const numero of mencoes) {
    const alvo = abertos.find((c) => c.cliente_jid && jidKeySemDominio(c.cliente_jid) === numero);
    if (alvo) return alvo;
  }

  let aguardando: ChamadoRow | null = null;
  for (const c of abertos) {
    if (!c.aguardando_desde) continue;
    if (!aguardando || c.aguardando_desde.getTime() < aguardando.aguardando_desde!.getTime()) aguardando = c;
  }
  if (aguardando) return aguardando;

  let maisRecente: ChamadoRow | null = null;
  for (const c of abertos) {
    if (!maisRecente || c.ultima_msg_em.getTime() > maisRecente.ultima_msg_em.getTime()) maisRecente = c;
  }
  return maisRecente;
}

/**
 * Registra uma mensagem no chamado em andamento do CLIENTE (cria/estende/
 * fecha conforme o gap de 60min contado na thread do próprio cliente — não
 * mais do grupo inteiro, ver migração v1.18), dentro da MESMA transação da
 * inserção da mensagem no webhook. Retorna o id do chamado atualizado/criado,
 * ou null quando a mensagem (sempre de operador, nesse caso) não pertence a
 * nenhum chamado em aberto — mensagem proativa do suporte sem cliente
 * esperando (aviso, agendamento de reunião etc.), que não é atendimento.
 */
export async function registrarMensagemEmChamado(
  p: RegistrarMensagemParams,
): Promise<{ chamadoId: string | null; assuntosParaClassificarSemantica: string | null }> {
  const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    p.client.query(sql, params).then((r) => r.rows as T[]);
  const q1 = async <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    (await q<T>(sql, params))[0] ?? null;

  if (!p.isOperador) {
    // MENSAGEM DE CLIENTE: sempre pertence ao chamado aberto DESTE cliente
    // neste grupo (um por cliente, nunca o grupo inteiro — ver v1.18).
    let chamado = await q1<ChamadoRow>(
      `SELECT ${CHAMADO_FIELDS} FROM whatsapp_grupos_chamados
       WHERE grupo_id = $1 AND cliente_jid = $2 AND status = 'aberto'
       FOR UPDATE`,
      [p.grupoId, p.remetenteJid],
    );

    if (chamado && p.criadoEm.getTime() - chamado.ultima_msg_em.getTime() > GAP_MS) {
      await fecharChamado(q, chamado);
      chamado = null;
    }

    if (!chamado) {
      // ON CONFLICT DO NOTHING: mesma corrida possível de duas mensagens do
      // mesmo cliente chegando quase juntas (ver comentário equivalente na
      // versão anterior) — índice único agora é (grupo_id, cliente_jid).
      chamado = await q1<ChamadoRow>(
        `INSERT INTO whatsapp_grupos_chamados
           (empresa_id, grupo_id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
            iniciado_em, ultima_msg_em, aguardando_desde)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6)
         ON CONFLICT (grupo_id, cliente_jid) WHERE status = 'aberto' DO NOTHING
         RETURNING ${CHAMADO_FIELDS}`,
        [p.empresaId, p.grupoId, p.remetenteJid, p.remetenteNome, p.criadoEm, p.criadoEm],
      );
      if (!chamado) {
        chamado = await q1<ChamadoRow>(
          `SELECT ${CHAMADO_FIELDS} FROM whatsapp_grupos_chamados
           WHERE grupo_id = $1 AND cliente_jid = $2 AND status = 'aberto'
           FOR UPDATE`,
          [p.grupoId, p.remetenteJid],
        );
      }
    }
    if (!chamado) throw new Error("Falha ao criar/recuperar chamado do cliente");

    const sets: string[] = ["ultima_msg_em = $2", "total_msgs_cliente = total_msgs_cliente + 1"];
    const vals: unknown[] = [chamado.id, p.criadoEm];
    let idx = 3;

    if (!chamado.aguardando_desde) {
      sets.push(`aguardando_desde = $${idx++}`);
      vals.push(p.criadoEm);
    }
    if (chamado.acesso_remoto_pendente) {
      sets.push(`acesso_remoto_entregue_em = $${idx++}`, "acesso_remoto_pendente = FALSE");
      vals.push(p.criadoEm);
    }
    if (!chamado.cliente_mencionou_suporte && p.conteudo && mencionaOperador(p.conteudo, p.operadoresJids)) {
      sets.push("cliente_mencionou_suporte = TRUE");
    }

    await q(`UPDATE whatsapp_grupos_chamados SET ${sets.join(", ")} WHERE id = $1`, vals);

    let assuntosParaClassificarSemantica: string | null = null;
    if (p.conteudo) {
      const labels = classificarPorKeyword(p.conteudo);
      for (const label of labels) {
        await q(
          `INSERT INTO whatsapp_chamados_assuntos (chamado_id, assunto, origem)
           VALUES ($1, $2, 'keyword')
           ON CONFLICT (chamado_id, assunto) DO NOTHING`,
          [chamado.id, label],
        );
      }
      // Nenhuma keyword bateu — tenta IA generativa depois (fora da transação,
      // pois chama API externa). Só vale a pena se o chamado AINDA não tem
      // nenhum assunto registrado: senão toda mensagem seguinte sem keyword
      // ("ok", "obrigado") dispara uma chamada de IA à toa, consumindo a cota
      // diária compartilhada com as outras features de IA da empresa.
      if (labels.length === 0) {
        const jaClassificado = await q1<{ existe: true }>(
          `SELECT TRUE AS existe FROM whatsapp_chamados_assuntos WHERE chamado_id = $1 LIMIT 1`,
          [chamado.id],
        );
        if (!jaClassificado) assuntosParaClassificarSemantica = p.conteudo;
      }
    }

    return { chamadoId: chamado.id, assuntosParaClassificarSemantica };
  }

  // MENSAGEM DE OPERADOR: decide a qual chamado aberto deste grupo ela
  // pertence (pode haver vários, um por cliente — ver v1.18). Sem nenhum
  // chamado aberto no grupo: mensagem proativa do suporte (aviso, agendamento
  // etc.), sem cliente esperando — não gera nem atualiza chamado nenhum.
  const abertos = await q<ChamadoRow>(
    `SELECT ${CHAMADO_FIELDS} FROM whatsapp_grupos_chamados
     WHERE grupo_id = $1 AND status = 'aberto'
     FOR UPDATE`,
    [p.grupoId],
  );
  if (abertos.length === 0) return { chamadoId: null, assuntosParaClassificarSemantica: null };

  const chamado = escolherChamadoAlvo(abertos, p.conteudo ?? "");
  if (!chamado) return { chamadoId: null, assuntosParaClassificarSemantica: null };

  const sets: string[] = [
    "ultima_msg_em = $2",
    "total_msgs_operador = total_msgs_operador + 1",
    "aguardando_desde = NULL",
  ];
  const vals: unknown[] = [chamado.id, p.criadoEm];
  let idx = 3;

  if (!chamado.operador_assumiu_id && p.operadorId) {
    sets.push(`operador_assumiu_id = $${idx++}`, "resolvido = TRUE");
    vals.push(p.operadorId);
    if (chamado.cliente_primeira_msg_em) {
      const seg = Math.round(
        (p.criadoEm.getTime() - chamado.cliente_primeira_msg_em.getTime()) / 1000,
      );
      sets.push(`primeira_resposta_seg = $${idx++}`);
      vals.push(Math.max(seg, 0));
    }
  }
  if (p.conteudo && ASK_ACCESS_RE.test(p.conteudo)) {
    sets.push("acesso_remoto_solicitado = TRUE", "acesso_remoto_pendente = TRUE");
  }

  await q(`UPDATE whatsapp_grupos_chamados SET ${sets.join(", ")} WHERE id = $1`, vals);

  return { chamadoId: chamado.id, assuntosParaClassificarSemantica: null };
}

/**
 * Classificação por IA generativa (fallback quando a keyword não bateu).
 * Roda FORA da transação do webhook — é fire-and-forget, não deve atrasar
 * a resposta do WhatsApp. Substituiu a comparação por similaridade de
 * embedding em 2026-12-08 (não discriminava bem frases curtas em
 * português — ver memória "project-metricas-atendimento-whatsapp").
 */
export async function classificarAssuntoPorIA(
  chamadoId: string,
  empresaId: string,
  texto: string,
): Promise<void> {
  try {
    const { assuntos, confianca } = await classificarAssuntoWhatsApp(texto, empresaId);
    for (const assunto of assuntos) {
      await query(
        `INSERT INTO whatsapp_chamados_assuntos (chamado_id, assunto, origem, score)
         VALUES ($1, $2, 'ia', $3)
         ON CONFLICT (chamado_id, assunto) DO NOTHING`,
        [chamadoId, assunto, confianca],
      );
    }
  } catch (err) {
    console.warn("[chamados-atendimento] falha na classificação por IA:", err);
  }
}

/**
 * Fecha chamados que ficaram inativos por mais de 60min (ninguém mandou
 * mensagem nova pra disparar o fechamento incremental). Chamado pelo cron
 * — ver app/api/cron/fechar-chamados-whatsapp/route.ts. Agnóstico a quantos
 * chamados em aberto existem por grupo — processa cada linha individualmente.
 */
export async function fecharChamadosInativos(): Promise<number> {
  const inativos = await query<ChamadoRow & { id: string }>(
    `SELECT ${CHAMADO_FIELDS} FROM whatsapp_grupos_chamados
     WHERE status = 'aberto' AND ultima_msg_em < NOW() - INTERVAL '60 minutes'`,
  );

  for (const chamado of inativos) {
    const fimEfetivo = chamado.acesso_remoto_entregue_em ?? chamado.ultima_msg_em;
    const duracaoSeg = Math.round(
      (fimEfetivo.getTime() - chamado.iniciado_em.getTime()) / 1000,
    );
    await query(
      `UPDATE whatsapp_grupos_chamados
       SET status = 'encerrado', finalizado_em = $2, duracao_seg = $3
       WHERE id = $1`,
      [chamado.id, chamado.ultima_msg_em, Math.max(duracaoSeg, 0)],
    );
  }
  return inativos.length;
}
