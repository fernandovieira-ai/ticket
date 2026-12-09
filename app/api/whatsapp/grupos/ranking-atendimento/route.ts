import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { query } from "@/lib/db";

// GET /api/whatsapp/grupos/ranking-atendimento?desde=ISO&ate=ISO
//
// Ranking de grupos por volume e tipo de atendimento — lê direto de
// whatsapp_grupos_chamados / whatsapp_chamados_assuntos (persistidas
// incrementalmente pelo webhook, ver lib/chamados-atendimento.ts), não
// recalcula nada a partir das mensagens cruas.
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session)
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const ate = sp.get("ate") ? new Date(sp.get("ate")!) : new Date();
  const desde = sp.get("desde")
    ? new Date(sp.get("desde")!)
    : new Date(ate.getTime() - 30 * 24 * 60 * 60 * 1000);

  if (isNaN(desde.getTime()) || isNaN(ate.getTime()))
    return NextResponse.json({ error: "Datas inválidas" }, { status: 400 });

  const [grupos, assuntosPorGrupo] = await Promise.all([
    query<{
      grupo_id: string;
      grupo_nome: string;
      total_chamados: number;
      resolvidos: number;
      sem_classificacao: number;
      primeira_resposta_media_min: number | null;
      duracao_media_min: number | null;
    }>(
      `SELECT
         g.id                                                        AS grupo_id,
         g.nome                                                      AS grupo_nome,
         COUNT(c.id)::int                                             AS total_chamados,
         COUNT(c.id) FILTER (WHERE c.resolvido)::int                  AS resolvidos,
         COUNT(c.id) FILTER (
           WHERE NOT EXISTS (
             SELECT 1 FROM whatsapp_chamados_assuntos a WHERE a.chamado_id = c.id
           )
         )::int                                                       AS sem_classificacao,
         ROUND(AVG(c.primeira_resposta_seg) / 60.0, 1)::float          AS primeira_resposta_media_min,
         ROUND(AVG(c.duracao_seg) / 60.0, 1)::float                    AS duracao_media_min
       FROM whatsapp_grupos g
       JOIN whatsapp_grupos_chamados c ON c.grupo_id = g.id
       WHERE g.empresa_id = $1
         AND c.iniciado_em >= $2
         AND c.iniciado_em <= $3
         -- Exclui conversa sem nenhuma participacao do suporte E sem o cliente
         -- mencionar um operador (nao enderecada a DigitalRF: ex. TI do
         -- proprio cliente ajudando um colega no mesmo grupo monitorado).
         AND (c.resolvido OR c.cliente_mencionou_suporte)
       GROUP BY g.id, g.nome
       ORDER BY total_chamados DESC
       LIMIT 30`,
      [session.empresaId, desde, ate],
    ),
    query<{ grupo_id: string; assunto: string; total: number }>(
      `SELECT c.grupo_id, a.assunto, COUNT(*)::int AS total
       FROM whatsapp_chamados_assuntos a
       JOIN whatsapp_grupos_chamados c ON c.id = a.chamado_id
       JOIN whatsapp_grupos g ON g.id = c.grupo_id
       WHERE g.empresa_id = $1
         AND c.iniciado_em >= $2
         AND c.iniciado_em <= $3
         AND (c.resolvido OR c.cliente_mencionou_suporte)
       GROUP BY c.grupo_id, a.assunto`,
      [session.empresaId, desde, ate],
    ),
  ]);

  const assuntosMap = new Map<string, Array<{ assunto: string; total: number }>>();
  for (const row of assuntosPorGrupo) {
    const lista = assuntosMap.get(row.grupo_id) ?? [];
    lista.push({ assunto: row.assunto, total: row.total });
    assuntosMap.set(row.grupo_id, lista);
  }

  const resultado = grupos.map((g) => ({
    ...g,
    pct_resolvido: g.total_chamados ? Math.round((g.resolvidos / g.total_chamados) * 100) : 0,
    assuntos: (assuntosMap.get(g.grupo_id) ?? []).sort((a, b) => b.total - a.total),
  }));

  const res = NextResponse.json({
    periodo: { desde: desde.toISOString(), ate: ate.toISOString() },
    grupos: resultado,
  });
  res.headers.set("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
  return res;
}
