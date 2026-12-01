import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { query, queryOne } from "@/lib/db";
import { getEvolutionConfig, generateWPPToken } from "@/lib/whatsapp";

interface EvolutionGroup {
  id: string;           // JID ex: 120363xxxxx@g.us
  subject: string;      // nome do grupo
  subjectOwner?: string;
  pictureUrl?: string;
  size?: number;        // total de membros
  desc?: string;
}

// POST /api/whatsapp/grupos/sincronizar
// Busca grupos via WPPConnect-Server (all-groups) e faz upsert em whatsapp_grupos.
// Essa conta tem ~465 grupos: a chamada ao WPPConnect pode levar 30s+, por isso
// o timeout é generoso (60s) em vez do padrão curto usado em outras chamadas.
// Body: { instancia_id: string }
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  if (!["admin", "supervisor"].includes(session.perfil))
    return NextResponse.json({ error: "Sem permissão" }, { status: 403 });

  const { instancia_id } = await req.json();
  if (!instancia_id)
    return NextResponse.json({ error: "instancia_id é obrigatório" }, { status: 400 });

  // Verifica que a instância pertence à empresa
  const instancia = await queryOne<{ id: string; nome_instancia: string; status: string }>(
    `SELECT id, nome_instancia, status FROM whatsapp_instancias
     WHERE id = $1 AND empresa_id = $2`,
    [instancia_id, session.empresaId]
  );
  if (!instancia)
    return NextResponse.json({ error: "Instância não encontrada" }, { status: 404 });
  if (instancia.status !== "conectado")
    return NextResponse.json({ error: "Instância não está conectada" }, { status: 409 });

  const evo = await getEvolutionConfig(session.empresaId);
  if (!evo)
    return NextResponse.json({ error: "Evolution API não configurada" }, { status: 422 });

  // Busca grupos no WPPConnect-Server via all-groups (inclui metadata + foto já embutidas).
  let grupos: EvolutionGroup[] = [];
  try {
    const token = await generateWPPToken(evo.url, evo.key, instancia.nome_instancia);
    if (!token) throw new Error("Não foi possível gerar token de autenticação");

    const resp = await fetch(
      `${evo.url}/api/${encodeURIComponent(instancia.nome_instancia)}/all-groups`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }
    );
    if (!resp.ok) throw new Error(`WPPConnect retornou ${resp.status}`);
    const data = await resp.json();
    const chats: Array<Record<string, unknown>> = Array.isArray(data) ? data : (data.response ?? []);

    grupos = chats
      .filter((c) => c.isGroup)
      .map((c) => {
        const idObj = c.id as { _serialized?: string } | string | undefined;
        const id = typeof idObj === "string" ? idObj : idObj?._serialized ?? "";
        const metadata = c.groupMetadata as { subject?: string; desc?: string; participants?: unknown[] } | undefined;
        const contact = c.contact as { profilePicThumbObj?: { eurl?: string } } | undefined;
        return {
          id,
          subject: (c.name as string) || metadata?.subject || "",
          pictureUrl: contact?.profilePicThumbObj?.eurl,
          size: metadata?.participants?.length ?? 0,
          desc: metadata?.desc,
        };
      });
  } catch (err) {
    console.error("[grupos/sincronizar]", err);
    return NextResponse.json({ error: "Falha ao comunicar com WPPConnect" }, { status: 502 });
  }

  // Remove caracteres Unicode que não existem em LATIN1 (ex: U+200E, emojis, etc.)
  function latin1safe(str: string | null | undefined): string | null {
    if (!str) return null;
    return str.replace(/[^\x00-\xFF]/g, "").trim() || null;
  }

  // Monta os arrays para um único upsert em lote (evita 2 queries por grupo —
  // com centenas de grupos, o loop sequencial original era bem mais lento).
  const groupJids: string[] = [];
  const nomes: string[] = [];
  const descricoes: (string | null)[] = [];
  const fotoUrls: (string | null)[] = [];
  const membros: number[] = [];
  let fotosCarregadas = 0;

  for (const g of grupos) {
    if (!g.id?.endsWith("@g.us") || !g.subject) continue;

    // Coluna whatsapp_grupos.nome é varchar(200)
    const nome = (latin1safe(g.subject) ?? g.subject).substring(0, 200);
    const fotoUrl = latin1safe(g.pictureUrl);
    if (fotoUrl) fotosCarregadas++;

    groupJids.push(g.id);
    nomes.push(nome);
    descricoes.push(latin1safe(g.desc));
    fotoUrls.push(fotoUrl);
    membros.push(g.size ?? 0);
  }

  let inseridos = 0;
  let atualizados = 0;

  if (groupJids.length > 0) {
    const rows = await query<{ inserted: boolean }>(
      `INSERT INTO whatsapp_grupos
         (empresa_id, instancia_id, group_jid, nome, descricao, foto_url, total_membros, sincronizado_em)
       SELECT $1::uuid, $2::uuid, u.group_jid, u.nome, u.descricao, u.foto_url, u.total_membros, NOW()
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::int[])
         AS u(group_jid, nome, descricao, foto_url, total_membros)
       ON CONFLICT (instancia_id, group_jid) DO UPDATE SET
         nome = EXCLUDED.nome,
         descricao = EXCLUDED.descricao,
         foto_url = EXCLUDED.foto_url,
         total_membros = EXCLUDED.total_membros,
         sincronizado_em = NOW(),
         atualizado_em = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [session.empresaId, instancia_id, groupJids, nomes, descricoes, fotoUrls, membros]
    );
    inseridos = rows.filter((r) => r.inserted).length;
    atualizados = rows.length - inseridos;
  }

  return NextResponse.json({
    ok: true,
    total: grupos.length,
    inseridos,
    atualizados,
    fotos_carregadas: fotosCarregadas,
  });
}
