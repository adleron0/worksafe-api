import { Injectable } from '@nestjs/common';
import { CacheService } from 'src/common/cache/cache.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { AiEventsService } from './ai-events.service';

/**
 * Quem está online e em que área do sistema (escritório dos bots).
 *
 * Cada tela manda a página atual a cada 30 s e na troca de rota. Fica no Redis,
 * num hash por empresa; quem não manda há 90 s some. Guardamos só a área
 * ("/comercial/propostas"): números e ids saem antes, então ninguém vê o
 * registro que o colega abriu. Quem marcou "invisível" não aparece.
 */

const STALE_MS = 90_000;
const COLORS = ['#149E5E', '#2563EB', '#D97706', '#7C3AED', '#DB2777', '#0891B2', '#65A30D', '#DC2626'];

export interface PresenceActor { userId: number; companyId: number }

/** "/comercial/propostas/42/editar" → "/comercial/propostas/editar" (só segmentos de texto, até 3). */
export function areaOf(raw: unknown): string | null {
  const path = String(raw ?? '').split(/[?#]/)[0].trim();
  if (!path.startsWith('/')) return null;
  const parts = path.split('/').filter((part) => /^[a-z][a-z0-9_-]{0,40}$/.test(part)).slice(0, 3);
  return parts.length ? `/${parts.join('/')}` : '/';
}

const initialsOf = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
};

@Injectable()
export class PresenceService {
  constructor(private readonly cache: CacheService, private readonly prisma: PrismaService, private readonly events: AiEventsService) {}

  private key(companyId: number) {
    return `presence:${companyId}`;
  }

  async beat(actor: PresenceActor, rawPath: unknown) {
    const path = areaOf(rawPath);
    if (!path || !actor.userId || !actor.companyId) return { ok: false };
    const user = await this.prisma.user.findFirst({ where: { id: actor.userId, companyId: actor.companyId }, select: { presenceHidden: true } });
    if (!user) return { ok: false };
    const redis = this.cache.client();
    const key = this.key(actor.companyId);
    if (user.presenceHidden) {
      if (await redis.hdel(key, String(actor.userId)).catch(() => 0)) this.events.emit({ type: 'presence', companyId: actor.companyId, userId: actor.userId });
      return { ok: true, hidden: true };
    }
    const before = await redis.hget(key, String(actor.userId)).catch(() => null);
    let prev: { path?: string; at?: number } | null = null;
    try { prev = before ? JSON.parse(before) : null; } catch { prev = null; }
    await redis.hset(key, String(actor.userId), JSON.stringify({ path, at: Date.now() }));
    await redis.expire(key, 3600);
    // chegou agora (ou voltou depois de sumir) ou mudou de área: avisa os escritórios abertos
    if (!prev || prev.path !== path || Date.now() - (prev.at ?? 0) > STALE_MS) this.events.emit({ type: 'presence', companyId: actor.companyId, userId: actor.userId });
    return { ok: true, hidden: false };
  }

  async leave(actor: PresenceActor) {
    const removed = await this.cache.client().hdel(this.key(actor.companyId), String(actor.userId)).catch(() => 0);
    if (removed) this.events.emit({ type: 'presence', companyId: actor.companyId, userId: actor.userId });
    return { ok: true };
  }

  async setHidden(actor: PresenceActor, hidden: unknown) {
    const value = hidden === true || hidden === 'true';
    await this.prisma.user.updateMany({ where: { id: actor.userId, companyId: actor.companyId }, data: { presenceHidden: value } });
    if (value) await this.leave(actor);
    return { hidden: value };
  }

  /**
   * Colegas online agora (sem você). Usuário limitado a CNPJs só vê quem
   * trabalha em algum deles (ou em todos). Só nome, iniciais, cor e área.
   */
  async list(actor: PresenceActor) {
    const raw = await this.cache.client().hgetall(this.key(actor.companyId)).catch(() => ({} as Record<string, string>));
    const now = Date.now();
    const online = new Map<number, string>();
    for (const [id, value] of Object.entries(raw ?? {})) {
      try {
        const entry = JSON.parse(value) as { path: string; at: number };
        if (now - entry.at <= STALE_MS && Number(id) !== actor.userId) online.set(Number(id), entry.path);
      } catch { /* entrada inválida */ }
    }
    const me = await this.prisma.user.findFirst({ where: { id: actor.userId, companyId: actor.companyId }, select: { entityIds: true, presenceHidden: true } });
    if (!online.size) return { me: { hidden: !!me?.presenceHidden }, people: [] };
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...online.keys()] }, companyId: actor.companyId, active: true, presenceHidden: false },
      select: { id: true, name: true, entityIds: true },
    });
    const limited = me?.entityIds?.length ? new Set(me.entityIds) : null;
    const people = users
      .filter((user) => !limited || !user.entityIds.length || user.entityIds.some((id) => limited.has(id)))
      .map((user) => ({ userId: user.id, name: user.name.split(/\s+/)[0], initials: initialsOf(user.name), color: COLORS[user.id % COLORS.length], path: online.get(user.id)! }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { me: { hidden: !!me?.presenceHidden }, people };
  }
}
