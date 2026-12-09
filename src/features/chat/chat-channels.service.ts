import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { EvolutionProvider, ProviderError } from './providers/evolution.provider';
import { ChatEventsService } from './chat-events.service';
import { ChatInstagramService } from './chat-instagram.service';
import { ChatMedia, ChatMediaService } from './chat-media.service';
import { TAG_COLORS } from './chat-library.service';
import { Prisma } from '@prisma/client';
import { ChatSectorsService } from './chat-sectors.service';
import { BOT_MODES, phoneDigits, TERMS, TERMS_VERSION, normalizeSettings, spDayStart, phoneKey, phoneVariants } from './chat.settings';

export interface ChatActor { userId: number; companyId: number; permissions: string[] }

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const COLORS = ['#149E5E', '#3E6F98', '#F0C419', '#E52127', '#78716C'];

/** Canais = números de WhatsApp conectados (cada um com setor, bot, equipe e limites). */
@Injectable()
export class ChatChannelsService {
  private readonly logger = new Logger(ChatChannelsService.name);
  /** Último QR recebido pelo webhook (o Evolution troca a cada ~40 s). */
  private readonly qrCache = new Map<number, { qr: string; at: number }>();

  constructor(private readonly prisma: PrismaService, private readonly provider: EvolutionProvider, private readonly events: ChatEventsService, private readonly instagram: ChatInstagramService, private readonly media: ChatMediaService, private readonly sectors: ChatSectorsService) {}

  webhookUrl(channelId: number): string {
    const base = (process.env.CHAT_WEBHOOK_BASE || process.env.WEBHOOK_URL || 'https://api.worksafebrasil.com.br').replace(/\/+$/, '');
    return `${base}/chat/webhook/evolution/${channelId}`;
  }

