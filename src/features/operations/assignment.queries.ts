import { Prisma, Service_Assignment } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

/** Leituras da Escala usadas pela OS, pelo RDO e pela própria Escala (sem depender dos serviços). */
type Db = PrismaService | Prisma.TransactionClient;
const iso = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);

export interface OrderPerson {
  employeeId: number; name: string; userId: number | null; role: string; professionalId: number | null;
  from: string; to: string; days: number; confirmed: number; absences: number; shifts: string[];
}

/** Resumo por pessoa: primeiro e último dia, dias, confirmados, faltas e partes do dia. A função é a do último dia. */
export function peopleOf(rows: Array<Service_Assignment & { employee: { id: number; name: string; userId?: number | null } }>): OrderPerson[] {
  const byPerson = new Map<number, OrderPerson & { shiftSet: Set<string> }>();
  for (const row of rows) {
    const date = iso(row.date)!;
    const entry = byPerson.get(row.employeeId) ?? {
      employeeId: row.employeeId, name: row.employee.name, userId: row.employee.userId ?? null, role: row.role, professionalId: row.professionalId,
      from: date, to: date, days: 0, confirmed: 0, absences: 0, shifts: [], shiftSet: new Set<string>(),
    };
    if (date < entry.from) entry.from = date;
    if (date >= entry.to) { entry.to = date; entry.role = row.role || entry.role; entry.professionalId = row.professionalId ?? entry.professionalId; }
    if (row.status !== 'dispensado') entry.days += 1;
    if (row.status === 'presente') entry.confirmed += 1;
    if (row.status === 'falta') entry.absences += 1;
    entry.shiftSet.add(row.shift);
    byPerson.set(row.employeeId, entry);
  }
  return [...byPerson.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
    .map(({ shiftSet, ...entry }) => ({ ...entry, shifts: [...shiftSet] }));
}

/** Quem está na escala de uma obra (dispensado não conta). */
export async function orderPeople(db: Db, orderId: number): Promise<OrderPerson[]> {
  const rows = await db.service_Assignment.findMany({
    where: { orderId, status: { not: 'dispensado' } },
    include: { employee: { select: { id: true, name: true, userId: true } } },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
    take: 10000,
  });
  return peopleOf(rows);
}

/**
 * Quem está escalado na obra num dia e numa parte do dia (o dia inteiro cruza com
 * qualquer parte). Só previsto e presente: falta e dispensado não vão para o RDO.
 */
export async function dayAssignments(db: Db, orderId: number, date: string, shift: string, clash: (a: string, b: string) => boolean) {
  const rows = await db.service_Assignment.findMany({
    where: { orderId, date: new Date(`${date}T00:00:00.000Z`), status: { in: ['previsto', 'presente'] } },
    include: { employee: { select: { id: true, name: true } } },
    orderBy: [{ id: 'asc' }],
  });
  return rows.filter((row) => clash(row.shift, shift));
}
