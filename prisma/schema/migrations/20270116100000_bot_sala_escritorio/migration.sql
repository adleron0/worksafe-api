-- Sala dos bots criados na tela no escritório virtual: { room: 'propria' | 'reuniao', name? }
ALTER TABLE "Ai_Bot" ADD COLUMN "office" JSONB;
