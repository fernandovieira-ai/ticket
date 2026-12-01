-- Log temporário do payload bruto recebido no webhook do WhatsApp.
-- Usado para descobrir o formato real enviado pelo WPPConnect-Server
-- (o parsing atual foi feito para o formato da Evolution API).
CREATE TABLE IF NOT EXISTS whatsapp_webhook_log (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  corpo      JSONB NOT NULL,
  recebido_em TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_webhook_log_recebido_em
  ON whatsapp_webhook_log (recebido_em DESC);
