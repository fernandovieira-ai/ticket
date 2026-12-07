/**
 * Gera embeddings para os exemplos de whatsapp_assuntos_exemplos que ainda
 * não têm (embedding IS NULL) — base usada pela classificação semântica em
 * lib/chamados-atendimento.ts quando a palavra-chave não bate.
 *
 * Roda uma vez após a migration v1.8, e de novo sempre que novos exemplos
 * forem cadastrados manualmente (INSERT INTO whatsapp_assuntos_exemplos).
 *
 * Uso: npx tsx scripts/gerar-embeddings-assuntos.ts
 */
import { query } from "@/lib/db";
import { gerarEmbedding } from "@/lib/ia";

async function main() {
  const pendentes = await query<{ id: string; empresa_id: string | null; texto: string }>(
    `SELECT id, empresa_id, texto FROM whatsapp_assuntos_exemplos WHERE embedding IS NULL`,
  );

  console.log(`${pendentes.length} exemplo(s) sem embedding.`);

  let ok = 0, falhas = 0;
  for (const ex of pendentes) {
    const embedding = await gerarEmbedding(ex.texto, ex.empresa_id ?? undefined);
    if (!embedding) {
      falhas++;
      console.warn(`  falha ao gerar embedding para "${ex.texto}" (sem OPENAI_API_KEY configurada?)`);
      continue;
    }
    await query(
      `UPDATE whatsapp_assuntos_exemplos SET embedding = $2::float8[] WHERE id = $1`,
      [ex.id, `{${embedding.join(",")}}`],
    );
    ok++;
  }

  console.log(`Concluído: ${ok} gerado(s), ${falhas} falha(s).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Erro:", err);
    process.exit(1);
  });
