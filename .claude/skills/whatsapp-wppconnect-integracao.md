# Integração WhatsApp — Migração Evolution API → WPPConnect-Server

## Contexto

O digitalrf-help migrou o backend de WhatsApp da **Evolution API** para o
**WPPConnect-Server** (`https://wppconnect-server-production-d6f6.up.railway.app`,
versão 2.10.1), mas boa parte do código continuava chamando os endpoints
antigos no formato da Evolution API (header `apikey`, rotas `/group/*`,
`/instance/*`, `/message/*`). Isso fazia várias ações falharem
silenciosamente (404 ignorado em try/catch).

Sessão ativa hoje: **`DRF2`** (a `DRF` original ficou com sessão corrompida
no servidor, ver seção de bugs conhecidos).

## API correta do WPPConnect-Server (confirmada testando ao vivo)

Autenticação: gerar token por requisição, não usar `apikey`.

```
POST {url}/api/{session}/{SECRET_KEY}/generate-token
→ { token }
```

Todas as chamadas seguintes usam `Authorization: Bearer {token}`.

| Ação | Endpoint | Observações |
|---|---|---|
| Status da sessão | `GET /api/{session}/status-session` | Retorna `{status, qrcode}`. `status`: `CONNECTED`, `QRCODE`/`CLOSED` (com/sem QR), `INITIALIZING` |
| QR Code | `GET /api/{session}/qrcode-session` | Também vem embutido em `status-session` quando disponível |
| Iniciar sessão | `POST /api/{session}/start-session` | Body `{webhook, waitQrCode}`. **`waitQrCode:true` trava/não retorna de forma confiável** — usar `false` e fazer polling do `status-session` |
| Encerrar sessão | `POST /api/{session}/close-session` | Funciona só quando a sessão está ativa; em sessão já `CLOSED` dá 500 (bug da lib) |
| Logout (limpa credenciais) | `POST /api/{session}/logout-session` | Só funciona com sessão ativa; dá 404 se já desconectada |
| Listar grupos | `GET /api/{session}/all-groups` | ⚠️ Função `getAllGroups` está **deprecated** (log avisa para usar `listChats`), mas ainda funciona. Retorna grupo com `groupMetadata.{subject,desc,participants[]}` e `contact.profilePicThumbObj.eurl` (foto, URL temporária da CDN do WhatsApp) |
| Listar chats (grupos+individuais) | `GET /api/{session}/all-chats` | Mais lento que `all-groups` (inclui tudo); evitar se só precisa de grupos |
| Sair de um grupo | `POST /api/{session}/leave-group` | Body `{groupId}`. **Não testado ao vivo** (ação destrutiva, não quis arriscar em grupo real) |
| Enviar mensagem | `POST /api/{session}/send-message` | Body `{phone, message, isGroup}`. `phone` pode ser o JID do grupo quando `isGroup:true` |

Conta atual tem **~465 grupos** — chamadas de listagem podem levar 20-30s+.
Sempre usar timeout generoso (60s) nessas chamadas específicas, e timeout
curto (5-20s) nas demais.

## Bugs corrigidos no código (commit `9b0aa51d`, `9391efba`)

- `app/api/whatsapp/grupos/sincronizar/route.ts`: trocado endpoint Evolution
  → `all-groups`; upsert em lote (unnest) em vez de 2 queries por grupo.
- `app/api/whatsapp/instancias/[id]/connect/route.ts`: trocado
  `waitQrCode:true` (trava) por `start-session` assíncrono + polling curto;
  agora registra a URL real do webhook (`NEXT_PUBLIC_APP_URL +
  /api/whatsapp/webhook`) em vez de mandar vazio (antes isso apagava a
  config de webhook a cada reconexão).
- `app/api/whatsapp/webhook/route.ts`: resposta automática de IA em grupos
  usava endpoint errado **e não checava `resp.ok`** — o sistema achava que
  tinha respondido o cliente automaticamente, mas nunca enviava nada de
  verdade. Corrigido endpoint + validação.
- `app/api/whatsapp/grupos/[id]/route.ts` (sair do grupo): endpoint
  corrigido; removida tentativa de **apagar o grupo inteiro** antes de só
  sair dele (comportamento perigoso do código antigo).
- `app/api/whatsapp/instancias/[id]/route.ts` (excluir instância): endpoint
  de encerrar sessão corrigido.
- `app/api/whatsapp/instancias/[id]/settings/route.ts`: não tem equivalente
  no WPPConnect-Server e não é usado pela tela; retorna 501 em vez de
  chamar endpoint errado.
