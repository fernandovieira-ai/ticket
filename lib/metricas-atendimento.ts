import { query } from "@/lib/db";

// ============================================================
// MÉTRICAS DE ATENDIMENTO WHATSAPP (grupos de suporte)
//
// Porta para a base as regras validadas com o usuário a partir do
// protótipo em arquivo .txt (ver memória "project-metricas-atendimento-whatsapp"):
// chamado = sessão de 60min sem resposta de suporte, assumiu = 1ª resposta,
// resolvido = todo chamado assumido, duração até o acesso remoto, etc.
// ============================================================

export const GAP_MS = 60 * 60 * 1000; // 60 minutos — pausa maior encerra o chamado

// suporte pedindo acesso remoto (TeamViewer/AnyDesk/acesso ao servidor etc.)
// Exportado para reuso em lib/chamados-atendimento.ts (manutenção incremental).
export const ASK_ACCESS_RE =
  /envia.*acesso|passa.*acesso|manda.*acesso|me passa.*acesso|acesso (do|no|por favor)|passa (o )?team|passa (o )?any|teamviewer|anydesk/i;

export const KEYWORDS: Record<string, RegExp> = {
  // "fisca(l|is)" cobre o plural ("notas fiscais"), que a regex antiga (só "fiscal") perdia.
  "Nota Fiscal / NF-e": /\bnota(s)? fisca(l|is)|nf-?e\b|chave de acesso|rejei[çc][aã]o/i,
  // "turno" cobre o vocabulário de posto de combustível ("virar o turno", "fechamento do turno"),
  // sinônimo de fechamento de caixa que a regex antiga (só "caixa") não reconhecia.
  "Caixa / Fechamento": /fechar? (o )?(caixa|turno)|fechamento (de|do) (caixa|turno)|vir(a|ar|ou) o (caixa|turno)|integra(r|ção|çao)? (o )?(cx|caixa)/i,
  "Preço / Negociação": /pre[çc]o|negocia[çc][aã]o|tabela de pre/i,
  "Cupom Fiscal": /cupom/i,
  "TEF / Cartão": /\btef\b|cart[aã]o|maquininha|cielo|rede\b|pinpad/i,
  "Sistema travado / erro": /trav(ou|ado)|erro|n[aã]o abre|n[aã]o est[aá] abrindo|caiu/i,
  "Cadastro de item/produto": /cadastr(ar|o) .*(item|produto)|cadastro do item/i,
  "Acesso remoto (TeamViewer/AnyDesk)": /teamviewer|anydesk|acesso\b/i,
  // Nova: reclamação pura de impressora (porta USB, não imprime cupom/nota/fechamento).
  "Impressora": /impressor|n[aã]o[\s\S]*imprim|sem imprimir|parou de imprimir/i,
  // Nova: vocabulário de conciliação de caixa de posto de combustível ("bomba" é sinônimo de "bico").
  "Conferência de caixa / Combustível": /diferen[çc]a[\s\S]*caixa|encerrante|abastecimento|\bbico\b|\bbomba(s)?\b/i,
  // Nova: queda de internet/wifi impedindo o sistema de funcionar (recorrente, categoria própria).
  "Internet / Conexão": /\bwifi\b|internet|conex[aã]o|conect(a|ar|ei|ou)/i,
};

export interface MsgRow {
  grupo_id: string;
  remetente_jid: string;
  remetente_nome: string | null;
  conteudo: string | null;
  criado_em: Date;
}

export interface Session {
  start: Date;
  end: Date;
  msgs: MsgRow[];
}

interface AgentState {
  nome: string;
  assumiu: number;
  resolveu: number;
  mensagens: number;
  respTimesMs: number[];
  durationsMs: number[];
}

export interface AtendenteMetrica {
  usuario_id: string;
  nome: string;
  assumiu: number;
  resolveu: number;
  pctResolveu: number;
  mensagens: number;
  primeiraRespMedia: number; // min
  duracaoMedia: number; // min
}

