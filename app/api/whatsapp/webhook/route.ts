import { NextRequest, NextResponse } from "next/server";
import { query, queryOne, transaction } from "@/lib/db";
import { gerarEmbedding } from "@/lib/ia";
import { getEvolutionConfig, notificarWhatsappRespostaCliente } from "@/lib/whatsapp";
import { registrarMensagemEmChamado, classificarAssuntoPorIA } from "@/lib/chamados-atendimento";
import type { PoolClient } from "pg";

interface NotifRespostaCtx {
  empresaId: string;
  ticketId: string;
  ticketNumero: string;
  ticketTitulo: string;
  operadorTelefone: string;
  clienteNome: string | null;
  mensagemTexto: string;
}

// Remove characters that cannot be represented in LATIN1 (code point > 255).
// Necessary because the PostgreSQL instance uses LATIN1 encoding.
function san(value: string | null | undefined): string | null {
  if (value == null) return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[^\x00-\xFF]/g, "");
}

// Tipos de mensagem do Baileys (campo message.<tipo>Message) que de fato carregam
// conteúdo relevante. O resto (protocolMessage, reactionMessage, etc.) são eventos de
// protocolo/sistema do WhatsApp, não mensagens reais de alguém.
function tipoBrutoDaMensagem(message: Record<string, unknown> | undefined): string | null {
  if (!message) return null;
  if (message.conversation || message.extendedTextMessage) return "chat";
  if (message.imageMessage) return "image";
  if (message.ptt || (message.audioMessage as Record<string, unknown>)?.ptt) return "ptt";
  if (message.audioMessage) return "audio";
  if (message.videoMessage) return "video";
  if (message.documentMessage) return "documento";
  if (message.stickerMessage) return "sticker";
  return null;
}

// Normaliza o payload do evento 'messages.upsert' da Evolution API para o formato
// interno que o resto deste arquivo já usa: key.remoteJid / key.participant / key.id /
// key.fromMe, message.conversation, pushName. A Evolution API (Baileys) entrega a
// mensagem praticamente no formato bruto do Baileys — mais simples que o do WPPConnect,
// que exigia reconstruir message.conversation a partir de campos soltos.
//
// IMPORTANTE: shape ainda não validado contra tráfego real desta instância nova. Mesma
// técnica usada na migração anterior serve aqui — conferir os primeiros webhooks reais em
// whatsapp_webhook_log antes de confiar 100% neste parsing.
function normalizarMensagemEvolution(raw: Record<string, unknown>): Record<string, unknown> | null {
  const key = raw.key as Record<string, unknown> | undefined;
  if (!key) return null;

  const remoteJid = key.remoteJid as string | undefined;
  if (!remoteJid) return null;

  const message = raw.message as Record<string, unknown> | undefined;
  const tipoBruto = tipoBrutoDaMensagem(message);
  if (!tipoBruto) return null;

  const participant = (key.participant as string | undefined) ?? null;
  const pushName = san((raw.pushName as string) ?? null);

  // Resolve o telefone real do remetente. O WhatsApp vem usando um identificador opaco
  // "@lid" em vez do telefone no JID (visto também no WPPConnect — é do protocolo do
  // WhatsApp, não da biblioteca/backend). O Baileys moderno expõe o par telefone/lid em
  // key.remoteJidAlt / key.participantAlt quando disponível; sem isso, fica sem resolver
  // (comportamento igual ao anterior: mensagem de grupo não depende do telefone).
  const jidParaNumero = participant ?? remoteJid;
  let numeroResolvido: string | null = null;
  if (jidParaNumero.endsWith("@lid")) {
    const alt =
      (key.participantAlt as string | undefined) ??
      (key.remoteJidAlt as string | undefined) ??
      null;
    numeroResolvido = alt ? alt.replace(/\D/g, "") || null : null;
  } else {
    const digits = jidParaNumero.replace(/@.*/, "").replace(/\D/g, "");
    numeroResolvido = digits || null;
  }

  const contextInfo = (message?.extendedTextMessage as Record<string, unknown> | undefined)
    ?.contextInfo as Record<string, unknown> | undefined;

  return {
    key: {
      remoteJid,
      participant,
      id: (key.id as string) ?? null,
      fromMe: Boolean(key.fromMe),
    },
    message: {
      conversation:
        (message?.conversation as string) ??
        ((message?.extendedTextMessage as Record<string, unknown>)?.text as string) ??
        null,
    },
    pushName,
    _tipoBruto: tipoBruto,
    _numeroResolvido: numeroResolvido,
    _quotedMessageId: (contextInfo?.stanzaId as string) ?? null,
    _quotedParticipant: (contextInfo?.participant as string) ?? null,
  };
}