- `app/api/whatsapp/grupos/debug/route.ts`: mesma correção, consistência.
- `lib/whatsapp.ts`: timeout adicionado em `generateWPPToken` e
  `enviarMensagem` (não tinham, risco de travar requisição indefinidamente).

## Bugs conhecidos do servidor (não são do nosso código)

1. **Sessão corrompida após desvincular no celular**: se o aparelho for
   desvinculado (ou a sessão cair de forma anômala), o servidor tenta
   resumir com credenciais salvas e quebra com
   `ReferenceError: WAPI is not defined` dentro de
   `CreateSessionUtil.onParticipantsChanged → isConnected()`, ficando em
   loop `INITIALIZING → CLOSED` sem nunca gerar QR novo. `close-session` +
   `logout-session` não resolvem (precisam de sessão ativa, que não existe
   nesse estado). **Não há endpoint de API para limpar os arquivos de
   sessão salvos** — não temos acesso a shell no container Railway.
   **Solução que funcionou**: criar instância com **nome novo** (ex.
   `DRF2`), que gera pasta `userDataDir/<nome>` limpa no servidor,
   contornando o problema sem precisar apagar nada manualmente.
2. **Auto-close de 60s no QR Code**: se não escanear a tempo, a sessão
   fecha e recomeça o ciclo sozinha. Timing é apertado — melhor ter o
   WhatsApp já aberto em "Aparelhos conectados" antes de clicar em
   Conectar.
3. **Reconectar via API em sessão já conectada não reaplica o webhook**:
   só um ciclo completo de `start-session` (sessão estava `CLOSED`/nova)
   garante que o parâmetro `webhook` é realmente registrado.
4. **Restart do serviço no Railway às vezes reconecta sessões salvas
   sozinho** ao subir — pode voltar a tentar iniciar uma sessão corrompida
   automaticamente.
5. Travamentos de responsividade HTTP geral (toda rota trava, até a raiz
   `/`) já aconteceram por **falta de CPU** no plano do Railway — resolvido
   subindo o CPU alocado ao serviço.

## Pendências / próximos passos

1. **Formato do payload do webhook ainda não confirmado.** O parsing em
   `webhook/route.ts` foi feito para o formato da Evolution API
   (`{event, instance, data}`, `msg.key.remoteJid`, evento
   `messages.upsert`) — o WPPConnect-Server quase certamente manda outro
   formato. Enquanto isso não for corrigido, **nenhuma mensagem recebida
   (individual ou de grupo) é processada corretamente**, mesmo com webhook
   e servidor funcionando.
   - Já existe instrumentação pronta: tabela `whatsapp_webhook_log`
     (migration `chamados_schema_v1.11_webhook_log.sql`) e um insert no
     topo do `POST` do webhook que grava o corpo bruto de toda chamada
     recebida. **Consultar essa tabela depois que uma mensagem real
     chegar** para ver o formato de verdade e corrigir o parsing com dado
     real em vez de chute.
   - Esse log é temporário — remover depois de corrigir o parsing.
   - Nesse mesmo teste apareceu um `Error calling Webhook. Request failed
     with status code 404` nos logs do WPPConnect-Server, ainda não
     investigado a fundo (pode ser timing do registro do webhook, ou valor
     da env var errado naquele momento específico).
2. Confirmar que `NEXT_PUBLIC_APP_URL` no **Railway** (variável do
   serviço digitalrf-help, não o `.env.local`) está
   `https://painel.digitalrf.com.br` — isso é usado para montar a URL do
   webhook passada ao `start-session`.
3. **Segredos em texto puro em arquivos do projeto** (não vão pro Git, mas
   estão no disco): `scripts/listar-grupos.js` tem senha do banco de
   produção direto no código; `scripts/RECONECTAR-INSTANCIA.md` tem uma
   API key antiga em comandos curl. Vale limpar/rotacionar.
4. Configuração de 140 grupos (monitorado, autoreply, SLA) foi preservada
   via backup por `group_jid` ao migrar de `DRF` → `DRF2` — se precisar
   migrar de instância de novo, repetir esse processo (exportar
   `whatsapp_grupos` filtrando por configuração customizada, restaurar
   fazendo UPDATE por `group_jid` após resync).

## Dados úteis

- Config da instância: tabela `whatsapp_config` (`evolution_api_url`,
  `evolution_api_key`, `evolution_instance`) + `whatsapp_instancias`
  (`nome_instancia`, `status`, por empresa).
- Script `wppconnect-verificar-status.js` (raiz do projeto, gitignored)
  já faz o fluxo de gerar token + checar status-session.
