import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { query, queryOne } from "@/lib/db";
import { getSession } from "@/lib/auth";
import type { WhatsappContato } from "@/types";

const createSchema = z.object({
  numero: z.string().min(8).max(20).regex(/^\d+$/, "Apenas dígitos"),
  nome: z.string().max(150).optional().nullable(),
  id_departamentos: z.string().uuid().nullable().optional(),
  usuarios_id: z.string().uuid().nullable().optional(),
});

// GET /api/empresas/[id]/whatsapp-contatos
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    if (!session)
      return NextResponse.json({ error: "Não autenticado" }, { status: 401 });
    if (session.perfil !== "admin")
      return NextResponse.json({ error: "Sem permissão" }, { status: 403 });

    const { id } = await params;

    // usuarios_id IS NOT NULL: só os contatos cadastrados explicitamente aqui
    // (sempre vinculados a um usuário). Exclui os registros "pelados" que
    // app/api/whatsapp/send e o webhook criam automaticamente em
    // whatsapp_contatos só pra linkar o histórico de mensagens — esses não
    // são "suporte da empresa" e não devem aparecer nem receber notificação
    // de novo chamado (ver lib/whatsapp.ts notificarWhatsappNovoTicket).
    const contatos = await query<WhatsappContato>(
      `SELECT * FROM whatsapp_contatos
       WHERE empresa_id = $1 AND usuarios_id IS NOT NULL
       ORDER BY criado_em ASC`,
      [id],
    );

    return NextResponse.json(contatos);
  } catch (err) {
    console.error("[GET /api/empresas/[id]/whatsapp-contatos]", err);
    const msg = err instanceof Error ? err.message : "Erro interno";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// POST /api/empresas/[id]/whatsapp-contatos
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    if (!session)
      return NextResponse.json({ error: "Não autenticado" }, { status: 401 });
    if (session.perfil !== "admin")
      return NextResponse.json({ error: "Sem permissão" }, { status: 403 });

    const { id } = await params;

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Body inválido" }, { status: 400 });
    }

    const parsed = createSchema.safeParse(body);
    if (!parsed.success)
      return NextResponse.json(
        { error: "Dados inválidos", detalhes: parsed.error.flatten() },
        { status: 400 },
      );

    const { numero, nome, id_departamentos, usuarios_id } = parsed.data;

    // ON CONFLICT ... WHERE usuarios_id IS NULL: se o número já tiver uma
    // linha "pelada" em whatsapp_contatos (criada sem querer por
    // app/api/whatsapp/send ou pelo webhook, só pra linkar histórico de
    // mensagem — ver GET acima), esse INSERT "assume" ela como contato de
    // suporte de verdade em vez de travar com duplicidade. Só bloqueia (23505)
    // quando o número JÁ é um contato de suporte cadastrado por aqui.
    const contato = await queryOne<WhatsappContato>(
      `INSERT INTO whatsapp_contatos (empresa_id, numero, nome, id_departamentos, usuarios_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (empresa_id, numero) DO UPDATE SET
         nome              = EXCLUDED.nome,
         id_departamentos  = EXCLUDED.id_departamentos,
         usuarios_id       = EXCLUDED.usuarios_id
       WHERE whatsapp_contatos.usuarios_id IS NULL
       RETURNING *`,
      [id, numero, nome ?? null, id_departamentos ?? null, usuarios_id ?? null],
    );

    if (!contato) {
      return NextResponse.json(
        { error: "Número já cadastrado para esta empresa" },
        { status: 409 },
      );
    }

    return NextResponse.json(contato, { status: 201 });
  } catch (err: unknown) {
    console.error("[POST /api/empresas/[id]/whatsapp-contatos]", err);
    const msg = err instanceof Error ? err.message : "Erro interno";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
