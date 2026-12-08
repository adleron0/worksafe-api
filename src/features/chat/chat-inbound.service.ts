import { Injectable, Logger } from '@nestjs/common';
import { Chat_Channel, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatChannelsService } from './chat-channels.service';
import { isOptOut, normalizeSettings, outOfHours, phoneDigits, phoneKey, phoneVariants, previewOf } from './chat.settings';
import { ChatSendService } from './chat-send.service';
import { ChatEventsService } from './chat-events.service';
import { ChatBotService } from './chat-bot.service';
import { ChatMediaService, MEDIA_TYPES } from './chat-media.service';
import { ChatTicketsService } from './chat-tickets.service';

type Json = Record<string, any>;

/** Quem escreveu: jid usado pelo WhatsApp, telefone e o @lid (quando vier). `typed` = digitado na tela, não veio do WhatsApp. */
export interface ChatWho { jid: string; phone: string | null; lid?: string | null; pushName?: string | null; typed?: boolean }

const isP2002 = (error: unknown) => (error as Prisma.PrismaClientKnownRequestError)?.code === 'P2002';

export function readMessage(message: Json | undefined): { type: string; text: string; media: Json | null } {
  const m = message ?? {};
  if (typeof m.conversation === 'string') return { type: 'text', text: m.conversation, media: null };
  if (m.extendedTextMessage) return { type: 'text', text: String(m.extendedTextMessage.text ?? ''), media: null };
  if (m.imageMessage) return { type: 'image', text: String(m.imageMessage.caption ?? ''), media: { mimetype: m.imageMessage.mimetype ?? null } };
  if (m.videoMessage) return { type: 'video', text: String(m.videoMessage.caption ?? ''), media: { mimetype: m.videoMessage.mimetype ?? null } };
  if (m.audioMessage) return { type: 'audio', text: '', media: { mimetype: m.audioMessage.mimetype ?? null, seconds: m.audioMessage.seconds ?? null, ptt: !!m.audioMessage.ptt } };
  if (m.documentMessage || m.documentWithCaptionMessage) {
    const doc = m.documentMessage ?? m.documentWithCaptionMessage?.message?.documentMessage ?? {};
    return { type: 'document', text: String(doc.caption ?? ''), media: { fileName: doc.fileName ?? doc.title ?? null, mimetype: doc.mimetype ?? null } };
  }
  if (m.stickerMessage) return { type: 'sticker', text: '', media: null };
  if (m.locationMessage) return { type: 'location', text: String(m.locationMessage.name ?? m.locationMessage.address ?? ''), media: { lat: m.locationMessage.degreesLatitude, lng: m.locationMessage.degreesLongitude } };
  if (m.contactMessage) return { type: 'contact', text: String(m.contactMessage.displayName ?? ''), media: null };
  if (m.ephemeralMessage?.message) return readMessage(m.ephemeralMessage.message);
  if (m.viewOnceMessage?.message) return readMessage(m.viewOnceMessage.message);
  return { type: 'other', text: '', media: null };
}

export { previewOf };

/** Mensagem original sem as miniaturas (só o que o Evolution precisa para baixar a mídia). */
export function slimRaw(item: Json) {
  return JSON.parse(JSON.stringify({ key: item.key, message: item.message }, (name, value) => (/thumbnail/i.test(name) ? undefined : value)));
}