  async meta(companyId: number) {
    const [bots, users, sectors, flows] = await Promise.all([
      this.prisma.ai_Bot.findMany({ where: { companyId, active: true } as any, select: { id: true, name: true, persona: true, role: true, avatar: true, key: true }, orderBy: { name: 'asc' } }).catch(() => []),
      this.prisma.user.findMany({ where: { companyId, active: true } as any, select: { id: true, name: true, imageUrl: true } as any, orderBy: { name: 'asc' } }).catch(() => []),
      this.sectors.options(companyId),
      this.prisma.chat_Flow.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, name: true, version: true }, orderBy: { id: 'asc' } }),
    ]);
    return { flows: flows.map((f) => ({ id: f.id, name: f.name, published: f.version > 0 })), sectors, botModes: BOT_MODES, terms: TERMS, defaults: normalizeSettings({}), bots, users, serverReady: this.provider.ready(), tagColors: TAG_COLORS };
  }

  private async load(companyId: number, id: number) {
    const channel = await this.prisma.chat_Channel.findFirst({ where: { id, companyId, active: true }, include: { members: { select: { userId: true } } } });
    if (!channel) throw new NotFoundException('Número não encontrado');
    return channel;
  }

  private view(channel: Awaited<ReturnType<ChatChannelsService['load']>>, stats?: { sentToday: number; newToday: number; open: number; unread: number }) {
    const { webhookTokenHash, termsAcceptedIp, members, settings, cloudConfig, ...rest } = channel as any;
    return { ...rest, settings: normalizeSettings(settings), memberIds: (members ?? []).map((m: { userId: number }) => m.userId), termsOk: channel.termsVersion === TERMS_VERSION, stats };
  }

  private async stats(channelIds: number[]) {
    if (!channelIds.length) return new Map<number, { sentToday: number; newToday: number; open: number; unread: number }>();
    const day = spDayStart();
    const [sent, open] = await Promise.all([
      this.prisma.chat_Message.groupBy({ by: ['channelId'], where: { channelId: { in: channelIds }, direction: 'out', status: { in: ['sent', 'delivered', 'read'] }, sentAt: { gte: day } }, _count: true }),
      this.prisma.chat_Conversation.groupBy({ by: ['channelId'], where: { channelId: { in: channelIds }, status: { not: 'resolvida' } }, _count: true, _sum: { unread: true } }),
    ]);
    const fresh = await this.prisma.$queryRaw<{ channelId: number; n: bigint }[]>`
      SELECT c."channelId", COUNT(*)::bigint AS n FROM "Chat_Contact" c
      WHERE c."channelId" = ANY(${channelIds}) AND c."firstInboundAt" IS NULL
        AND EXISTS (SELECT 1 FROM "Chat_Message" m JOIN "Chat_Conversation" v ON v.id = m."conversationId"
                    WHERE v."contactId" = c.id AND m.direction = 'out' AND m.status <> 'failed' AND m."sentAt" >= ${day})
      GROUP BY c."channelId"`;
    const map = new Map<number, { sentToday: number; newToday: number; open: number; unread: number }>();
    for (const id of channelIds) map.set(id, { sentToday: 0, newToday: 0, open: 0, unread: 0 });
    for (const row of sent) map.get(row.channelId)!.sentToday = row._count;
    for (const row of open) Object.assign(map.get(row.channelId)!, { open: row._count, unread: row._sum.unread ?? 0 });
    for (const row of fresh) map.get(row.channelId)!.newToday = Number(row.n);
    return map;
  }

  async list(actor: ChatActor) {
    // a conta do Instagram conectada em Bots → Conectores vira um canal sozinha
    await this.instagram.ensureChannel(actor.companyId).catch((error) => this.logger.warn(`Canal do Instagram: ${error?.message}`));
    const all = actor.permissions.includes('todas_conversas') || actor.permissions.includes('canais_conversas');
    const channels = await this.prisma.chat_Channel.findMany({
      where: { companyId: actor.companyId, active: true, ...(all ? {} : { OR: [{ members: { some: { userId: actor.userId } } }, { sector: { members: { some: { userId: actor.userId } } } }] }) },
      include: { members: { select: { userId: true } } },
      orderBy: { id: 'asc' },
    });
    const [stats, bots] = await Promise.all([this.stats(channels.map((c) => c.id)), this.botStats(actor.companyId, channels.map((c) => c.id))]);
    return channels.map((c) => ({ ...this.view(c, stats.get(c.id)), botStats: bots.get(c.id) ?? null }));
  }

  async get(actor: ChatActor, id: number) {
    const channel = await this.load(actor.companyId, id);
    const [stats, bots] = await Promise.all([this.stats([id]), this.botStats(actor.companyId, [id])]);
    return { ...this.view(channel, stats.get(id)), botStats: bots.get(id) ?? null };
  }

  /** Aproveitamento dos rascunhos do bot (30 dias): enviados como estavam, editados, descartados. */
  private async botStats(companyId: number, ids: number[]) {
    const out = new Map<number, { total: number; enviada: number; editada: number; descartada: number; ignorada: number }>();
    if (!ids.length) return out;
    const rows = await this.prisma.chat_BotSuggestion.groupBy({
      by: ['channelId', 'status'], where: { companyId, channelId: { in: ids }, createdAt: { gte: new Date(Date.now() - 30 * 86400000) }, status: { notIn: ['pendente', 'antiga'] } }, _count: { _all: true },
    });
    for (const r of rows) {
      const entry = out.get(r.channelId) ?? { total: 0, enviada: 0, editada: 0, descartada: 0, ignorada: 0 };
      if (r.status in entry) (entry as any)[r.status] += r._count._all;
      entry.total += r._count._all;
      out.set(r.channelId, entry);
    }
    return out;
  }

  private clean(body: Record<string, unknown>, partial: boolean) {
    const data: Record<string, unknown> = {};
    if (!partial || body.name !== undefined) {
      const name = String(body.name ?? '').trim();
      if (!name) throw new BadRequestException('Dê um nome para o número (ex.: WhatsApp Serviços).');
      data.name = name.slice(0, 120);
    }
    if (body.sectorId !== undefined) {
      if (!body.sectorId) throw new BadRequestException('Escolha o setor para onde as conversas deste número vão.');
      data.sectorId = Number(body.sectorId);
    }
    if (body.botMode !== undefined) {
      if (!BOT_MODES.some((m) => m.id === body.botMode)) throw new BadRequestException('Modo do bot inválido');
      data.botMode = body.botMode;
    }
    if (body.defaultBotId !== undefined) data.defaultBotId = body.defaultBotId ? Number(body.defaultBotId) : null;
    if (body.entry !== undefined) {
      if (!['direto', 'trilha'].includes(String(body.entry))) throw new BadRequestException('Entrada inválida');
      data.entry = String(body.entry);
    }
    if (body.flowId !== undefined) data.flowId = body.flowId ? Number(body.flowId) : null;
    if (body.color !== undefined) data.color = /^#[0-9a-f]{6}$/i.test(String(body.color)) ? String(body.color) : null;
    if (body.settings !== undefined) data.settings = normalizeSettings(body.settings) as any;
    if (body.historyDays !== undefined) data.historyDays = Math.min(90, Math.max(0, Math.round(Number(body.historyDays) || 0)));
    return data;
  }

  private async saveMembers(companyId: number, channelId: number, memberIds: unknown) {
    if (!Array.isArray(memberIds)) return;
    const ids = [...new Set(memberIds.map(Number).filter((n) => n > 0))];
    const valid = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids }, companyId }, select: { id: true } }) : [];
    await this.prisma.chat_ChannelMember.deleteMany({ where: { channelId } });
    if (valid.length) await this.prisma.chat_ChannelMember.createMany({ data: valid.map((u) => ({ channelId, userId: u.id })) });
  }

  private async assertBot(companyId: number, botId: unknown) {
    if (!botId) return;
    const bot = await this.prisma.ai_Bot.findFirst({ where: { id: Number(botId), companyId } });
    if (!bot) throw new BadRequestException('Bot não encontrado');
  }

  /** Aceita também o código do setor (`sector: 'financeiro'`), como antes dos setores cadastrados. */
  private async sectorKey(companyId: number, body: Record<string, unknown>) {
    if (body.sectorId !== undefined || !body.sector) return body;
    const sector = await this.sectors.byKey(companyId, String(body.sector));
    if (!sector) throw new BadRequestException('Setor inválido');
    return { ...body, sectorId: sector.id };
  }

  /** Entrada pela trilha: precisa de uma trilha publicada da empresa. */
  private async assertEntry(companyId: number, data: Record<string, unknown>, current?: { entry: string; flowId: number | null }) {
    const entry = (data.entry ?? current?.entry ?? 'direto') as string;
    const flowId = (data.flowId !== undefined ? data.flowId : current?.flowId ?? null) as number | null;
    if (entry !== 'trilha') return;
    if (!flowId) throw new BadRequestException('Escolha a trilha de entrada do número.');
    const flow = await this.prisma.chat_Flow.findFirst({ where: { id: flowId, companyId, inactiveAt: null } });
    if (!flow) throw new BadRequestException('Trilha não encontrada.');
    if (!flow.published) throw new BadRequestException('Publique a trilha antes de usar num número.');
  }

  async create(actor: ChatActor, body: Record<string, unknown>) {
    body = await this.sectorKey(actor.companyId, body);
    const data = this.clean(body, false);
    await this.assertBot(actor.companyId, data.defaultBotId);
    await this.assertEntry(actor.companyId, data);
    if (data.sectorId) await this.sectors.assert(actor.companyId, data.sectorId);
    else data.sectorId = await this.sectors.fallback(actor.companyId);
    const count = await this.prisma.chat_Channel.count({ where: { companyId: actor.companyId } });
    const channel = await this.prisma.chat_Channel.create({
      data: { companyId: actor.companyId, type: 'whatsapp', provider: 'evolution', color: COLORS[count % COLORS.length], settings: normalizeSettings({}) as any, ...data } as any,
    });
    await this.saveMembers(actor.companyId, channel.id, body.memberIds ?? [actor.userId]);
    return this.get(actor, channel.id);
  }

  async update(actor: ChatActor, id: number, body: Record<string, unknown>) {
    const current = await this.load(actor.companyId, id);
    body = await this.sectorKey(actor.companyId, body);
    const data = this.clean(body, true);
    await this.assertBot(actor.companyId, data.defaultBotId);
    await this.assertEntry(actor.companyId, data, current);
    if (data.sectorId) await this.sectors.assert(actor.companyId, data.sectorId);
    await this.prisma.chat_Channel.update({ where: { id }, data: data as any });
    if (body.memberIds !== undefined) await this.saveMembers(actor.companyId, id, body.memberIds);
    return this.get(actor, id);
  }

  async remove(actor: ChatActor, id: number) {
    const channel = await this.load(actor.companyId, id);
    if (channel.instanceName && this.provider.ready()) await this.provider.remove(channel.instanceName);
    await this.prisma.chat_Channel.update({ where: { id }, data: { active: false, status: 'desconectado', instanceName: null, webhookTokenHash: null } });
    return { ok: true };
  }

  // ---------------------------------------------------------------- conexão

  /**
   * Aceita o termo (se ainda não aceito nesta versão), cria a conexão no
   * Evolution se preciso e devolve o QR code ou, com `phone`, o código de
   * pareamento.
   */
  private notInstagram(channel: { type: string }) {
    if (channel.type === 'instagram') throw new BadRequestException('A conta do Instagram se conecta e desconecta em Bots → Conectores.');
  }

  async connect(actor: ChatActor, id: number, body: { acceptTerms?: unknown; phone?: unknown }, ip: string | null) {
    const channel = await this.load(actor.companyId, id);
    this.notInstagram(channel);
    if (channel.provider === 'cloud' && channel.status === 'conectado') throw new BadRequestException('Este número está ligado pelo WhatsApp oficial. Desconecte primeiro para usar o QR code.');
    if (channel.provider === 'cloud') await this.prisma.chat_Channel.update({ where: { id }, data: { provider: 'evolution' } });
    if (channel.termsVersion !== TERMS_VERSION) {
      if (body.acceptTerms !== true) throw new BadRequestException('Para conectar, aceite o termo de uso do WhatsApp não oficial.');
      await this.prisma.chat_Channel.update({ where: { id }, data: { termsVersion: TERMS_VERSION, termsAcceptedAt: new Date(), termsAcceptedByUserId: actor.userId, termsAcceptedIp: ip?.slice(0, 64) ?? null } });
    }
    if (channel.status === 'conectado') return this.qr(actor, id);

    let instanceName = channel.instanceName;
    const secret = randomBytes(24).toString('hex');
    const webhook = { url: this.webhookUrl(id), secret };
    try {
      if (!instanceName || !(await this.provider.exists(instanceName))) {
        instanceName = `ws-${actor.companyId}-${id}-${randomBytes(3).toString('hex')}`;
        await this.provider.createInstance(instanceName, webhook);
      } else {
        await this.provider.setWebhook(instanceName, webhook);
      }
      await this.prisma.chat_Channel.update({ where: { id }, data: { instanceName, webhookTokenHash: sha(secret), status: 'aguardando', statusReason: null, statusAt: new Date() } });
      await this.logStatus(channel, 'aguardando', null);
      const phone = body.phone ? String(body.phone).replace(/\D/g, '') : '';
      if (body.phone !== undefined && phone.length < 12) throw new BadRequestException('Digite o número com DDD e o 55 na frente (ex.: 55 11 91234-5678).');
      const result = await this.provider.connect(instanceName, phone || undefined);
      if (result.qr) this.qrCache.set(id, { qr: result.qr, at: Date.now() });
      if (result.state === 'open') return this.markConnected(id);
      return { status: 'aguardando', qr: result.qr, pairingCode: result.pairingCode };
    } catch (error) {
      if (error instanceof ProviderError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  /** A tela pergunta a cada 2 s: conectou? Qual o QR atual? */
  async qr(actor: ChatActor, id: number) {
    const channel = await this.load(actor.companyId, id);
    this.notInstagram(channel);
    if (channel.status === 'conectado') return { status: 'conectado', phone: channel.phone, profileName: channel.profileName, qr: null };
    if (!channel.instanceName) return { status: channel.status, qr: null };
    const state = await this.provider.state(channel.instanceName).catch(() => 'close' as const);
    if (state === 'open') return this.markConnected(id);
    const cached = this.qrCache.get(id);
    return { status: channel.status, qr: cached && Date.now() - cached.at < 60000 ? cached.qr : null, reason: channel.statusReason };
  }

  rememberQr(channelId: number, qr: string) {
    this.qrCache.set(channelId, { qr, at: Date.now() });
  }

  async markConnected(id: number, info: { phone?: string | null; profileName?: string | null } = {}) {
    this.qrCache.delete(id);
    const before = await this.prisma.chat_Channel.findUnique({ where: { id }, select: { status: true, companyId: true, id: true } });
    const channel = await this.prisma.chat_Channel.update({
      where: { id },
      data: { status: 'conectado', statusReason: null, statusAt: new Date(), connectedAt: new Date(), ...(info.phone ? { phone: info.phone } : {}), ...(info.profileName ? { profileName: info.profileName } : {}) },
    });
    if (before) await this.logStatus(before, 'conectado', null);
    this.events.emit({ companyId: channel.companyId, kind: 'channel', channelId: id, channelStatus: 'conectado', changed: before?.status !== 'conectado' });
    return { status: 'conectado', phone: channel.phone, profileName: channel.profileName, qr: null };
  }

  async markDown(id: number, status: 'caiu' | 'banido' | 'desconectado', reason: string) {
    const before = await this.prisma.chat_Channel.findUnique({ where: { id }, select: { status: true, companyId: true, id: true } });
    const channel = await this.prisma.chat_Channel.update({ where: { id }, data: { status, statusReason: reason, statusAt: new Date() } });
    if (before) await this.logStatus(before, status, reason);
    this.events.emit({ companyId: channel.companyId, kind: 'channel', channelId: id, channelStatus: status, channelName: channel.name, changed: before?.status !== status });
    if (status === 'banido') {
      await this.prisma.chat_Message.updateMany({ where: { channelId: id, status: 'queued' }, data: { status: 'failed', error: 'Número bloqueado pelo WhatsApp: envios pausados.' } });
    }
  }

  /** Guarda a troca de status no histórico (só quando muda). */
  private async logStatus(before: { id: number; companyId: number; status: string }, status: string, reason: string | null) {
    if (before.status === status) return;
    await this.prisma.chat_ChannelEvent.create({ data: { companyId: before.companyId, channelId: before.id, status, reason: reason?.slice(0, 1000) ?? null } }).catch((error) => this.logger.warn(`Histórico do número: ${error?.message}`));
  }

  async disconnect(actor: ChatActor, id: number) {
    const channel = await this.load(actor.companyId, id);
    this.notInstagram(channel);
    if (channel.instanceName && this.provider.ready()) await this.provider.logout(channel.instanceName);
    await this.prisma.chat_Channel.update({ where: { id }, data: { status: 'desconectado', statusReason: 'Desconectado pelo sistema', statusAt: new Date() } });
    await this.logStatus(channel, 'desconectado', 'Desconectado pelo sistema');
    return { ok: true };
  }

  // ---------------------------------------------------------------- contatos ocultos

  /**
   * Oculta um contato (assunto pessoal): apaga a conversa, as mensagens e os
   * arquivos dele do sistema e, daqui para frente, nada dele é gravado.
   */
  async hideContact(contactId: number, userId: number) {
    const contact = await this.prisma.chat_Contact.update({ where: { id: contactId }, data: { hidden: true, hiddenAt: new Date(), hiddenByUserId: userId, customerId: null } });
    const conversations = await this.prisma.chat_Conversation.findMany({ where: { contactId }, select: { id: true } });
    const ids = conversations.map((c) => c.id);
    if (ids.length) {
      const files = await this.prisma.chat_Message.findMany({ where: { conversationId: { in: ids }, media: { not: Prisma.DbNull } }, select: { media: true } });
      await this.prisma.chat_Message.deleteMany({ where: { conversationId: { in: ids } } });
      await this.prisma.chat_Conversation.deleteMany({ where: { id: { in: ids } } });
      await this.media.remove(files.map((f) => (f.media as ChatMedia | null)?.key).filter((k): k is string => !!k));
    }
    this.events.emit({ companyId: contact.companyId, kind: 'conversation', channelId: contact.channelId, conversationId: ids[0] ?? null });
    return contact;
  }

  async hiddenList(actor: ChatActor, id: number) {
    await this.load(actor.companyId, id);
    const rows = await this.prisma.chat_Contact.findMany({ where: { channelId: id, hidden: true }, orderBy: { hiddenAt: 'desc' }, select: { id: true, name: true, pushName: true, phone: true, externalId: true, hiddenAt: true } });
    return rows;
  }

  /** Oculta pelo número, antes mesmo de a pessoa escrever. */
  async hidePhone(actor: ChatActor, id: number, body: { phone?: unknown; name?: unknown }) {
    const channel = await this.load(actor.companyId, id);
    if (channel.type !== 'whatsapp') throw new BadRequestException('No Instagram, oculte pela própria conversa.');
    const phone = phoneKey(String(body.phone ?? ''));
    if (phone.length < 12 || phone.length > 13) throw new BadRequestException('Digite o celular com DDD (ex.: 11 91234-5678).');
    const jid = `${phone}@s.whatsapp.net`;
    // com e sem o nono dígito: o WhatsApp pode identificar a pessoa de um jeito ou de outro
    const phones = phoneVariants(phone);
    const found = await this.prisma.chat_Contact.findMany({ where: { channelId: id, OR: [{ externalId: { in: phones.map((p) => `${p}@s.whatsapp.net`) } }, { phone: { in: phones } }] } });
    if (!found.length) {
      found.push(await this.prisma.chat_Contact.create({ data: { companyId: actor.companyId, channelId: id, externalId: jid, phone, name: body.name ? String(body.name).slice(0, 160) : null } }));
    }
    for (const contact of found) await this.hideContact(contact.id, actor.userId);
    return this.hiddenList(actor, id);
  }

  /** Volta a aparecer (só o que chegar daqui para frente; o que foi apagado não volta). */
  async unhide(actor: ChatActor, id: number, contactId: number) {
    await this.load(actor.companyId, id);
    const done = await this.prisma.chat_Contact.updateMany({ where: { id: contactId, channelId: id, hidden: true }, data: { hidden: false, hiddenAt: null, hiddenByUserId: null } });
    if (!done.count) throw new NotFoundException('Contato oculto não encontrado');
    return this.hiddenList(actor, id);
  }

  /** Confere o segredo que o Evolution manda no cabeçalho do webhook. */
  async channelForWebhook(id: number, secret: unknown) {
    if (typeof secret !== 'string' || !secret) return null;
    const channel = await this.prisma.chat_Channel.findFirst({ where: { id, active: true } });
    if (!channel?.webhookTokenHash || channel.webhookTokenHash !== sha(secret)) return null;
    return channel;
  }
}
