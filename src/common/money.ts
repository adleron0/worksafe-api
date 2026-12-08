/**
 * Porcentagem de um valor em reais, calculada em centavos (meio centavo sobe).
 * Caução e retenções usam a mesma conta: 5% de R$ 24.864,30 = R$ 1.243,22 nas duas.
 * `ratePercent` em % (5 = 5%), até 4 casas.
 */
export function pctOf(base: number, ratePercent: number): number {
  const cents = Math.round(Number(base) * 100);
  const rate = Math.round(Number(ratePercent) * 1e4);
  if (!Number.isFinite(cents) || !Number.isFinite(rate)) return 0;
  const sign = cents * rate < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(cents * rate) / 1e6)) / 100;
}
