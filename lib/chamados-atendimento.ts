import type { PoolClient } from "pg";
import { query } from "@/lib/db";
import { gerarEmbedding } from "@/lib/ia";
import { KEYWORDS, ASK_ACCESS_RE } from "@/lib/metricas-atendimento";

// ============================================================
// CHAMADOS DE ATENDIMENTO — manutenção incremental
//
// Mantém whatsapp_grupos_chamados sempre atualizado a cada mensagem nova
// (chamado no webhook, dentro da mesma transação da mensagem), em vez de
// recalcular tudo "ao vivo" a partir do histórico de mensagens.
//
// Regras replicadas de lib/metricas-atendimento.ts / memória
// "project-metricas-atendimento-whatsapp": chamado = sessão de 60min,
// assumiu = resolvido (100%), duração até acesso remoto entregue.
// ============================================================

const GAP_MS = 60 * 60 * 1000;
const SIMILARIDADE_MINIMA = 0.82;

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
}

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
 * Registra uma mensagem no chamado em andamento do grupo (cria/estende/fecha
 * conforme o gap de 60min), dentro da MESMA transação da inserção da
 * mensagem no webhook. Retorna o id do chamado atualizado/criado.
 */
export async function registrarMensagemEmChamado(
  p: RegistrarMensagemParams,
): Promise<{ chamadoId: string; assuntosParaClassificarSemantica: string | null }> {
  const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    p.client.query(sql, params).then((r) => r.rows as T[]);
  const q1 = async <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    (await q<T>(sql, params))[0] ?? null;

  // Lock do chamado aberto do grupo (no máximo 1 por vez) — evita corrida
  // entre mensagens quase simultâneas do mesmo grupo.
  let chamado = await q1<ChamadoRow>(
    `SELECT id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
            operador_assumiu_id, iniciado_em, ultima_msg_em, acesso_remoto_pendente,
            acesso_remoto_entregue_em
     FROM whatsapp_grupos_chamados
     WHERE grupo_id = $1 AND status = 'aberto'
     FOR UPDATE`,
    [p.grupoId],
  );

  if (chamado && p.criadoEm.getTime() - chamado.ultima_msg_em.getTime() > GAP_MS) {
    await fecharChamado(q, chamado);
    chamado = null;
  }

  if (!chamado) {
    // ON CONFLICT DO NOTHING (em vez de INSERT puro): se duas mensagens do
    // mesmo grupo chegarem quase juntas (comum numa rajada/backlog) e as duas
    // virem "sem chamado aberto" na SELECT acima, a 2ª bateria no índice único
    // idx_wp_chamados_aberto_unico — sem ON CONFLICT isso lançaria erro e
    // dava ROLLBACK na transação inteira, perdendo a MENSAGEM junto, não só
    // o chamado. Com DO NOTHING, a perdedora simplesmente recupera a linha
    // que a outra transação já criou (FOR UPDATE espera o commit dela).
    chamado = await q1<ChamadoRow>(
      `INSERT INTO whatsapp_grupos_chamados (empresa_id, grupo_id, iniciado_em, ultima_msg_em)
       VALUES ($1, $2, $3, $3)
       ON CONFLICT (grupo_id) WHERE status = 'aberto' DO NOTHING
       RETURNING id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
                 operador_assumiu_id, iniciado_em, ultima_msg_em, acesso_remoto_pendente,
                 acesso_remoto_entregue_em`,
      [p.empresaId, p.grupoId, p.criadoEm],
    );
    if (!chamado) {
      chamado = await q1<ChamadoRow>(
        `SELECT id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
                operador_assumiu_id, iniciado_em, ultima_msg_em, acesso_remoto_pendente,
                acesso_remoto_entregue_em
         FROM whatsapp_grupos_chamados
         WHERE grupo_id = $1 AND status = 'aberto'
         FOR UPDATE`,
        [p.grupoId],
      );
    }
  }
  if (!chamado) throw new Error("Falha ao criar/recuperar chamado");

  const sets: string[] = ["ultima_msg_em = $2"];
  const vals: unknown[] = [chamado.id, p.criadoEm];
  let idx = 3;

  if (p.isOperador) {
    sets.push("total_msgs_operador = total_msgs_operador + 1");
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
  } else {
    sets.push("total_msgs_cliente = total_msgs_cliente + 1");
    if (!chamado.cliente_primeira_msg_em) {
      sets.push(
        `cliente_jid = $${idx++}`,
        `cliente_nome = $${idx++}`,
        `cliente_primeira_msg_em = $${idx++}`,
      );
      vals.push(p.remetenteJid, p.remetenteNome, p.criadoEm);
    }
    if (chamado.acesso_remoto_pendente) {
      sets.push(`acesso_remoto_entregue_em = $${idx++}`, "acesso_remoto_pendente = FALSE");
      vals.push(p.criadoEm);
    }
  }

  await q(`UPDATE whatsapp_grupos_chamados SET ${sets.join(", ")} WHERE id = $1`, vals);

  // Classificação por assunto só faz sentido pra mensagem de cliente
  // (o protótipo classifica pelo texto do cliente, não do suporte).
  let assuntosParaClassificarSemantica: string | null = null;
  if (!p.isOperador && p.conteudo) {
    const labels = classificarPorKeyword(p.conteudo);
    for (const label of labels) {
      await q(
        `INSERT INTO whatsapp_chamados_assuntos (chamado_id, assunto, origem)
         VALUES ($1, $2, 'keyword')
         ON CONFLICT (chamado_id, assunto) DO NOTHING`,
        [chamado.id, label],
      );
    }
    // Nenhuma keyword bateu — tenta semântica depois (fora da transação,
    // pois chama API externa de embedding).
    if (labels.length === 0) assuntosParaClassificarSemantica = p.conteudo;
  }

  return { chamadoId: chamado.id, assuntosParaClassificarSemantica };
}

