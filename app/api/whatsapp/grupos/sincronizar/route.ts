import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { query, queryOne } from "@/lib/db";
import { getEvolutionConfig } from "@/lib/whatsapp";

interface EvolutionGroup {
  id: string;           // JID ex: 120363xxxxx@g.us
  subject: string;      // nome do grupo
  subjectOwner?: string;
  pictureUrl?: string;
  size?: number;        // total de membros
  desc?: string;
}

// POST /api/whatsapp/grupos/sincronizar
// Busca grupos na Evolution API (fetchAllGroups) e faz upsert em lote em whatsapp_grupos.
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

  // Busca grupos na Evolution API
  let grupos: EvolutionGroup[] = [];
  try {
    // Contas com muitos grupos (~465 nesta conta) levam na faixa de 2 minutos
    // para o Baileys retornar fetchAllGroups — timeout generoso para não
    // abortar uma chamada que só está demorando, não travada.
    const resp = await fetch(
      `${evo.url}/group/fetchAllGroups/${instancia.nome_instancia}?getParticipants=false`,
      { headers: { apikey: evo.key }, signal: AbortSignal.timeout(180_000) }
    );
    if (!resp.ok) throw new Error(`Evolution API retornou ${resp.status}`);
    const data = await resp.json();
    grupos = Array.isArray(data) ? data : [];
  } catch (err) {
    console.error("[grupos/sincronizar]", err);
    return NextResponse.json({ error: "Falha ao comunicar com Evolution API" }, { status: 502 });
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
    if (!g.id?.endsWith("@g.us")) continue;

    // Logo após reconectar, o Baileys ainda não tem o nome (subject) de todos os
    // grupos em cache — com centenas de grupos isso pode levar minutos para
    // completar. Em vez de descartar o grupo quando subject vem vazio (perdendo-o
    // da sincronização), manda nome vazio e deixa o SQL abaixo decidir: mantém o
    // nome já salvo de uma sincronização anterior, ou usa o JID como fallback
    // só na primeira vez (nunca descarta o grupo).
    const nome = g.subject ? (latin1safe(g.subject) ?? g.subject).substring(0, 200) : "";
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
       SELECT $1::uuid, $2::uuid, u.group_jid,
              -- subject vazio (Baileys ainda sem cache do nome): mantém o nome já
              -- salvo antes, senão usa o JID como fallback só na primeira vez.
              COALESCE(NULLIF(u.nome, ''), existente.nome, regexp_replace(u.group_jid, '@g\.us$', '')),
              u.descricao, u.foto_url, u.total_membros, NOW()
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::int[])
         AS u(group_jid, nome, descricao, foto_url, total_membros)
       LEFT JOIN whatsapp_grupos existente
         ON existente.instancia_id = $2::uuid AND existente.group_jid = u.group_jid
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

  // Busca fotos dos grupos que ainda não têm foto_url (até 50 por vez, best-effort)
  const semFoto = await query<{ id: string; group_jid: string }>(
    `SELECT id, group_jid FROM whatsapp_grupos
     WHERE instancia_id = $1 AND foto_url IS NULL
     LIMIT 50`,
    [instancia_id]
  );
  for (const g of semFoto) {
    try {
      const r = await fetch(
        `${evo.url}/chat/fetchProfilePictureUrl/${instancia.nome_instancia}?number=${encodeURIComponent(g.group_jid)}`,
        { headers: { apikey: evo.key }, signal: AbortSignal.timeout(5_000) }
      );
      if (r.ok) {
        const data = await r.json();
        const fotoUrl: string | null = data?.profilePictureUrl ?? data?.wuid ?? null;
        if (fotoUrl) {
          await query(`UPDATE whatsapp_grupos SET foto_url = $1 WHERE id = $2`, [fotoUrl, g.id]);
          fotosCarregadas++;
        }
      }
    } catch {
      // ignora falha individual — foto fica null e será tentada novamente no próximo sync
    }
  }

  return NextResponse.json({
    ok: true,
    total: grupos.length,
    inseridos,
    atualizados,
    fotos_carregadas: fotosCarregadas,
  });
}