// Este endpoint recebe os webhooks da Evolution API (evento "messages.upsert"; "instance"
// identifica a sessão — ver normalizarMensagemEvolution acima).
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    // Log temporário: registra o payload bruto de todo webhook recebido. Mantido como
    // rede de segurança pra investigar formatos novos/inesperados; não remover sem avisar.
    // Sanitizado porque o banco é LATIN1 — emoji/caracteres fora de Latin-1 no payload
    // (comuns em mensagem/nome/status real do WhatsApp) quebravam esse INSERT.
    query(`INSERT INTO whatsapp_webhook_log (corpo) VALUES ($1)`, [san(JSON.stringify(body))]).catch(
      (err) => console.error("[webhook] Falha ao logar payload bruto:", err),
    );

    const event = body.event as string | undefined;
    const instance = (body.instance as string | undefined) ?? (body.session as string | undefined);
    const data = body.data;

    if (!event || !instance) {
      return NextResponse.json({ ok: true });
    }

    // Find the instancia record
    const instancia = await queryOne<{
      id: string;
      empresa_id: string;
      status: string;
    }>(
      `SELECT id, empresa_id, status FROM whatsapp_instancias WHERE nome_instancia = $1`,
      [instance],
    );
    if (!instancia) return NextResponse.json({ ok: true });

    // Handle connection state changes
    if (event === "connection.update") {
      const state = data?.state;
      const statusMap: Record<string, string> = {
        open: "conectado",
        connecting: "conectando",
        close: "desconectado",
      };
      const novoStatus = statusMap[state] ?? instancia.status;
      if (novoStatus !== instancia.status) {
        await query(
          `UPDATE whatsapp_instancias SET status = $1, qr_code = NULL WHERE id = $2`,
          [novoStatus, instancia.id],
        );
      }
      return NextResponse.json({ ok: true });
    }

    // Handle QR code update
    if (event === "qrcode.updated") {
      const qrCode = data?.qrcode?.base64 ?? data?.base64 ?? null;
      if (qrCode) {
        await query(
          `UPDATE whatsapp_instancias SET qr_code = $1, status = 'aguardando_qr' WHERE id = $2`,
          [qrCode, instancia.id],
        );
      }
      return NextResponse.json({ ok: true });
    }

    // Handle incoming messages — evento "messages.upsert" da Evolution API. "data" pode vir
    // como um objeto de mensagem único ou (algumas versões/lotes) como {messages: [...]}.
    if (event === "messages.upsert") {
      const rawMensagens: Record<string, unknown>[] = Array.isArray(
        (data as Record<string, unknown> | undefined)?.messages,
      )
        ? ((data as Record<string, unknown>).messages as Record<string, unknown>[])
        : data
          ? [data as Record<string, unknown>]
          : [];

      for (const rawMsg of rawMensagens) {
        const msg = normalizarMensagemEvolution(rawMsg);
        if (!msg) continue; // tipo de evento sem conteúdo útil (ver tipoBrutoDaMensagem)

        const key = msg.key as Record<string, unknown>;
        if (key.fromMe) continue; // ignora eco de mensagens que o próprio sistema enviou

        const remoteJid = key.remoteJid as string;
        if (remoteJid?.endsWith("@g.us")) {
          await processarMensagemGrupo(instancia, msg);
        } else {
          let notifCtx: NotifRespostaCtx | null = null;
          await transaction(async (client) => {
            notifCtx = await processarMensagemEntrada(instancia, msg, client);
          });
          if (notifCtx) {
            notificarWhatsappRespostaCliente(notifCtx).catch((err) =>
              console.error("[webhook] Erro ao notificar operador sobre resposta cliente:", err),
            );
          }
        }
      }
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[webhook whatsapp]", err);
    return NextResponse.json({ ok: true }); // Always return 200 to avoid Evolution retries
  }
}