export interface ClienteMetrica {
  numero: string;
  nome: string | null;
  grupos: string[]; // grupo(s) onde esse número abriu chamado (no consolidado pode ser mais de 1)
  chamados: number;
  respMediaMin: number | null;
  respMedianaMin: number | null;
}

export interface AssuntoMetrica {
  label: string;
  c: number;
}

export interface RelatorioAtendimento {
  grupos: Array<{ id: string; nome: string }>;
  periodo: { inicio: string; fim: string };
  totalChamados: number;
  totalResolvidos: number;
  semSuporte: number;
  truncadosPorAcesso: number;
  pctResolvidos: number;
  primeiraRespMediaMin: number;
  duracaoMediaMin: number;
  atendentes: AtendenteMetrica[];
  clientesTop: ClienteMetrica[];
  assuntos: AssuntoMetrica[];
}

function avg(arr: number[]): number {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}
function toMin(ms: number): number {
  return Math.round(ms / 60000);
}
export function jidKey(jid: string): string {
  return jid.split("@")[0];
}

/**
 * Busca o mapa jid(sem domínio) → operador, para identificar quem é suporte.
 * Exportado para reuso em scripts/backfill-chamados-whatsapp.ts.
 */
export async function buscarOperadoresPorJid(
  empresaId: string,
): Promise<Map<string, { id: string; nome: string }>> {
  const rows = await query<{ id: string; nome: string; whatsapp_jid: string }>(
    `SELECT id, nome, whatsapp_jid
     FROM usuarios
     WHERE empresa_id   = $1
       AND ativo        = TRUE
       AND whatsapp_jid IS NOT NULL
       AND perfil IN ('operador', 'supervisor', 'admin')`,
    [empresaId],
  );
  const mapa = new Map<string, { id: string; nome: string }>();
  for (const r of rows) {
    mapa.set(jidKey(r.whatsapp_jid), { id: r.id, nome: r.nome });
  }
  return mapa;
}

/**
 * Monta as sessões (chamados) de um grupo a partir das mensagens em ordem
 * cronológica. Exportado para reuso em scripts/backfill-chamados-whatsapp.ts.
 */
export function montarSessoes(msgs: MsgRow[]): Session[] {
  const sessions: Session[] = [];
  let cur: Session | null = null;
  for (const m of msgs) {
    if (!cur) {
      cur = { start: m.criado_em, end: m.criado_em, msgs: [m] };
    } else if (m.criado_em.getTime() - cur.end.getTime() > GAP_MS) {
      sessions.push(cur);
      cur = { start: m.criado_em, end: m.criado_em, msgs: [m] };
    } else {
      cur.end = m.criado_em;
      cur.msgs.push(m);
    }
  }
  if (cur) sessions.push(cur);
  return sessions;
}

/**
 * Calcula o relatório de atendimento para um conjunto de grupos (um grupo só,
 * ou vários somados num resumo consolidado — mesmo atendente/mesmo cliente em
 * grupos diferentes soma automaticamente).
 */
