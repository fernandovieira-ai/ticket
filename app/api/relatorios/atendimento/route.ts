import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { query } from "@/lib/db";
import { calcularRelatorioAtendimento } from "@/lib/metricas-atendimento";

// GET /api/relatorios/atendimento?grupo_id=...&desde=ISO&ate=ISO
// Sem grupo_id: consolida todos os grupos monitorados da empresa.
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session)
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const grupoId = sp.get("grupo_id");
  const desde = sp.get("desde");
  const ate = sp.get("ate");

  const periodoFim = ate ? new Date(ate) : new Date();
  const periodoInicio = desde
    ? new Date(desde)
    : new Date(periodoFim.getTime() - 30 * 24 * 60 * 60 * 1000);

  if (isNaN(periodoInicio.getTime()) || isNaN(periodoFim.getTime()))
    return NextResponse.json({ error: "Datas inválidas" }, { status: 400 });

  const grupos = grupoId
    ? await query<{ id: string; nome: string }>(
        `SELECT id, nome FROM whatsapp_grupos WHERE id = $1 AND empresa_id = $2`,
        [grupoId, session.empresaId],
      )
    : await query<{ id: string; nome: string }>(
        `SELECT id, nome FROM whatsapp_grupos
         WHERE empresa_id = $1 AND monitorado = TRUE AND ativo = TRUE`,
        [session.empresaId],
      );

  if (grupos.length === 0)
    return NextResponse.json(
      { error: grupoId ? "Grupo não encontrado" : "Nenhum grupo monitorado" },
      { status: 404 },
    );

  const relatorio = await calcularRelatorioAtendimento({
    empresaId: session.empresaId,
    grupos,
    periodoInicio,
    periodoFim,
  });

  const res = NextResponse.json(relatorio);
  res.headers.set("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
  return res;
}