async function processarMensagemEntrada(
  instancia: { id: string; empresa_id: string },
  msg: Record<string, unknown>,
  client: PoolClient,
): Promise<NotifRespostaCtx | null> {
  const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    client.query(sql, params).then((r) => r.rows as T[]);
  const q1 = async <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => (await q<T>(sql, params))[0] ?? null;

  const key = msg.key as Record<string, unknown> | undefined;
  if (!key || key.fromMe) return null; // Ignore messages sent by us

  const messageId = key.id as string;
  const remoteJid = key.remoteJid as string;
  if (!remoteJid || remoteJid.endsWith("@g.us")) return null; // Groups are handled by processarMensagemGrupo

  // Preferir o número já resolvido pelo normalizador (cobre o caso de JID "@lid", que não
  // tem o telefone diretamente). Sem fallback pra remoteJid cru quando o JID é "@lid", pois
  // nesse formato ele não é o telefone — contato não identificável, mensagem é ignorada.
  const numeroResolvido = (msg._numeroResolvido as string | null | undefined) ?? null;
  const numero = numeroResolvido ?? (remoteJid.endsWith("@lid") ? null : remoteJid.replace(/@.*/, "").replace(/\D/g, ""));
  if (!numero) return null; // não foi possível identificar o telefone do contato
  const pushName = san((msg.pushName as string) ?? null);

  const message = msg.message as Record<string, unknown> | undefined;
  const textoRaw =
    (message?.conversation as string) ??
    ((message?.extendedTextMessage as Record<string, unknown>)
      ?.text as string) ??
    null;
  const texto = san(textoRaw);

  if (!texto) return null; // Only handle text messages for now

  // Find or create contato
  let contato = await q1<{ id: string; usuario_id: string | null }>(
    `SELECT id, usuario_id FROM whatsapp_contatos WHERE empresa_id = $1 AND numero = $2`,
    [instancia.empresa_id, numero],
  );

  if (!contato) {
    const [novo] = await q<{ id: string; usuario_id: string | null }>(
      `INSERT INTO whatsapp_contatos (empresa_id, numero, nome) VALUES ($1, $2, $3) RETURNING id, usuario_id`,
      [instancia.empresa_id, numero, pushName],
    );
    contato = novo;
  } else if (pushName && !contato.usuario_id) {
    await q(`UPDATE whatsapp_contatos SET nome = $1 WHERE id = $2`, [
      pushName,
      contato.id,
    ]);
  }

  // Resolve cliente_id via usuario_clientes (tabela N:N entre usuarios e clientes)
  const clienteVinculado = contato.usuario_id
    ? await q1<{ cliente_id: string }>(
        `SELECT uc.cliente_id
         FROM usuario_clientes uc
         JOIN clientes c ON c.id = uc.cliente_id
         WHERE uc.usuario_id = $1 AND c.empresa_id = $2
         LIMIT 1`,
        [contato.usuario_id, instancia.empresa_id],
      )
    : null;
  const clienteId = clienteVinculado?.cliente_id ?? null;

  // Avoid duplicate processing
  const existing = await q1(
    `SELECT id FROM whatsapp_mensagens WHERE message_id = $1 AND empresa_id = $2`,
    [messageId, instancia.empresa_id],
  );
  if (existing) return null;

  // Get whatsapp_config to check if auto-ticket creation is enabled
  const config = await q1<{
    criar_ticket_auto: boolean;
    categoria_padrao_id: string | null;
    msg_ticket_criado: string;
  }>(
    `SELECT criar_ticket_auto, categoria_padrao_id, msg_ticket_criado
     FROM whatsapp_config WHERE empresa_id = $1`,
    [instancia.empresa_id],
  );

  // Find open ticket for this contact to add message to, or create new one.
  // Primary: whatsapp canal tickets linked to this client.
  // Secondary: any open ticket opened by this user (catches replies to overdue alerts).
  type TicketRow = {
    id: string;
    numero: string;
    titulo: string;
    atribuido_a: string | null;
    operador_telefone: string | null;
    cliente_nome: string | null;
  };

  const ticketQuery = `
    SELECT t.id, t.numero, t.titulo, t.atribuido_a,
           u.telefone AS operador_telefone,
           c.nome_razao AS cliente_nome
    FROM tickets t
    LEFT JOIN usuarios u ON u.id = t.atribuido_a
    LEFT JOIN clientes  c ON c.id = t.cliente_id
    WHERE t.empresa_id = $1
      AND {FILTRO}
      AND EXISTS (
        SELECT 1 FROM ticket_status ts
        WHERE ts.id = t.status_id AND ts.encerra = FALSE
      )
    ORDER BY t.criado_em DESC
    LIMIT 1`;

  let ticketAberto: TicketRow | null = null;
  if (clienteId) {
    ticketAberto = await q1<TicketRow>(
      ticketQuery.replace("{FILTRO}", "t.canal = 'whatsapp' AND t.cliente_id = $2"),
      [instancia.empresa_id, clienteId],
    );
  }
  if (!ticketAberto && contato.usuario_id) {
    ticketAberto = await q1<TicketRow>(
      ticketQuery.replace("{FILTRO}", "t.aberto_por = $2"),
      [instancia.empresa_id, contato.usuario_id],
    );
  }

  let ticketId: string | null = null;
  let notifCtx: NotifRespostaCtx | null = null;

  if (ticketAberto) {
    ticketId = ticketAberto.id;
    // Add message using the client's user ID when known, admin fallback otherwise
    if (contato.usuario_id) {
      await q(
        `INSERT INTO mensagens (ticket_id, empresa_id, corpo, interna, autor_id) VALUES ($1, $2, $3, FALSE, $4)`,
        [ticketId, instancia.empresa_id, texto, contato.usuario_id],
      );
    } else {
      await q(
        `INSERT INTO mensagens (ticket_id, empresa_id, corpo, interna, autor_id)
         SELECT $1, $2, $3, FALSE, u.id
         FROM usuarios u
         WHERE u.empresa_id = $2 AND u.perfil = 'admin'
         LIMIT 1`,
        [ticketId, instancia.empresa_id, texto],
      );
    }

    // Prepara contexto para notificar o operador fora da transação
    if (ticketAberto.operador_telefone) {
      notifCtx = {
        empresaId: instancia.empresa_id,
        ticketId: ticketAberto.id,
        ticketNumero: ticketAberto.numero,
        ticketTitulo: ticketAberto.titulo,
        operadorTelefone: ticketAberto.operador_telefone,
        clienteNome: ticketAberto.cliente_nome ?? pushName,
        mensagemTexto: texto,
      };
    }
  } else if (config?.criar_ticket_auto) {
    // Create new ticket automatically
    const statusAberto = await q1<{ id: string }>(
      `SELECT id FROM ticket_status WHERE empresa_id = $1 AND codigo = 'aberto' LIMIT 1`,
      [instancia.empresa_id],
    );
    const prioridadeNormal = await q1<{ id: string }>(
      `SELECT id FROM ticket_prioridades WHERE empresa_id = $1 AND codigo = 'normal' LIMIT 1`,
      [instancia.empresa_id],
    );

    if (statusAberto && prioridadeNormal) {
      const count = await q1<{ c: string }>(
        `SELECT COUNT(*) AS c FROM tickets WHERE empresa_id = $1`,
        [instancia.empresa_id],
      );
      const numero_ticket = `#${String(Number(count?.c ?? 0) + 1).padStart(5, "0")}`;

      const [novoTicket] = await q<{ id: string; numero: string }>(
        `INSERT INTO tickets
           (empresa_id, numero, titulo, descricao, canal, status_id, prioridade_id,
            cliente_id, aberto_por, categoria_id)
         SELECT $1, $2, $3, $4, 'whatsapp', $5, $6, $7,
                u.id, $8
         FROM usuarios u
         WHERE u.empresa_id = $1 AND u.perfil = 'admin'
         LIMIT 1
         RETURNING id, numero`,
        [
          instancia.empresa_id,
          numero_ticket,
          texto.substring(0, 100),
          texto,
          statusAberto.id,
          prioridadeNormal.id,
          clienteId,
          config.categoria_padrao_id ?? null,
        ],
      );

      if (novoTicket) {
        ticketId = novoTicket.id;
        // Initial message
        await q(
          `INSERT INTO mensagens (ticket_id, empresa_id, corpo, interna)
           VALUES ($1, $2, $3, FALSE)`,
          [ticketId, instancia.empresa_id, texto],
        );
      }
    }
  }

  // Record in whatsapp_mensagens
  await q(
    `INSERT INTO whatsapp_mensagens
       (empresa_id, ticket_id, contato_id, message_id, direcao, tipo, corpo, status)
     VALUES ($1, $2, $3, $4, 'entrada', 'texto', $5, 'recebida')`,
    [instancia.empresa_id, ticketId, contato.id, messageId, texto],
  );

  return notifCtx;
}

