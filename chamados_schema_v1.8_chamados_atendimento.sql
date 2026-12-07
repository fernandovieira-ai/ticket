-- ============================================================
-- Migração v1.8 - Chamados de Atendimento (WhatsApp)
-- 07/12/2026
-- Adiciona: whatsapp_grupos_chamados, whatsapp_chamados_assuntos,
--           whatsapp_assuntos_exemplos
--
-- Substitui o cálculo "ao vivo" (lib/metricas-atendimento.ts) por uma
-- entidade persistida, atualizada incrementalmente no webhook - mesmo
-- padrão incremental que whatsapp_grupos_interacoes já usa (v1.7), só que
-- em nível de CHAMADO (sessão de 60min), não de mensagem individual.
--
-- whatsapp_grupos_interacoes NÃO é substituída: continua servindo o
-- monitoramento de SLA (lib/monitoramento-grupos.ts), que precisa saber
-- "esse cliente está esperando resposta AGORA", por mensagem.
-- ============================================================

-- ------------------------------------------------------------
-- 1. CHAMADOS (sessão de atendimento no grupo)
--
-- Um chamado agrupa todas as mensagens do grupo sem intervalo maior que
-- 60 minutos entre elas (regra validada com o usuário - ver memória
-- "project-metricas-atendimento-whatsapp"). Mantido incrementalmente:
-- cada mensagem nova estende o chamado aberto ou, se o gap passou de
-- 60min, fecha o atual e abre um novo.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS whatsapp_grupos_chamados (
  id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id                UUID        NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  grupo_id                  UUID        NOT NULL REFERENCES whatsapp_grupos(id) ON DELETE CASCADE,

  -- Cliente que abriu o chamado (1ª mensagem de não-suporte da sessão)
  cliente_jid               VARCHAR(100),
  cliente_nome              VARCHAR(150),
  cliente_primeira_msg_em   TIMESTAMPTZ, -- timestamp exato da 1ª msg de cliente (p/ 1ª resposta)

  -- Atendente que deu a 1ª resposta de suporte (= "assumiu" = "resolveu",
  -- decisão já validada: todo chamado assumido conta como resolvido)
  operador_assumiu_id       UUID        REFERENCES usuarios(id) ON DELETE SET NULL,

  iniciado_em               TIMESTAMPTZ NOT NULL,
  ultima_msg_em             TIMESTAMPTZ NOT NULL,
  finalizado_em             TIMESTAMPTZ,

  primeira_resposta_seg     INTEGER,    -- 1ª msg cliente -> 1ª resposta suporte
  duracao_seg               INTEGER,    -- até acesso remoto entregue, ou até a última msg
  resolvido                 BOOLEAN     NOT NULL DEFAULT FALSE,

  -- acesso_remoto_solicitado: true se em algum momento do chamado o suporte
  -- pediu acesso remoto (pra estatística "truncadosPorAcesso").
  -- acesso_remoto_pendente: aguardando o cliente entregar o acesso agora
  -- (zerado de volta a FALSE quando o cliente responde); permite detectar
  -- um 2º pedido de acesso mais tarde no mesmo chamado.
  acesso_remoto_solicitado  BOOLEAN     NOT NULL DEFAULT FALSE,
  acesso_remoto_pendente    BOOLEAN     NOT NULL DEFAULT FALSE,
  acesso_remoto_entregue_em TIMESTAMPTZ,

  status                    VARCHAR(20) NOT NULL DEFAULT 'aberto'
                               CHECK (status IN ('aberto', 'encerrado')),

  total_msgs_cliente        INTEGER     NOT NULL DEFAULT 0,
  total_msgs_operador       INTEGER     NOT NULL DEFAULT 0,

  criado_em                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Busca do chamado aberto de um grupo (sempre no máximo 1 por grupo)
CREATE UNIQUE INDEX IF NOT EXISTS idx_wp_chamados_aberto_unico
  ON whatsapp_grupos_chamados(grupo_id)
  WHERE status = 'aberto';

-- Fechamento em lote pelo cron (chamados abertos há mais de 60min sem msg)
CREATE INDEX IF NOT EXISTS idx_wp_chamados_aberto_idle
  ON whatsapp_grupos_chamados(ultima_msg_em)
  WHERE status = 'aberto';

-- Ranking/relatórios por período, grupo e atendente
CREATE INDEX IF NOT EXISTS idx_wp_chamados_periodo
  ON whatsapp_grupos_chamados(empresa_id, iniciado_em DESC);
CREATE INDEX IF NOT EXISTS idx_wp_chamados_grupo
  ON whatsapp_grupos_chamados(grupo_id, iniciado_em DESC);
CREATE INDEX IF NOT EXISTS idx_wp_chamados_operador
  ON whatsapp_grupos_chamados(operador_assumiu_id, iniciado_em DESC)
  WHERE operador_assumiu_id IS NOT NULL;

CREATE TRIGGER trg_wp_chamados_updated BEFORE UPDATE ON whatsapp_grupos_chamados
  FOR EACH ROW EXECUTE FUNCTION fn_set_atualizado_em();

-- ------------------------------------------------------------
-- 2. ASSUNTOS DO CHAMADO (muitos-para-muitos - um chamado pode cair em
-- mais de uma categoria, igual ao protótipo original)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS whatsapp_chamados_assuntos (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  chamado_id  UUID        NOT NULL REFERENCES whatsapp_grupos_chamados(id) ON DELETE CASCADE,
  assunto     VARCHAR(80) NOT NULL,
  origem      VARCHAR(20) NOT NULL DEFAULT 'keyword'
                CHECK (origem IN ('keyword', 'similaridade')),
  score       NUMERIC(4,3),           -- similaridade (0 a 1), NULL quando origem=keyword
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chamado_id, assunto)
);

