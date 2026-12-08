-- ============================================================
-- Migracao v1.15 - Ajuste de classificacao de assuntos (WhatsApp)
-- 08/12/2026
--
-- Motivo: analise do "Ranking de Grupos por Atendimento" mostrou maioria
-- dos chamados "Sem classificacao". Inspecao das mensagens reais (ver
-- memoria "project-metricas-atendimento-whatsapp") achou vocabulario de
-- posto de combustivel nao coberto pelas keywords antigas (ver tambem
-- ajuste nas regex de lib/metricas-atendimento.ts):
--   - "notas fiscais" (plural) nao batia (so "nota fiscal" singular)
--   - "fechamento do turno" / "virar o turno" nao batia (so "caixa")
--   - "pinpad" nao batia em TEF/Cartao
--   - faltava categoria "Impressora" (reclamacao pura, sem imprimir)
--   - faltava categoria "Conferencia de caixa / Combustivel" (diferenca
--     de caixa, encerrante, abastecimento, bico)
--
-- Adiciona exemplos-semente para as 2 categorias novas e para o
-- vocabulario novo das categorias existentes, na mesma tabela de
-- chamados_schema_v1.8_chamados_atendimento.sql (whatsapp_assuntos_exemplos).
-- Embedding fica NULL ate scripts/gerar-embeddings-assuntos.ts rodar de
-- novo - ainda bloqueado por falta de credito OpenAI (ver memoria).
-- ============================================================

INSERT INTO whatsapp_assuntos_exemplos (assunto, texto) VALUES
  ('Nota Fiscal / NF-e', 'continua sem imprimir as notas fiscais'),
  ('Caixa / Fechamento', 'nao consegui virar o turno'),
  ('Caixa / Fechamento', 'erro no fechamento do turno'),
  ('Caixa / Fechamento', 'nao deu as baixas e virar o caixa'),
  ('TEF / Cartão', 'o pinpad nao comunica com o pdv'),
  ('Impressora', 'a impressora nao esta imprimindo'),
  ('Impressora', 'preciso reconectar a impressora na porta usb'),
  ('Impressora', 'parou de imprimir o cupom'),
  ('Conferência de caixa / Combustível', 'deu diferenca no caixa'),
  ('Conferência de caixa / Combustível', 'abastecimento por funcionario nao bateu com os cupons'),
  ('Conferência de caixa / Combustível', 'relatorio de vendas por bico nao fechou com o caixa'),
  ('Conferência de caixa / Combustível', 'preciso verificar o encerrante do bico')
ON CONFLICT DO NOTHING;