// ------------------------------------------------------------
// Processa mensagens de grupos WhatsApp (@g.us)
// Só persiste se o grupo estiver com monitorado = TRUE.
// Toda a lógica de persistência roda em uma única transação.
// O autoreply roda APÓS a transação (faz chamadas HTTP externas).
// ------------------------------------------------------------
async function processarMensagemGrupo(
  instancia: { id: string; empresa_id: string },
  msg: Record<string, unknown>,
) {
  const key = msg.key as Record<string, unknown> | undefined;
  if (!key || key.fromMe) return;

  const groupJid = key.remoteJid as string;
  const participantJid = key.participant as string | null;
  const messageId = key.id as string;

  if (!groupJid || !messageId) return;

  const resultado = await transaction((client) =>
    _processarMensagemGrupoTx(
      client,
      instancia,
      msg,
      groupJid,
      participantJid,
      messageId,
    ),
  );

  // Autoreply e classificação semântica fora da transação — não devem
  // segurar a conexão durante chamadas HTTP/API externa.
  if (resultado?.autoReply) {
    executarAutoreply(resultado.autoReply).catch((err) =>
      console.error("[autoreply] Erro inesperado:", err),
    );
  }
  if (resultado?.classificarAssunto) {
    const { chamadoId, empresaId, texto } = resultado.classificarAssunto;
    classificarAssuntoPorIA(chamadoId, empresaId, texto).catch((err) =>
      console.error("[chamados-atendimento] Erro na classificação por IA:", err),
    );
  }
}