export async function calcularRelatorioAtendimento(params: {
  empresaId: string;
  grupos: Array<{ id: string; nome: string }>;
  periodoInicio: Date;
  periodoFim: Date;
}): Promise<RelatorioAtendimento> {
  const { empresaId, grupos, periodoInicio, periodoFim } = params;

  const operadores = await buscarOperadoresPorJid(empresaId);
  const isSuporte = (jid: string) => operadores.has(jidKey(jid));

  // Busca com margem de 2h antes do início do período, pra não cortar no meio
  // uma sessão que já estava em andamento (replica o comportamento do protótipo,
  // que processava o histórico completo e só filtrava sessões pelo início).
  const margemInicio = new Date(periodoInicio.getTime() - 2 * 60 * 60 * 1000);

  const agentStats = new Map<string, AgentState>();
  const keywordCount: Record<string, number> = {};
  Object.keys(KEYWORDS).forEach((k) => (keywordCount[k] = 0));
  const clientCounts = new Map<string, { nome: string | null; total: number; grupos: Set<string> }>();
  const clientRespTimes = new Map<string, number[]>();

  let totalChamados = 0;
  let semSuporte = 0;
  let truncadosPorAcesso = 0;
  const totalDurationsMs: number[] = [];
  const totalRespTimesMs: number[] = [];

  // 1 query pra todos os grupos (em vez de 1 por grupo) — com muitos grupos monitorados
  // (ex.: 197), o round-trip de rede por grupo é o que tornava o relatório lento (~5s).
  const idsGrupos = grupos.map((g) => g.id);
  const todasMsgs = idsGrupos.length
    ? await query<MsgRow>(
        `SELECT grupo_id, remetente_jid, remetente_nome, conteudo, criado_em
         FROM whatsapp_grupos_mensagens
         WHERE grupo_id = ANY($1::uuid[])
           AND criado_em >= $2
           AND criado_em <= $3
         ORDER BY criado_em ASC`,
        [idsGrupos, margemInicio, periodoFim],
      )
    : [];
  const msgsPorGrupo = new Map<string, MsgRow[]>();
  for (const m of todasMsgs) {
    const lista = msgsPorGrupo.get(m.grupo_id) ?? [];
    lista.push(m);
    msgsPorGrupo.set(m.grupo_id, lista);
  }

  for (const grupo of grupos) {
    const msgs = msgsPorGrupo.get(grupo.id) ?? [];
    const sessions = montarSessoes(msgs);
    const periodSessions = sessions.filter(
      (s) => s.start >= periodoInicio && s.start <= periodoFim,
    );
    totalChamados += periodSessions.length;

    for (const s of periodSessions) {
      const clientesDaSessao = new Set(
        s.msgs.filter((m) => !isSuporte(m.remetente_jid)).map((m) => m.remetente_jid),
      );
      clientesDaSessao.forEach((jid) => {
        const numero = jidKey(jid);
        const msgCliente = s.msgs.find((m) => m.remetente_jid === jid);
        const atual = clientCounts.get(numero) ?? { nome: msgCliente?.remetente_nome ?? null, total: 0, grupos: new Set<string>() };
        atual.total += 1;
        atual.grupos.add(grupo.nome);
        clientCounts.set(numero, atual);
      });

      // Tempo de resposta do cliente após mensagem de suporte, dentro do chamado
      for (let i = 1; i < s.msgs.length; i++) {
        const prev = s.msgs[i - 1];
        const now = s.msgs[i];
        if (isSuporte(prev.remetente_jid) && !isSuporte(now.remetente_jid)) {
          const gap = now.criado_em.getTime() - prev.criado_em.getTime();
          const numero = jidKey(now.remetente_jid);
          const lista = clientRespTimes.get(numero) ?? [];
          lista.push(gap);
          clientRespTimes.set(numero, lista);
        }
      }

      const firstClientMsg = s.msgs.find((m) => !isSuporte(m.remetente_jid));
      const firstSupportMsg = s.msgs.find(
        (m) => isSuporte(m.remetente_jid) && (!firstClientMsg || m.criado_em >= firstClientMsg.criado_em),
      );
      const hasSupport = s.msgs.some((m) => isSuporte(m.remetente_jid));
      if (!hasSupport) semSuporte++;

      // Duração: até o cliente enviar o acesso remoto, se o suporte pediu
      let accessDeliveredAt: Date | null = null;
      for (let i = 0; i < s.msgs.length; i++) {
        const m = s.msgs[i];
        if (isSuporte(m.remetente_jid) && ASK_ACCESS_RE.test(m.conteudo ?? "")) {
          for (let j = i + 1; j < s.msgs.length; j++) {
            const nxt = s.msgs[j];
            if (!isSuporte(nxt.remetente_jid)) {
              accessDeliveredAt = nxt.criado_em;
              break;
            }
          }
        }
      }
      if (accessDeliveredAt !== null && accessDeliveredAt.getTime() < s.end.getTime()) {
        truncadosPorAcesso++;
      }
      const duration =
        (accessDeliveredAt !== null ? accessDeliveredAt : s.end).getTime() - s.start.getTime();
      totalDurationsMs.push(duration);

      if (firstSupportMsg) {
        const op = operadores.get(jidKey(firstSupportMsg.remetente_jid))!;
        const stats =
          agentStats.get(op.id) ??
          { nome: op.nome, assumiu: 0, resolveu: 0, mensagens: 0, respTimesMs: [], durationsMs: [] };
        stats.assumiu++;
        stats.durationsMs.push(duration);
        // Todo chamado assumido é considerado resolvido por quem assumiu
        stats.resolveu++;
        if (firstClientMsg) {
          const rt = firstSupportMsg.criado_em.getTime() - firstClientMsg.criado_em.getTime();
          stats.respTimesMs.push(rt);
          totalRespTimesMs.push(rt);
        }
        agentStats.set(op.id, stats);
      }

      // Mensagens de cada operador presente na sessão
      const operadoresNaSessao = new Set(
        s.msgs.filter((m) => isSuporte(m.remetente_jid)).map((m) => jidKey(m.remetente_jid)),
      );
      operadoresNaSessao.forEach((jid) => {
        const op = operadores.get(jid)!;
        const stats =
          agentStats.get(op.id) ??
          { nome: op.nome, assumiu: 0, resolveu: 0, mensagens: 0, respTimesMs: [], durationsMs: [] };
        stats.mensagens += s.msgs.filter((m) => jidKey(m.remetente_jid) === jid).length;
        agentStats.set(op.id, stats);
      });

      const allClientText = s.msgs
        .filter((m) => !isSuporte(m.remetente_jid))
        .map((m) => m.conteudo ?? "")
        .join(" \n ");
      Object.entries(KEYWORDS).forEach(([label, re]) => {
        if (re.test(allClientText)) keywordCount[label]++;
      });
    }
  }

  const totalResolvidos = totalChamados; // todo chamado assumido conta como resolvido

  const atendentes: AtendenteMetrica[] = Array.from(agentStats.entries())
    .filter(([, st]) => st.assumiu > 0)
    .map(([id, st]) => ({
      usuario_id: id,
      nome: st.nome,
      assumiu: st.assumiu,
      resolveu: st.resolveu,
      pctResolveu: st.assumiu ? Math.round((st.resolveu / st.assumiu) * 100) : 0,
      mensagens: st.mensagens,
      primeiraRespMedia: Math.round(avg(st.respTimesMs) / 60000),
      duracaoMedia: toMin(avg(st.durationsMs)),
    }))
    .sort((a, b) => b.assumiu - a.assumiu);

  const clientesTop: ClienteMetrica[] = Array.from(clientCounts.entries())
    .sort((a, b) => b[1].total - a[1].total)
    .map(([numero, info]) => {
      const times = clientRespTimes.get(numero);
      let respMediaMin: number | null = null;
      let respMedianaMin: number | null = null;
      if (times && times.length) {
        respMediaMin = Math.round(avg(times) / 60000);
        const sorted = [...times].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        const medianMs = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        respMedianaMin = Math.round(medianMs / 60000);
      }
      return {
        numero,
        nome: info.nome,
        grupos: Array.from(info.grupos),
        chamados: info.total,
        respMediaMin,
        respMedianaMin,
      };
    });

  const assuntos: AssuntoMetrica[] = Object.entries(keywordCount)
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([label, c]) => ({ label, c }));

  return {
    grupos: grupos.map((g) => ({ id: g.id, nome: g.nome })),
    periodo: {
      inicio: periodoInicio.toISOString(),
      fim: periodoFim.toISOString(),
    },
    totalChamados,
    totalResolvidos,
    semSuporte,
    truncadosPorAcesso,
    pctResolvidos: totalChamados ? Math.round((totalResolvidos / totalChamados) * 100) : 0,
    primeiraRespMediaMin: Math.round(avg(totalRespTimesMs) / 60000),
    duracaoMediaMin: toMin(avg(totalDurationsMs)),
    atendentes,
    clientesTop,
    assuntos,
  };
}
