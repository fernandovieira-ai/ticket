import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";

type Params = { params: Promise<{ id: string }> };

// POST /api/whatsapp/instancias/[id]/settings
// Não suportado: essas opções (rejectCall, groupsIgnore, etc.) são específicas
// da Evolution API e não têm equivalente no WPPConnect-Server, que é o backend
// atual. Rota mantida apenas para não quebrar chamadas antigas; não é usada
// pela tela de Configurações > WhatsApp.
export async function POST(_req: NextRequest, { params }: Params) {
  await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  if (!["admin", "supervisor"].includes(session.perfil))
    return NextResponse.json({ error: "Sem permissão" }, { status: 403 });

  return NextResponse.json(
    { error: "Configurações de sessão não são suportadas no backend atual (WPPConnect-Server)." },
    { status: 501 }
  );
}