interface ProcessarMensagemGrupoResultado {
  autoReply: AutoReplyCtx | null;
  classificarAssunto: { chamadoId: string; empresaId: string; texto: string } | null;
}

interface AutoReplyCtx {
  interacaoId: string;
  grupoId: string;
  groupJid: string;
  conteudo: string;
  empresaId: string;
  instanciaId: string;
}

async function executarAutoreply(ctx: AutoReplyCtx): Promise<void> {
  // Busca configuração de autoreply do grupo
  const cfg = await queryOne<{
    autoreply_ativo: boolean;
    autoreply_threshold: number;
    autoreply_delay_seg: number;
    autoreply_categorias: string[];
    autoreply_excluir_grupo: boolean;
    autoreply_horario_inicio: string; // "HH:MM:SS"
    autoreply_horario_fim: string;
    autoreply_max_por_hora: number;
  }>(
    `SELECT autoreply_ativo, autoreply_threshold, autoreply_delay_seg,
            autoreply_categorias, autoreply_excluir_grupo,
            autoreply_horario_inicio, autoreply_horario_fim, autoreply_max_por_hora
     FROM whatsapp_grupos WHERE id = $1`,
    [ctx.grupoId],
  );

  if (!cfg?.autoreply_ativo || cfg.autoreply_excluir_grupo) return;

  // Verifica horário permitido (banco retorna time sem timezone)
  const agora = new Date();
  const horaAtual = agora.getHours() * 60 + agora.getMinutes();
  const [hIni, mIni] = cfg.autoreply_horario_inicio.split(":").map(Number);
  const [hFim, mFim] = cfg.autoreply_horario_fim.split(":").map(Number);
  if (horaAtual < hIni * 60 + mIni || horaAtual > hFim * 60 + mFim) return;

  // Verifica rate limit por hora
  const [{ enviados_hora }] = await query<{ enviados_hora: string }>(
    `SELECT COUNT(*)::text AS enviados_hora
     FROM whatsapp_grupos_interacoes
     WHERE grupo_id = $1
       AND ia_auto_respondido = TRUE
       AND ia_enviado_at >= NOW() - INTERVAL '1 hour'`,
    [ctx.grupoId],
  );
  if (parseInt(enviados_hora) >= cfg.autoreply_max_por_hora) return;

  // Gera embedding da mensagem recebida
  const embedding = await gerarEmbedding(ctx.conteudo, ctx.empresaId);
  if (!embedding) return;

  // Busca Q&A similar via função SQL
  const categorias = cfg.autoreply_categorias ?? [];
  const resultado = await queryOne<{
    id: string;
    categoria: string;
    pergunta_exemplo: string;
    resposta_template: string;
    score_similitude: number;
    score_confianca: number | null;
    versao: number;
  }>(
    `SELECT * FROM buscar_qa_similar($1::float8[], $2, 1)`,
    [`{${embedding.join(",")}}`, categorias.length > 0 ? categorias[0] : null],
  );

  if (!resultado) return;
  if (resultado.score_similitude < cfg.autoreply_threshold) return;

  // Aguarda o delay configurado antes de enviar
  if (cfg.autoreply_delay_seg > 0) {
    await new Promise((r) => setTimeout(r, cfg.autoreply_delay_seg * 1000));
  }

  // Envia via Evolution API para o grupo
  const evolutionCfg = await getEvolutionConfig(ctx.empresaId);
  if (!evolutionCfg) return;

  // Pega o nome da instância a partir do grupo
  const instanciaRow = await queryOne<{ nome_instancia: string }>(
    `SELECT nome_instancia FROM whatsapp_instancias WHERE id = $1`,
    [ctx.instanciaId],
  );
  if (!instanciaRow) return;

  const respostaTexto = resultado.resposta_template;

  try {
    const resp = await fetch(`${evolutionCfg.url}/message/sendText/${instanciaRow.nome_instancia}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: evolutionCfg.key },
      body: JSON.stringify({ number: ctx.groupJid, text: respostaTexto }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) {
      throw new Error(`Evolution API retornou ${resp.status}: ${await resp.text().catch(() => "")}`);
    }
  } catch (err) {
    console.error("[autoreply] Falha ao enviar para Evolution API:", err);
    return;
  }

  // Atualiza interação com dados da IA
  await query(
    `UPDATE whatsapp_grupos_interacoes
     SET ia_auto_respondido  = TRUE,
         ia_qa_id            = $2,
         ia_score            = $3,
         ia_modelo_embedding = 'text-embedding-3-small',
         ia_resposta_enviada = $4,
         ia_enviado_at       = NOW(),
         respondido_em       = NOW(),
         tempo_resposta_seg  = EXTRACT(EPOCH FROM (NOW() - msg_criada_em))::int
     WHERE id = $1`,
    [ctx.interacaoId, resultado.id, resultado.score_similitude, respostaTexto],
  );

  // Incrementa uso do Q&A
  await query(
    `UPDATE grupos_qa_base SET usos_total = usos_total + 1, atualizado_at = NOW() WHERE id = $1`,
    [resultado.id],
  );
}

async function _processarMensagemGrupoTx(
  client: PoolClient,
  instancia: { id: string; empresa_id: string },
  msg: Record<string, unknown>,
  groupJid: string,
  participantJid: string | null,
  messageId: string,
): Promise<ProcessarMensagemGrupoResultado | null> {
  const agora = new Date();
  const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    client.query(sql, params).then((r) => r.rows as T[]);
  const q1 = async <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => (await q<T>(sql, params))[0] ?? null;

  // Busca ou cria o registro do grupo (auto-criado com monitorado=TRUE)
  let grupo = await q1<{ id: string; monitorado: boolean; instancia_id: string }>(
    `SELECT id, monitorado, instancia_id FROM whatsapp_grupos
     WHERE instancia_id = $1 AND group_jid = $2 AND ativo = TRUE`,
    [instancia.id, groupJid],
  );

  if (!grupo) {
    const nomeGrupo =
      san((msg.pushName as string) ?? groupJid.replace("@g.us", "")) ??
      groupJid.replace("@g.us", "");
    const [novo] = await q<{ id: string; monitorado: boolean; instancia_id: string }>(
      `INSERT INTO whatsapp_grupos
         (empresa_id, instancia_id, group_jid, nome, monitorado, ativo)
       VALUES ($1, $2, $3, $4, TRUE, TRUE)
       ON CONFLICT (instancia_id, group_jid) DO UPDATE
         SET ativo = TRUE
       RETURNING id, monitorado, instancia_id`,
      [instancia.empresa_id, instancia.id, groupJid, nomeGrupo],
    );
    grupo = novo;
  }

  if (!grupo?.monitorado) return null;

  // Deduplicação por message_id
  const existente = await q1(
    `SELECT id FROM whatsapp_grupos_mensagens
     WHERE message_id = $1 AND grupo_id = $2`,
    [messageId, grupo.id],
  );
  if (existente) return null;

  // Extrai texto da mensagem
  const message = msg.message as Record<string, unknown> | undefined;
  const conteudo = san((message?.conversation as string) ?? null);

  // Determina tipo da mensagem a partir do tipo bruto detectado em
  // tipoBrutoDaMensagem (ver normalizarMensagemEvolution).
  const tipoBruto = msg._tipoBruto as string | undefined;
  let tipo = "texto";
  if (!conteudo) {
    if (tipoBruto === "image") tipo = "imagem";
    else if (tipoBruto === "ptt" || tipoBruto === "audio") tipo = "audio";
    else if (tipoBruto === "video") tipo = "video";
    else if (tipoBruto === "document") tipo = "documento";
    else if (tipoBruto === "sticker") tipo = "sticker";
    else return null;
  }

  const remetenteJid = participantJid ?? groupJid;
  const remetenteNome = san((msg.pushName as string) ?? null);

  // Captura reply/citação (ver normalizarMensagemEvolution)
  const quotedMessageId = (msg._quotedMessageId as string) ?? null;
  const quotedRemetenteJid = (msg._quotedParticipant as string) ?? null;

  const [msgSalva] = await q<{ id: string }>(
    `INSERT INTO whatsapp_grupos_mensagens
       (empresa_id, grupo_id, message_id, remetente_jid, remetente_nome,
        tipo, conteudo, quoted_message_id, quoted_remetente_jid)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      instancia.empresa_id,
      grupo.id,
      messageId,
      remetenteJid,
      remetenteNome,
      tipo,
      conteudo,
      quotedMessageId,
      quotedRemetenteJid,
    ],
  );

  if (!msgSalva) return null;

  // ----------------------------------------------------------
  // Controle de interações de atendimento
  // ----------------------------------------------------------
  const operador = await q1<{ id: string }>(
    `SELECT id FROM usuarios
     WHERE empresa_id = $1
       AND SPLIT_PART(whatsapp_jid, '@', 1) = SPLIT_PART($2, '@', 1)
       AND perfil != 'cliente'
       AND ativo = true
     LIMIT 1`,
    [instancia.empresa_id, remetenteJid],
  );

  // jidKey (sem domínio) de todos os operadores da empresa — pra detectar
  // quando o CLIENTE menciona ("@numero") um deles explicitamente, sinal de
  // pedido endereçado ao suporte mesmo sem resposta ainda (ver
  // lib/chamados-atendimento.ts). Mesmo filtro usado acima pra "operador".
  const operadoresRows = await q<{ jid_key: string }>(
    `SELECT SPLIT_PART(whatsapp_jid, '@', 1) AS jid_key
     FROM usuarios
     WHERE empresa_id = $1 AND perfil != 'cliente' AND ativo = true AND whatsapp_jid IS NOT NULL`,
    [instancia.empresa_id],
  );
  const operadoresJids = new Set(operadoresRows.map((r) => r.jid_key));

  // Mantém o chamado (sessão de 60min por CLIENTE, não pelo grupo inteiro —
  // ver migração v1.18) em andamento — mesma transação, ver
  // lib/chamados-atendimento.ts. Roda pra toda mensagem (texto ou mídia),
  // igual ao protótipo original contava qualquer linha.
  const { chamadoId, assuntosParaClassificarSemantica } = await registrarMensagemEmChamado({
    client,
    empresaId: instancia.empresa_id,
    grupoId: grupo.id,
    remetenteJid,
    remetenteNome,
    conteudo,
    criadoEm: agora,
    isOperador: !!operador,
    operadorId: operador?.id ?? null,
    operadoresJids,
  });
  const classificarAssunto = assuntosParaClassificarSemantica && chamadoId
    ? { chamadoId, empresaId: instancia.empresa_id, texto: assuntosParaClassificarSemantica }
    : null;

  if (operador) {
    if (quotedMessageId) {
      await q(
        `UPDATE whatsapp_grupos_interacoes
         SET msg_resposta_id    = $1,
             operador_id        = $2,
             respondido_em      = NOW(),
             tempo_resposta_seg = EXTRACT(EPOCH FROM (NOW() - msg_criada_em))::int
         WHERE grupo_id       = $3
           AND respondido_em  IS NULL
           AND msg_cliente_id = (
             SELECT id FROM whatsapp_grupos_mensagens
             WHERE message_id = $4 AND grupo_id = $3
             LIMIT 1
           )`,
        [msgSalva.id, operador.id, grupo.id, quotedMessageId],
      );
    }

    await q(
      `UPDATE whatsapp_grupos_interacoes
       SET msg_resposta_id    = $1,
           operador_id        = $2,
           respondido_em      = NOW(),
           tempo_resposta_seg = EXTRACT(EPOCH FROM (NOW() - msg_criada_em))::int
       WHERE grupo_id       = $3
         AND respondido_em  IS NULL`,
      [msgSalva.id, operador.id, grupo.id],
    );
    // Mensagem de operador não dispara autoreply, mas pode ter classificação pendente
    return { autoReply: null, classificarAssunto };
  } else {
    if (tipo === "texto" && conteudo) {
      const [interacao] = await q<{ id: string }>(
        `INSERT INTO whatsapp_grupos_interacoes
           (empresa_id, grupo_id, msg_cliente_id, remetente_jid, remetente_nome, msg_criada_em)
         VALUES ($1, $2, $3, $4, $5, NOW())
         RETURNING id`,
        [
          instancia.empresa_id,
          grupo.id,
          msgSalva.id,
          remetenteJid,
          remetenteNome,
        ],
      );
      // Retorna contexto para o autoreply processar após a transação
      return {
        autoReply: interacao
          ? {
              interacaoId: interacao.id,
              grupoId: grupo.id,
              groupJid,
              conteudo,
              empresaId: instancia.empresa_id,
              instanciaId: instancia.id,
            }
          : null,
        classificarAssunto,
      };
    }
  }

  return { autoReply: null, classificarAssunto };
}
