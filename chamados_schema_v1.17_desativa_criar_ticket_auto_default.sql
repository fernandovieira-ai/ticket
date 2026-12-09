-- ============================================================
-- Migração v1.17 — Desativa por padrão o ticket automático via WhatsApp
-- 2026-12-09
--
-- Regra de negócio confirmada com o usuário: ticket só é criado pela
-- aplicação (painel) ou pelo portal do cliente, nunca automaticamente
-- pelo WhatsApp. O toggle "Criar ticket automaticamente" continua
-- existindo (admin pode religar explicitamente), mas o DEFAULT da coluna
-- deixa de ser TRUE — hoje (confirmado em produção) nenhuma empresa tem
-- essa opção ligada e nenhum ticket canal='whatsapp' existe, então essa
-- troca de DEFAULT não muda nenhuma linha já criada.
--
-- Fecha uma brecha real: app/api/whatsapp/api-config/route.ts faz
-- INSERT INTO whatsapp_config (empresa_id, evolution_api_url,
-- evolution_api_key, evolution_instance) — sem citar criar_ticket_auto —
-- ao salvar a conexão da Evolution API. Antes desta migração, isso
-- criava a config da empresa já com criar_ticket_auto=TRUE (o DEFAULT),
-- ligando a criação automática de ticket sem o admin nunca ter visto ou
-- marcado o checkbox em Configurações > WhatsApp > Automação.
-- ============================================================

ALTER TABLE whatsapp_config
  ALTER COLUMN criar_ticket_auto SET DEFAULT FALSE;
