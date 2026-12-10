import {
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  Req,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { Permissions } from './decorators/permissions.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { AuthCacheService } from 'src/common/cache/auth-cache.service';
import { SessionActivityService } from './session-activity.service';

/** Mexeu nos últimos 5 min = "agora" na tela. */
const ONLINE_MS = 5 * 60 * 1000;

type Status = 'active' | 'ended' | 'expired';

function statusOf(s: { inactiveAt: Date | null; expires: Date }, now: Date): Status {
  if (s.inactiveAt) return 'ended';
  return s.expires <= now ? 'expired' : 'active';
}

function dateOrNull(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Sessões dos usuários da empresa: de onde entraram, por qual aparelho, quando
 * mexeram pela última vez, e encerrar uma sessão. O token da sessão nunca sai.
 */
@Controller('user-sessions')
export class UserSessionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authCache: AuthCacheService,
    private readonly activity: SessionActivityService,
  ) {}

  @Get()
  @Permissions('sessoes_user')
  async list(@Req() req: Request, @Query() q: Record<string, string>) {
    const companyId = Number(req.user.companyId);
    const now = new Date();
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 200);
    const page = Math.max(Number(q.page) || 0, 0);

    const where: Prisma.SessionWhereInput = { user: { companyId } };
    const userId = Number(q.userId);
    if (Number.isInteger(userId) && userId > 0) where.userId = userId;
    if (q.method === 'password' || q.method === 'google') where.method = q.method;
    if (q.status === 'active') Object.assign(where, { inactiveAt: null, expires: { gt: now } });
    else if (q.status === 'ended') where.inactiveAt = { not: null };
    else if (q.status === 'expired') Object.assign(where, { inactiveAt: null, expires: { lte: now } });
    else if (q.status === 'online') {
      Object.assign(where, { inactiveAt: null, expires: { gt: now }, lastSeenAt: { gte: new Date(now.getTime() - ONLINE_MS) } });
    }
    // período = sessões que começaram entre as datas (fim inclui o dia todo)
    const from = dateOrNull(q.from);
    const to = dateOrNull(q.to);
    if (from || to) {
      where.createdAt = {
        ...(from ? { gte: from } : {}),
        ...(to ? { lte: new Date(to.getTime() + (q.to.length <= 10 ? 86400000 - 1 : 0)) } : {}),
      };
    }

    const [total, rows] = await Promise.all([
      this.prisma.session.count({ where }),
      this.prisma.session.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: page * limit,
        take: limit,
        select: {
          id: true,
          userId: true,
          ip: true,
          userAgent: true,
          method: true,
          createdAt: true,
          lastSeenAt: true,
          expires: true,
          inactiveAt: true,
          user: { select: { id: true, name: true, email: true, imageUrl: true, profile: { select: { name: true } } } },
        },
      }),
    ]);

    const currentSid = Number(req.user.sid) || 0;
    return {
      total,
      rows: rows.map((s) => {
        const status = statusOf(s, now);
        return {
          ...s,
          status,
          online: status === 'active' && !!s.lastSeenAt && now.getTime() - s.lastSeenAt.getTime() < ONLINE_MS,
          current: s.id === currentSid,
        };
      }),
    };
  }

  @Patch(':id/end')
  @Permissions('sessoes_user')
  async end(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const companyId = Number(req.user.companyId);
    const session = await this.prisma.session.findFirst({
      where: { id, user: { companyId } },
      select: { id: true, userId: true, inactiveAt: true, user: { select: { profile: { select: { name: true } } } } },
    });
    if (!session) throw new NotFoundException('Sessão não encontrada');
    // mesma regra do cadastro: só o super mexe no usuário super
    if (session.user.profile?.name === 'super' && req.user.profile !== 'super') {
      throw new ForbiddenException('Só o super encerra a sessão de um usuário super');
    }
    if (!session.inactiveAt) {
      await this.prisma.session.update({ where: { id }, data: { inactiveAt: new Date() } });
    }
    // o refresh relê do banco e o token em uso para na próxima requisição
    await this.authCache.invalidateUserCache(session.userId);
    await this.activity.markEnded([id]);
    await this.prisma.system_Logs.create({
      data: {
        companyId,
        userId: Number(req.user.sub),
        action: 'end_session',
        entity: 'session',
        entityId: id,
        column: null,
        oldValue: null,
        newValue: String(session.userId),
      },
    });
    return { ok: true };
  }
}
