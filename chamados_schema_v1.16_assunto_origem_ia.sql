-- ============================================================
-- Migracao v1.16 - Permite origem = 'ia' em whatsapp_chamados_assuntos
-- 08/12/2026
--
-- Motivo: a camada semantica por embedding (origem='similaridade', ver
-- v1.8/v1.15) foi calibrada e nao discrimina bem frases curtas em
-- portugues (teste com chamados ja classificados por keyword como
-- gabarito: scores de acerto e erro se misturam em qualquer limite,
-- precisao em torno de 40-60% - ver memoria
-- "project-metricas-atendimento-whatsapp"). Trocada por classificacao
-- via IA generativa (classificarAssuntoWhatsApp() em lib/ia.ts), que usa
-- o mesmo modelo Claude ja configurado em ia_config, nas mesmas
-- categorias fixas de KEYWORDS.
-- ============================================================

ALTER TABLE whatsapp_chamados_assuntos DROP CONSTRAINT whatsapp_chamados_assuntos_origem_check;
ALTER TABLE whatsapp_chamados_assuntos ADD CONSTRAINT whatsapp_chamados_assuntos_origem_check
  CHECK (origem IN ('keyword', 'similaridade', 'ia'));
