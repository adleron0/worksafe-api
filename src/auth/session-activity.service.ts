import { Injectable, Logger } from '@nestjs/common';
import { CacheService } from 'src/common/cache/cache.service';
import { PrismaService } from 'src/prisma/prisma.service';

/** Gravar a atividade no máximo 1x por minuto por usuário/sessão. */
const SEEN_TTL_S = 60;
/** O access token vive 15 min: a marca de encerrada precisa durar mais que isso. */
const OFF_TTL_S = 16 * 60;

/**
 * Última atividade dos usuários e encerramento de sessão na hora.
 *
 * O guard chama `onRequest` em toda requisição autenticada: um pipeline no Redis
 * diz se a sessão foi encerrada e se já passou 1 min desde a última gravação.
 * Só então grava no banco (SQL direto, sem mexer no updatedAt do usuário).
 * Redis fora do ar não derruba ninguém: sem atividade, mas o acesso segue.
 */
@Injectable()
export class SessionActivityService {
  private readonly logger = new Logger(SessionActivityService.name);

  constructor(
    private readonly cache: CacheService,
    private readonly prisma: PrismaService,
  ) {}

  /** Devolve `false` se a sessão do token foi encerrada. */
  async onRequest(userId: number, sessionId?: number): Promise<boolean> {
    if (!Number.isInteger(userId) || userId <= 0) return true;
    const sid = Number.isInteger(sessionId) && Number(sessionId) > 0 ? Number(sessionId) : 0;
    let first = false;
    try {
      const pipe = this.cache.client().pipeline();
      if (sid) pipe.exists(`sess:off:${sid}`);
      pipe.set(`sess:seen:${userId}:${sid}`, '1', 'EX', SEEN_TTL_S, 'NX');
      const res = (await pipe.exec()) ?? [];
      if (sid && Number(res[0]?.[1]) === 1) return false;
      first = res[res.length - 1]?.[1] === 'OK';
    } catch {
      return true;
    }
    if (first) void this.touch(userId, sid);
    return true;
  }

  /** A sessão para de valer já na próxima requisição (não espera o token vencer). */
  async markEnded(sessionIds: number[]): Promise<void> {
    if (!sessionIds.length) return;
    try {
      const pipe = this.cache.client().pipeline();
      for (const id of sessionIds) pipe.set(`sess:off:${id}`, '1', 'EX', OFF_TTL_S);
      await pipe.exec();
    } catch (e) {
      this.logger.warn(`Não marquei sessões encerradas no Redis: ${(e as Error).message}`);
    }
  }

  private async touch(userId: number, sid: number) {
    const now = new Date();
    try {
      await this.prisma.$executeRaw`UPDATE "User" SET "lastSeenAt" = ${now} WHERE "id" = ${userId}`;
      if (sid) {
        await this.prisma.$executeRaw`UPDATE "Session" SET "lastSeenAt" = ${now} WHERE "id" = ${sid} AND "userId" = ${userId}`;
      }
    } catch (e) {
      this.logger.warn(`Não gravei a última atividade: ${(e as Error).message}`);
    }
  }
}