const STATUS_RANK: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };
const ACK: Record<string, string> = { SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read', '2': 'sent', '3': 'delivered', '4': 'read', '5': 'read' };

/** Eventos que o Evolution manda para o webhook de cada número. */
@Injectable()
export class ChatInboundService {
  private readonly logger = new Logger(ChatInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChatChannelsService,
    private readonly send: ChatSendService,
    private readonly events: ChatEventsService,
    private readonly media: ChatMediaService,
    private readonly bot: ChatBotService,
    private readonly tickets: ChatTicketsService,
  ) {}

  async handle(channel: Chat_Channel, body: Json) {
    const event = String(body?.event ?? '').toLowerCase().replace(/_/g, '.');
    const data = body?.data;
    switch (event) {
      case 'messages.upsert':
        return { stored: await this.upsertMessages(channel, Array.isArray(data) ? data : data?.messages ?? [data]) };
      case 'send.message':
        return { stored: await this.upsertMessages(channel, [data]) };
      case 'messages.set':
        return { imported: await this.importHistory(channel, Array.isArray(data) ? data : data?.messages ?? []) };
      case 'messages.update':
        return { updated: await this.updateStatus(channel, Array.isArray(data) ? data : [data]) };
      case 'connection.update':
        await this.connection(channel, data ?? {}, body);
        return { ok: true };
      case 'qrcode.updated': {
        const qr = data?.qrcode?.base64 ?? data?.base64;
        if (qr) this.channels.rememberQr(channel.id, qr);
        return { ok: true };
      }
      default:
        return { ignored: event || 'sem evento' };
    }
  }

  private async connection(channel: Chat_Channel, data: Json, body: Json) {
    const state = String(data.state ?? '');
    if (state === 'open') {
      const jid = String(data.wuid ?? body?.sender ?? '');
      await this.channels.markConnected(channel.id, { phone: phoneDigits(jid.split('@')[0].split(':')[0]) || null, profileName: data.profileName ?? null });
      return;
    }
    if (state === 'close') {
      const code = Number(data.statusReason ?? data.lastDisconnect?.error?.output?.statusCode ?? 0);
      // 401 = saiu do aparelho vinculado; 403 = número banido/bloqueado pelo WhatsApp
      if (code === 403 || code === 402) return this.channels.markDown(channel.id, 'banido', `O WhatsApp bloqueou o número (código ${code}). Os envios foram pausados.`);
      if (code === 401) return this.channels.markDown(channel.id, 'desconectado', 'O aparelho foi desconectado pelo celular. Conecte de novo pelo QR code.');
      if (channel.status === 'conectado') return this.channels.markDown(channel.id, 'caiu', `A conexão caiu${code ? ` (código ${code})` : ''}. O servidor tenta reconectar sozinho.`);
    }
  }

  jidOf(key: Json): ChatWho | null {
    const remote = String(key?.remoteJid ?? '');
    if (!remote || remote.endsWith('@g.us') || remote === 'status@broadcast' || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) return null;
    const alt = [key?.remoteJidAlt, key?.senderPn, key?.participantPn].find((v) => typeof v === 'string' && v.includes('@s.whatsapp.net')) as string | undefined;
    const lid = [remote, key?.remoteJidAlt, key?.senderLid, key?.participantLid].find((v) => typeof v === 'string' && v.endsWith('@lid')) as string | undefined;
    const pnJid = remote.endsWith('@s.whatsapp.net') ? remote : alt;
    const phone = pnJid ? phoneKey(pnJid.split('@')[0].split(':')[0]) : null;
    return { jid: pnJid ?? remote, phone, lid: lid ?? null };
  }

  /** Telefone nas formas que o WhatsApp usa (com e sem o nono dígito), como jid. */
  private jidsOf(phone: string | null | undefined) {
    return phoneVariants(phone).map((p) => `${p}@s.whatsapp.net`);
  }

  /** O contato foi ocultado (pelo jid, @lid ou telefone, com ou sem o nono dígito)? */
  async hidden(channelId: number, who: ChatWho) {
    const phones = phoneVariants(who.phone);
    const found = await this.prisma.chat_Contact.findFirst({
      where: { channelId, hidden: true, OR: [{ externalId: { in: [who.jid, ...this.jidsOf(who.phone)] } }, ...(phones.length ? [{ phone: { in: phones } }] : []), ...(who.lid ? [{ lid: who.lid }, { externalId: who.lid }] : [])] },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * O contato que já existe para esta pessoa: pelo jid; senão pelo @lid; senão
   * pelo telefone com ou sem o nono dígito (o WhatsApp manda um, a equipe digita o outro).
   */
  private async findContact(channelId: number, who: ChatWho) {
    const exact = await this.prisma.chat_Contact.findUnique({ where: { channelId_externalId: { channelId, externalId: who.jid } } });
    if (exact) return exact;
    const phones = phoneVariants(who.phone);
    const or: Prisma.Chat_ContactWhereInput[] = [
      ...(who.lid ? [{ lid: who.lid }, { externalId: who.lid }] : []),
      ...(phones.length ? [{ externalId: { in: this.jidsOf(who.phone) } }, { phone: { in: phones } }] : []),
    ];
    if (!or.length) return null;
    // a que tem conversa mais recente primeiro (se já houver duplicada de antes)
    return this.prisma.chat_Contact.findFirst({ where: { channelId, OR: or }, orderBy: { updatedAt: 'desc' } });
  }

  /** Acha (ou cria) contato e conversa; vincula o cliente pelo telefone. */
  async contactAndConversation(channel: Chat_Channel, who: ChatWho) {
    let contact = await this.findContact(channel.id, who);
    if (!contact) {
      const customerId = who.phone ? await this.findCustomer(channel.companyId, who.phone) : null;
      contact = await this.prisma.chat_Contact
        .create({ data: { companyId: channel.companyId, channelId: channel.id, externalId: who.jid, phone: who.phone, lid: who.lid ?? null, pushName: who.pushName ?? null, customerId } })
        .catch(async (error) => {
          if (isP2002(error)) return this.prisma.chat_Contact.findUniqueOrThrow({ where: { channelId_externalId: { channelId: channel.id, externalId: who.jid } } });
          throw error;
        });
    } else {
      const data: Prisma.Chat_ContactUpdateInput = {};
      if (who.pushName && who.pushName !== contact.pushName) data.pushName = who.pushName;
      if (who.lid && contact.lid !== who.lid) data.lid = who.lid;
      if (who.phone && !contact.phone) data.phone = who.phone;
      // o jid de verdade é o que o WhatsApp mandou: troca o digitado (ou o @lid) por ele
      const real = !who.typed && who.jid.endsWith('@s.whatsapp.net') && contact.externalId !== who.jid;
      if (real) {
        if (contact.externalId.endsWith('@lid') && !contact.lid) data.lid = contact.externalId;
        data.externalId = who.jid;
        data.phone = who.phone ?? contact.phone;
      }
      if (Object.keys(data).length) {
        contact = await this.prisma.chat_Contact.update({ where: { id: contact.id }, data }).catch(async (error) => {
          if (!isP2002(error)) throw error;
          // outro contato já tem esse jid (duplicado de antes): fica como está, só sem trocar o jid
          const { externalId: _skip, ...rest } = data;
          return Object.keys(rest).length ? this.prisma.chat_Contact.update({ where: { id: contact!.id }, data: rest }) : contact!;
        });
      }
    }
    let conversation = await this.prisma.chat_Conversation.findUnique({ where: { channelId_contactId: { channelId: channel.id, contactId: contact.id } } });
    if (!conversation) {
      conversation = await this.prisma.chat_Conversation
        .create({ data: { companyId: channel.companyId, channelId: channel.id, contactId: contact.id, sectorId: channel.sectorId } })
        .catch(async (error) => {
          if ((error as Prisma.PrismaClientKnownRequestError).code === 'P2002') return this.prisma.chat_Conversation.findUniqueOrThrow({ where: { channelId_contactId: { channelId: channel.id, contactId: contact!.id } } });
          throw error;
        });
    }
    return { contact, conversation };
  }

  /**
   * Cliente cujo telefone (ou de um contato dele) é o mesmo: DDD + número, com
   * ou sem o nono dígito ("(11) 98888-7777" bate com 551188887777 do WhatsApp).
   */
  async findCustomer(companyId: number, phone: string): Promise<number | null> {
    // últimos 10 dígitos das duas formas: 1988887777 (com o 9) e 1188887777 (sem)
    const tails = [...new Set(phoneVariants(phone).map((p) => p.slice(-10)))].filter((t) => t.length === 10);
    if (!tails.length) return null;
    const rows = await this.prisma.$queryRaw<{ id: number }[]>`
      SELECT c.id FROM "Customer" c
      WHERE c."companyId" = ${companyId} AND (
        right(regexp_replace(coalesce(c.phone, ''), '\\D', '', 'g'), 10) = ANY(${tails}::text[])
        OR right(regexp_replace(coalesce(c.phone2, ''), '\\D', '', 'g'), 10) = ANY(${tails}::text[])
        OR EXISTS (SELECT 1 FROM "Customer_Contacts" cc WHERE cc."customerId" = c.id AND right(regexp_replace(coalesce(cc.phone, ''), '\\D', '', 'g'), 10) = ANY(${tails}::text[]))
      )
      ORDER BY c.id LIMIT 1`.catch(() => []);
    return rows[0]?.id ?? null;
  }

  private async upsertMessages(channel: Chat_Channel, items: Json[]) {
    let stored = 0;
    for (const item of items) {
      if (!item?.key?.id) continue;
      const who = this.jidOf(item.key);
      if (!who) continue;
      const exists = await this.prisma.chat_Message.findUnique({ where: { externalId: item.key.id } });
      if (exists) continue;
      const fromMe = item.key.fromMe === true;
      const { type, text, media } = readMessage(item.message);
      if (type === 'other' && !text) continue; // reações, protocolo, edições
      const sentAt = item.messageTimestamp ? new Date(Number(item.messageTimestamp) * (Number(item.messageTimestamp) < 1e12 ? 1000 : 1)) : new Date();
      if (await this.hidden(channel.id, who)) continue; // contato oculto: nada é gravado
      const { contact, conversation } = await this.contactAndConversation(channel, { ...who, pushName: fromMe ? null : item.pushName });
      // eco do que o sistema está mandando agora (chegou antes da resposta do envio): não é "resposta pelo celular"
      if (fromMe && (await this.claimEcho(conversation.id, String(item.key.id), type, text))) continue;
      const hasFile = MEDIA_TYPES.includes(type);
      let created;
      try {
        created = await this.prisma.chat_Message.create({
          data: {
            companyId: channel.companyId, channelId: channel.id, conversationId: conversation.id,
            direction: fromMe ? 'out' : 'in', type, text, media: hasFile ? { ...(media ?? {}), state: 'pending', raw: slimRaw(item) } : media ?? undefined, externalId: item.key.id,
            status: fromMe ? 'sent' : 'received', origin: fromMe ? 'phone' : 'webhook', sentAt,
          },
        });
      } catch (error) {
        if (isP2002(error)) continue;
        throw error;
      }
      stored++;
      const reopened = !fromMe && conversation.status === 'resolvida';
      await this.prisma.chat_Conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: sentAt, lastMessagePreview: previewOf(type, text), lastDirection: fromMe ? 'out' : 'in',
          ...(fromMe ? { unread: 0 } : { unread: { increment: 1 }, status: 'aberta' }),
          ...(reopened ? { resolvedAt: null, sectorId: conversation.sectorId ?? channel.sectorId } : {}),
        },
      });
      // cliente escreveu: conversa nova ou que voltou ganha atendimento (protocolo)
      if (!fromMe && (reopened || !conversation.ticketId)) {
        const sectorId = conversation.sectorId ?? channel.sectorId;
        await this.tickets.open({ ...conversation, sectorId }, reopened ? 'volta' : 'entrada', { sectorId, assignedUserId: conversation.assignedUserId });
      }
      if (hasFile) this.media.fetchWhatsApp(created.id);
      if (fromMe) await this.bot.onHumanReply(conversation.id, null); // respondeu pelo celular
      this.events.emit({
        companyId: channel.companyId, kind: 'message', channelId: channel.id, conversationId: conversation.id, assignedUserId: conversation.assignedUserId,
        inbound: !fromMe, contactName: contact.name || contact.pushName || contact.phone, preview: previewOf(type, text),
      });
      if (!fromMe) {
        const optOut = type === 'text' && isOptOut(text);
        await this.prisma.chat_Contact.update({
          where: { id: contact.id },
          data: { ...(contact.firstInboundAt ? {} : { firstInboundAt: sentAt }), ...(optOut && !contact.optOut ? { optOut: true, optOutAt: new Date() } : {}) },
        });
        if (!optOut && !contact.optOut) {
          await this.outOfHoursReply(channel, conversation.id, contact.id);
          this.bot.onInbound(conversation.id, created.id);
        }
        if (optOut && !contact.optOut) {
          await this.prisma.chat_Message.create({
            data: { companyId: channel.companyId, channelId: channel.id, conversationId: conversation.id, direction: 'note', type: 'text', status: 'sent', origin: 'system', text: 'O cliente pediu para não receber mais mensagens. Os envios para este contato foram travados.' },
          });
        }
      }
    }
    return stored;
  }

  /**
   * O Evolution avisa pelo webhook a mensagem que acabou de sair quase junto da
   * resposta do envio, às vezes antes. Se há uma mensagem do sistema "enviando"
   * nesta conversa com o mesmo conteúdo (o texto chega com a assinatura na
   * frente), o aviso é dela: só guarda o id do WhatsApp.
   */
  private async claimEcho(conversationId: number, externalId: string, type: string, text: string) {
    const inflight = await this.prisma.chat_Message.findMany({ where: { conversationId, direction: 'out', status: 'sending', externalId: null }, orderBy: { id: 'asc' }, take: 5 });
    const echo = inflight.find((m) => m.type === type && (type !== 'text' || text === m.text || text.endsWith(`\n${m.text}`)));
    if (!echo) return false;
    try {
      const done = await this.prisma.chat_Message.updateMany({ where: { id: echo.id, externalId: null }, data: { externalId } });
      return done.count > 0;
    } catch (error) {
      if (isP2002(error)) return true;
      throw error;
    }
  }

  /**
   * Histórico que o WhatsApp manda logo que o número conecta. Entra quieto:
   * só os últimos `historyDays` dias, sem grupos nem contatos ocultos, sem
   * "não lidas", sem resposta automática; conversa que só tem histórico
   * entra resolvida. Mídia fica para baixar quando alguém tocar nela.
   */
  async importHistory(channel: Chat_Channel, items: Json[]) {
    if (!channel.historyDays || !Array.isArray(items) || !items.length) return 0;
    const cutoff = Date.now() - channel.historyDays * 86400000;
    const groups = new Map<string, { who: { jid: string; phone: string | null }; pushName: string | null; items: Json[] }>();
    for (const item of items) {
      if (!item?.key?.id) continue;
      const who = this.jidOf(item.key);
      if (!who) continue;
      const ts = Number(item.messageTimestamp ?? 0);
      const at = ts ? ts * (ts < 1e12 ? 1000 : 1) : 0;
      if (!at || at < cutoff) continue;
      const group = groups.get(who.jid) ?? { who, pushName: null, items: [] };
      if (!item.key.fromMe && item.pushName) group.pushName = item.pushName;
      group.items.push(item);
      groups.set(who.jid, group);
    }
    let imported = 0;
    for (const { who, pushName, items: list } of groups.values()) {
      if (await this.hidden(channel.id, who)) continue;
      const { contact, conversation } = await this.contactAndConversation(channel, { ...who, pushName });
      const rows = list.map((item) => {
        const { type, text, media } = readMessage(item.message);
        if (type === 'other' && !text) return null;
        const ts = Number(item.messageTimestamp);
        const fromMe = item.key.fromMe === true;
        const hasFile = MEDIA_TYPES.includes(type);
        return {
          companyId: channel.companyId, channelId: channel.id, conversationId: conversation.id, direction: fromMe ? 'out' : 'in', type, text,
          media: hasFile ? { ...(media ?? {}), state: 'history', raw: slimRaw(item) } : (media ?? undefined),
          externalId: String(item.key.id), status: fromMe ? 'sent' : 'received', origin: 'history', sentAt: new Date(ts * (ts < 1e12 ? 1000 : 1)),
        };
      }).filter((row): row is NonNullable<typeof row> => !!row);
      if (!rows.length) continue;
      const done = await this.prisma.chat_Message.createMany({ data: rows as any, skipDuplicates: true });
      imported += done.count;
      const last = rows.reduce((a, b) => (a.sentAt > b.sentAt ? a : b));
      const firstIn = rows.filter((r) => r.direction === 'in').reduce<Date | null>((a, r) => (!a || r.sentAt < a ? r.sentAt : a), null);
      const live = await this.prisma.chat_Message.count({ where: { conversationId: conversation.id, origin: { not: 'history' } } });
      const newer = !conversation.lastMessageAt || last.sentAt > conversation.lastMessageAt;
      await this.prisma.chat_Conversation.update({
        where: { id: conversation.id },
        data: {
          ...(newer ? { lastMessageAt: last.sentAt, lastMessagePreview: previewOf(last.type, last.text), lastDirection: last.direction } : {}),
          ...(live ? {} : { status: 'resolvida', resolvedAt: new Date(), unread: 0 }),
        },
      });
      if (firstIn && (!contact.firstInboundAt || firstIn < contact.firstInboundAt)) {
        await this.prisma.chat_Contact.update({ where: { id: contact.id }, data: { firstInboundAt: firstIn } });
      }
    }
    if (imported) this.events.emit({ companyId: channel.companyId, kind: 'conversation', channelId: channel.id });
    return imported;
  }

  /** Fora do horário: manda a mensagem configurada, no máximo uma vez a cada 12 h por conversa. */
  private async outOfHoursReply(channel: Chat_Channel, conversationId: number, contactId: number) {
    const settings = normalizeSettings(channel.settings);
    const text = settings.horario.mensagemFora.trim();
    if (!text || !outOfHours(settings)) return;
    if (settings.bot.foraDoHorario && channel.defaultBotId) return; // o bot assume fora do horário
    const recent = await this.prisma.chat_Message.count({ where: { conversationId, origin: 'auto', sentAt: { gte: new Date(Date.now() - 12 * 3600000) } } });
    if (recent) return;
    const contact = await this.prisma.chat_Contact.findUniqueOrThrow({ where: { id: contactId } });
    try {
      await this.send.enqueue({ channel, conversationId, contact, text, origin: 'auto' });
    } catch (error) {
      this.logger.warn(`Mensagem fora do horário não saiu: ${(error as Error).message}`);
    }
  }

  private async updateStatus(channel: Chat_Channel, items: Json[]) {
    let updated = 0;
    for (const item of items) {
      const id = item?.keyId ?? item?.key?.id ?? item?.messageId;
      const raw = String(item?.status ?? item?.update?.status ?? '');
      const status = ACK[raw];
      if (!id || !status) continue;
      const message = await this.prisma.chat_Message.findFirst({ where: { externalId: String(id), channelId: channel.id } });
      if (!message || message.direction !== 'out') continue;
      if ((STATUS_RANK[status] ?? 0) <= (STATUS_RANK[message.status] ?? 0)) continue;
      await this.prisma.chat_Message.update({ where: { id: message.id }, data: { status } });
      this.events.emit({ companyId: channel.companyId, kind: 'status', channelId: channel.id, conversationId: message.conversationId });
      updated++;
    }
    return updated;
  }
}
