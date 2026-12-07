import { NextRequest, NextResponse } from "next/server";
import { fecharChamadosInativos } from "@/lib/chamados-atendimento";

export const dynamic = "force-dynamic";

/**
 * GET /api/cron/fechar-chamados-whatsapp
 *
 * Fecha chamados que ficaram "abertos" sem nenhuma mensagem nova por mais
 * de 60min — necessário porque o fechamento incremental (no webhook) só
 * acontece quando chega a PRÓXIMA mensagem do grupo; se o grupo ficar
 * quieto, o último chamado nunca seria encerrado sem este job.
 *
 * Disparado pelo scheduler (Railway Cron, Vercel Cron, etc.) a cada 10-15
 * minutos, igual ao /api/cron/monitorar-grupos.
 *
 * Proteção por header: x-cron-secret deve bater com CRON_SECRET no .env
 */
export async function GET(req: NextRequest) {
  const secret = req.headers.get("x-cron-secret");
  if (!secret || secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  }

  try {
    const fechados = await fecharChamadosInativos();
    return NextResponse.json({
      ok: true,
      executado_em: new Date().toISOString(),
      chamados_fechados: fechados,
    });
  } catch (err) {
    console.error("[Cron] Falha ao fechar chamados inativos:", err);
    return NextResponse.json(
      { error: "Falha interna", detalhe: String(err) },
      { status: 500 },
    );
  }
}