CREATE INDEX IF NOT EXISTS idx_wp_chamados_assuntos_chamado  ON whatsapp_chamados_assuntos(chamado_id);
CREATE INDEX IF NOT EXISTS idx_wp_chamados_assuntos_assunto  ON whatsapp_chamados_assuntos(assunto);

-- ------------------------------------------------------------
-- 3. EXEMPLOS DE CLASSIFICAÇÃO (base semântica)
--
-- Frases-exemplo por assunto, com embedding. Quando o regex rápido não
-- identifica o assunto de uma mensagem, comparamos por similaridade de
-- cosseno contra esses exemplos (mesmo padrão de grupos_resolucao_base em
-- lib/monitoramento-grupos.ts). Cadastrar mais exemplos reais ao longo do
-- tempo melhora a classificação sem precisar editar código.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS whatsapp_assuntos_exemplos (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id  UUID         REFERENCES empresas(id) ON DELETE CASCADE,  -- NULL = exemplo global
  assunto     VARCHAR(80)  NOT NULL,
  texto       TEXT         NOT NULL,
  embedding   FLOAT8[],    -- gerado por scripts/gerar-embeddings-assuntos.ts
  ativo       BOOLEAN      NOT NULL DEFAULT TRUE,
  criado_em   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wp_assuntos_exemplos_ativo
  ON whatsapp_assuntos_exemplos(empresa_id, ativo)
  WHERE ativo = TRUE;

-- Exemplos-semente (globais, empresa_id NULL) - ponto de partida migrado
-- das regex antigas de lib/metricas-atendimento.ts. Embedding é gerado
-- depois por scripts/gerar-embeddings-assuntos.ts (não dá pra calcular em
-- SQL puro).
INSERT INTO whatsapp_assuntos_exemplos (assunto, texto) VALUES
  ('Nota Fiscal / NF-e', 'problema pra emitir a nota fiscal'),
  ('Nota Fiscal / NF-e', 'deu rejeição na NF-e'),
  ('Nota Fiscal / NF-e', 'não consigo achar a chave de acesso da nota'),
  ('Caixa / Fechamento', 'não estou conseguindo fechar o caixa'),
  ('Caixa / Fechamento', 'erro no fechamento de caixa'),
  ('Caixa / Fechamento', 'não integra o caixa'),
  ('Preço / Negociação', 'o preço está errado no sistema'),
  ('Preço / Negociação', 'preciso ajustar a tabela de preço'),
  ('Cupom Fiscal', 'não está imprimindo o cupom fiscal'),
  ('Cupom Fiscal', 'cupom saiu com erro'),
  ('TEF / Cartão', 'a maquininha não está integrando com o TEF'),
  ('TEF / Cartão', 'deu erro no pagamento com cartão'),
  ('Sistema travado / erro', 'o sistema travou de novo'),
  ('Sistema travado / erro', 'está dando erro e não abre'),
  ('Sistema travado / erro', 'o programa caiu'),
  ('Cadastro de item/produto', 'preciso cadastrar um produto novo'),
  ('Cadastro de item/produto', 'como cadastro esse item no sistema'),
  ('Acesso remoto (TeamViewer/AnyDesk)', 'pode me ajudar por acesso remoto'),
  ('Acesso remoto (TeamViewer/AnyDesk)', 'vou mandar o teamviewer')
ON CONFLICT DO NOTHING;
