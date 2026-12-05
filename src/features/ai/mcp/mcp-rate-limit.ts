import type { NextFunction, Request, Response } from 'express';
import { CacheService } from 'src/common/cache/cache.service';
import { clientIpOf } from 'src/common/security/client-ip';
import type { SecurityService } from 'src/common/security/security.service';

/**
 * Limite de requisições do /mcp. O MCP é montado direto no Express, fora do
 * ThrottlerGuard global do Nest, então precisa do próprio limite.
 *
 * Três contadores em janela fixa de 1 minuto, no Redis (sobrevivem ao restart
 * e valem entre réplicas), com reserva em memória se o Redis cair:
 * - por IP, antes do token (segura varredura de tokens e quem nem se autentica);
 * - por token do MCP e por pessoa, depois do token (um app em loop ou um token
 *   vazado não derruba o sistema nem gasta o banco).
 * Quem passa de 5x o limite do IP em um minuto fica bloqueado pelo
 * SecurityService (o mesmo bloqueio do resto da API).
 *
 * Limites por variável de ambiente (lidas a cada pedido): MCP_RATE_IP (padrão
 * 120/min), MCP_RATE_USER (60/min, vale por pessoa e por token).
 */

const WINDOW_S = 60;
const IP_BLOCK_MS = 15 * 60 * 1000;
const limitOf = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

/** Reserva em memória (Redis fora): mesmo formato de chave. */
const memory = new Map<string, { count: number; until: number }>();

async function hit(cache: CacheService | null, key: string): Promise<number> {
  const windowId = Math.floor(Date.now() / (WINDOW_S * 1000));
  const full = `sec:mcp:${key}:${windowId}`;
  if (cache) {
    try {
      return await cache.increment(full, WINDOW_S * 2);
    } catch {
      // Redis fora: segue com a memória
    }
  }
  const now = Date.now();
  if (memory.size > 5000) for (const [k, v] of memory) if (v.until <= now) memory.delete(k);
  const entry = memory.get(full);
  if (!entry || entry.until <= now) {
    memory.set(full, { count: 1, until: now + WINDOW_S * 2000 });
    return 1;
  }
  entry.count += 1;
  return entry.count;
}

function tooMany(res: Response, limit: number) {
  const retry = WINDOW_S - (Math.floor(Date.now() / 1000) % WINDOW_S);
  res.setHeader('Retry-After', String(retry));
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', '0');
  return res.status(429).json({ jsonrpc: '2.0', error: { code: -32029, message: `Limite de ${limit} pedidos por minuto ao MCP. Tente de novo em ${retry} s.` }, id: null });
}

export function mcpRateLimit(cache: CacheService | null, security: SecurityService | null) {
  /** Antes do token: por IP. */
  const byIp = async (req: Request, res: Response, next: NextFunction) => {
    const ip = clientIpOf(req);
    const limit = limitOf('MCP_RATE_IP', 120);
    const count = await hit(cache, `ip:${ip}`);
    if (count > limit) {
      if (count > limit * 5 && security) security.blockIp(ip, IP_BLOCK_MS, `excesso de pedidos ao MCP (${count}/min)`);
      return tooMany(res, limit);
    }
    next();
  };
  /** Depois do token: por token e por pessoa. */
  const byToken = async (req: Request, res: Response, next: NextFunction) => {
    const extra = (req.auth?.extra ?? {}) as { userId?: number; tokenId?: number };
    const limit = limitOf('MCP_RATE_USER', 60);
    const [token, user] = await Promise.all([
      extra.tokenId ? hit(cache, `tok:${extra.tokenId}`) : Promise.resolve(0),
      extra.userId ? hit(cache, `usr:${extra.userId}`) : Promise.resolve(0),
    ]);
    if (token > limit || user > limit) {
      security?.recordEvent('mcp-limite', clientIpOf(req), `usuário ${extra.userId ?? '?'} token ${extra.tokenId ?? '?'}`);
      return tooMany(res, limit);
    }
    next();
  };
  return { byIp, byToken };
}
