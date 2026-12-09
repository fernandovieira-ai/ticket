-- ============================================================
-- Migração v1.18 - Chamado por cliente (não por grupo)
-- 09/12/2026
--
-- Problema medido em produção (90 dias, 74 grupos monitorados): o chamado
-- incremental (whatsapp_grupos_chamados, mantido pelo webhook desde a v1.8)
-- tinha no máximo 1 chamado "aberto" por GRUPO inteiro (idx_wp_chamados_
-- aberto_unico em grupo_id). Num grupo com mais de um cliente ativo ao
-- mesmo tempo, o 2º/3º cliente a escrever enquanto já havia um chamado
-- aberto tinha sua mensagem anexada ao chamado do 1º cliente - nem
-- cliente_jid era atualizado (só grava na 1ª msg de cliente do chamado),
-- nem o crédito de quem respondeu o 2º cliente aparecia em lugar nenhum.
-- Mesmo problema do motor de relatório on-demand (lib/metricas-atendimento.ts),
-- já corrigido lá com montarSessoesPorCliente - esta migração + a reescrita
-- de lib/chamados-atendimento.ts portam o mesmo modelo (sessão por cliente,
-- 60min contado na própria thread do cliente) pro lado persistido/incremental.
--
-- Esta migração:
--   1. Troca o índice único de (grupo_id) para (grupo_id, cliente_jid) -
--      agora pode haver vários chamados "aberto" no mesmo grupo, um por
--      cliente, nunca dois do mesmo cliente.
--   2. Adiciona cliente_mencionou_suporte: true quando o cliente citou
--      ("@numero") um operador conhecido da empresa neste chamado - sinal
--      de que o pedido era endereçado ao suporte mesmo que ninguém tenha
--      respondido ainda. Usado (junto com "resolvido") pra filtrar ruído de
--      conversa interna do cliente (ex.: TI do próprio cliente ajudando um
--      colega no mesmo grupo monitorado, sem nenhum operador da DigitalRF
--      envolvido) das estatísticas de atendimento.
--
-- Seguro de aplicar com chamados já abertos: hoje (checado antes de migrar)
-- todo chamado com status='aberto' já tem exatamente 1 por grupo_id e
-- cliente_jid preenchido, então o índice novo continua válido sem precisar
-- fechar nada manualmente.
-- ============================================================

DROP INDEX IF EXISTS idx_wp_chamados_aberto_unico;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wp_chamados_aberto_unico_cliente
  ON whatsapp_grupos_chamados(grupo_id, cliente_jid)
  WHERE status = 'aberto';

ALTER TABLE whatsapp_grupos_chamados
  ADD COLUMN IF NOT EXISTS cliente_mencionou_suporte BOOLEAN NOT NULL DEFAULT FALSE;

-- Timestamp da mensagem de cliente mais antiga ainda sem resposta do suporte
-- neste chamado; NULL quando o suporte já respondeu a última pendência. Usado
-- pra escolher, quando o grupo tem mais de 1 chamado aberto ao mesmo tempo e a
-- mensagem do suporte não menciona ninguém explicitamente, qual cliente está
-- esperando resposta há mais tempo (fila FIFO) - mesma regra de
-- escolherClienteAlvo em lib/metricas-atendimento.ts.
ALTER TABLE whatsapp_grupos_chamados
  ADD COLUMN IF NOT EXISTS aguardando_desde TIMESTAMPTZ;
