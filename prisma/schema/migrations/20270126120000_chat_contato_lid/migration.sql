-- Conversas: a mesma pessoa pode chegar pelo jid do telefone ou pelo @lid
ALTER TABLE "Chat_Contact" ADD COLUMN "lid" VARCHAR(120);
CREATE INDEX "Chat_Contact_channelId_lid_idx" ON "Chat_Contact"("channelId", "lid");
