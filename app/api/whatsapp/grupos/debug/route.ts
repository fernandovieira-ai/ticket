import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { query } from "@/lib/db";
import { getEvolutionConfig, generateWPPToken } from "@/lib/whatsapp";

// GET /api/whatsapp/grupos/debug
// Retorna instâncias conectadas e grupos disponíveis na Evolution API (sem salvar nada).
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });

  const evo = await getEvolutionConfig(session.empresaId);
  if (!evo) return NextResponse.json({ error: "Evolution API não configurada" }, { status: 422 });

  // Instâncias no banco
  const instancias = await query<{
    id: string;
    nome_instancia: string;
    numero: string | null;
    status: string;
  }>(
    `SELECT id, nome_instancia, numero, status
     FROM whatsapp_instancias
     WHERE empresa_id = $1 AND ativo = TRUE
     ORDER BY criado_em ASC`,
    [session.empresaId]
  );

  const resultado = [];

  for (const inst of instancias) {
    let grupos: unknown[] = [];
    let erroGrupos: string | null = null;

    // Busca grupos da instância via WPPConnect-Server
    if (inst.status === "conectado") {
      try {
        const token = await generateWPPToken(evo.url, evo.key, inst.nome_instancia);
        if (!token) throw new Error("Não foi possível gerar token de autenticação");

        const resp = await fetch(
          `${evo.url}/api/${encodeURIComponent(inst.nome_instancia)}/all-groups`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }
        );
        if (resp.ok) {
          const data = await resp.json();
          const lista: Array<Record<string, unknown>> = Array.isArray(data) ? data : (data.response ?? []);
          grupos = lista.filter((g) => g.isGroup).map((g: Record<string, unknown>) => {
            const idObj = g.id as { _serialized?: string } | string | undefined;
            const metadata = g.groupMetadata as { desc?: string; participants?: unknown[] } | undefined;
            const contact = g.contact as { profilePicThumbObj?: { eurl?: string } } | undefined;
            return {
              jid:       typeof idObj === "string" ? idObj : idObj?._serialized ?? "",
              nome:      g.name,
              descricao: metadata?.desc ?? null,
              membros:   metadata?.participants?.length ?? 0,
              foto:      contact?.profilePicThumbObj?.eurl ?? null,
            };
          });
        } else {
          erroGrupos = `WPPConnect retornou ${resp.status}`;
        }
      } catch (err) {
        erroGrupos = err instanceof Error ? err.message : "Erro ao buscar grupos";
      }
    } else {
      erroGrupos = `Instância ${inst.status} — conecte primeiro`;
    }

    resultado.push({
      instancia: {
        id:             inst.id,
        nome:           inst.nome_instancia,
        numero:         inst.numero,
        status:         inst.status,
      },
      total_grupos: grupos.length,
      grupos,
      erro: erroGrupos,
    });
  }

  return NextResponse.json(resultado);
}