/**
 * Classificação semântica por similaridade (fallback quando a keyword não
 * bateu). Roda FORA da transação do webhook — é fire-and-forget, não deve
 * atrasar a resposta do WhatsApp.
 */
export async function classificarAssuntoSemantico(
  chamadoId: string,
  empresaId: string,
  texto: string,
): Promise<void> {
  try {
    const embedding = await gerarEmbedding(texto, empresaId);
    if (!embedding) return;

    const exemplos = await query<{ assunto: string; embedding: (number | string)[] }>(
      `SELECT assunto, embedding
       FROM whatsapp_assuntos_exemplos
       WHERE (empresa_id = $1 OR empresa_id IS NULL)
         AND ativo = TRUE
         AND embedding IS NOT NULL`,
      [empresaId],
    );
    if (exemplos.length === 0) return;

    let melhor: { assunto: string; score: number } | null = null;
    for (const ex of exemplos) {
      const emb = ex.embedding.map(Number);
      const score = cosseno(embedding, emb);
      if (!melhor || score > melhor.score) melhor = { assunto: ex.assunto, score };
    }
    if (!melhor || melhor.score < SIMILARIDADE_MINIMA) return;

    await query(
      `INSERT INTO whatsapp_chamados_assuntos (chamado_id, assunto, origem, score)
       VALUES ($1, $2, 'similaridade', $3)
       ON CONFLICT (chamado_id, assunto) DO NOTHING`,
      [chamadoId, melhor.assunto, melhor.score],
    );
  } catch (err) {
    console.warn("[chamados-atendimento] falha na classificação semântica:", err);
  }
}

function cosseno(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Fecha chamados que ficaram inativos por mais de 60min (ninguém mandou
 * mensagem nova pra disparar o fechamento incremental). Chamado pelo cron
 * — ver app/api/cron/fechar-chamados-whatsapp/route.ts.
 */
export async function fecharChamadosInativos(): Promise<number> {
  const inativos = await query<ChamadoRow & { id: string }>(
    `SELECT id, cliente_jid, cliente_nome, cliente_primeira_msg_em,
            operador_assumiu_id, iniciado_em, ultima_msg_em, acesso_remoto_pendente,
            acesso_remoto_entregue_em
     FROM whatsapp_grupos_chamados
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
