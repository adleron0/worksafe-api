import { BadRequestException } from '@nestjs/common';
import { Prisma, Service_Assignment, Service_DailyReport } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { Shift, shiftOf, shiftsClash } from 'src/features/hr/allocation';

/**
 * O RDO confirma a Escala. A equipe do RDO (`crew`) é quem trabalhou no dia; cada
 * pessoa vira a linha da Escala daquele dia como "presente", com as horas. Quem
 * estava escalado e não veio fica como falta ou dispensado. Ao fechar, quem
 * estava escalado e não aparece no RDO conta como falta. Reabrir devolve o dia.
 *
 * Toda linha mexida pelo RDO leva o `reportId`: soltar o RDO (reabrir, apagar,
 * salvar de novo) volta essas linhas ao que eram (previsto) e apaga as que o
 * próprio RDO criou (gente de fora da escala).
 */
type Db = PrismaService | Prisma.TransactionClient;
type Body = Record<string, any>;

export const ABSENCE_STATUSES = ['falta', 'dispensado'] as const;
/** Motivo da falta que o fechamento põe sozinho (quem estava escalado e não está no RDO): reabrir desfaz. */
export const AUTO_ABSENCE = 'Escalado e fora do RDO';
export interface Absence { employeeId: number; status: (typeof ABSENCE_STATUSES)[number]; reason: string | null }
/** Pessoa da equipe do dia como a Escala guarda (mesma forma do `crew` do RDO). */
export interface CrewLine { name: string; role: string; hours: number; overtime: number; in: string | null; out: string | null; leaveReason: string | null; employeeId: number; professionalId: number | null }

const norm = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
const clash = (a: string, b: string) => shiftsClash(shiftOf(a) as Shift, shiftOf(b) as Shift);

/**
 * Liga cada pessoa da equipe ao cadastro de funcionários. Quem veio só com o nome
 * (registro antigo, ou digitado) casa com o funcionário ativo de mesmo nome; sem
 * nenhum, entra como terceiro pelo cadastro rápido, como na Escala.
 */
export async function resolveCrew(db: Db, companyId: number, raw: unknown): Promise<Body[]> {
  const crew = (Array.isArray(raw) ? raw : []) as Body[];
  const loose = crew.filter((member) => !(Number(member?.employeeId) > 0) && String(member?.name ?? '').trim());
  if (!loose.length) return crew;
  const employees = await db.hr_Employee.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, name: true }, take: 5000 });
  const byName = new Map<string, number[]>();
  for (const employee of employees) byName.set(norm(employee.name), [...(byName.get(norm(employee.name)) ?? []), employee.id]);
  const created = new Map<string, number>();
  const out: Body[] = [];
  for (const member of crew) {
    if (Number(member?.employeeId) > 0 || !String(member?.name ?? '').trim()) { out.push(member); continue; }
    const name = String(member.name).trim().replace(/\s+/g, ' ').slice(0, 160);
    const key = norm(name);
    const matches = byName.get(key) ?? [];
    let employeeId = matches.length === 1 ? matches[0] : created.get(key);
    if (!employeeId) {
      const row = await db.hr_Employee.create({ data: { companyId, name, contractType: 'terceiro', notes: 'Cadastro rápido feito pelo RDO' }, select: { id: true } });
      employeeId = row.id;
      created.set(key, employeeId);
    }
    out.push({ ...member, employeeId });
  }
  return out;
}

/** Faltas e dispensas informadas no RDO: só de quem é da empresa, uma vez cada. */
export function absencesOf(raw: unknown): Absence[] {
  const list = (Array.isArray(raw) ? raw : []) as Body[];
  if (list.length > 80) throw new BadRequestException('Pessoas demais em faltas e dispensas');
  const out: Absence[] = list.map((item) => {
    const employeeId = Number(item?.employeeId);
    if (!(employeeId > 0)) throw new BadRequestException('Falta ou dispensa sem a pessoa');
    const status = String(item?.status ?? 'falta');
    if (!(ABSENCE_STATUSES as readonly string[]).includes(status)) throw new BadRequestException('Escolha falta ou dispensado');
    const reason = String(item?.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 200) || null;
    return { employeeId, status: status as Absence['status'], reason };
  });
  if (new Set(out.map((item) => item.employeeId)).size !== out.length) throw new BadRequestException('A mesma pessoa veio duas vezes em faltas e dispensas');
  return out;
}

/** Faltas e dispensas já gravadas por um RDO. */
export async function absencesOfReport(db: Db, reportId: number): Promise<Absence[]> {
  const rows = await db.service_Assignment.findMany({ where: { reportId, status: { in: [...ABSENCE_STATUSES] }, origin: 'escala', OR: [{ leaveReason: null }, { leaveReason: { not: AUTO_ABSENCE } }] }, orderBy: { id: 'asc' } });
  return rows.map((row) => ({ employeeId: row.employeeId, status: row.status as Absence['status'], reason: row.leaveReason }));
}

/** Solta o RDO: as linhas da Escala voltam a previsto e as criadas por ele saem. */
export async function releaseReport(db: Db, reportId: number): Promise<void> {
  await db.service_Assignment.deleteMany({ where: { reportId, origin: 'rdo' } });
  await db.service_Assignment.updateMany({ where: { reportId }, data: { status: 'previsto', hours: null, overtime: 0, inTime: null, outTime: null, leaveReason: null, reportId: null, reportPosition: null } });
}

/**
 * Escreve o RDO na Escala do dia (a equipe do RDO só existe aqui: a coluna `crew`
 * do RDO não é mais gravada). `closing`: o RDO está fechado, então quem estava
 * escalado naquela parte do dia e não aparece conta como falta (o dia inteiro do
 * RDO cobre qualquer parte; meio período só cobre o mesmo meio período).
 */
export async function syncReport(db: Db, report: Service_DailyReport, input: Body[] | null, absences: Absence[], userId: number | null): Promise<void> {
  // sem equipe nova (fechar, reabrir, devolver), vale a que já está na Escala
  const current = input ?? (await crewOfReport(db, report.id));
  await releaseReport(db, report.id);
  const crew = current.filter((member) => Number(member?.employeeId) > 0);
  const ids = crew.map((member) => Number(member.employeeId));
  if (new Set(ids).size !== ids.length) {
    const twice = crew.find((member, index) => ids.indexOf(Number(member.employeeId)) !== index);
    throw new BadRequestException(`${twice?.name ?? 'Uma pessoa'} aparece duas vezes na equipe do dia`);
  }
  const both = absences.find((absence) => ids.includes(absence.employeeId));
  if (both) throw new BadRequestException(`${crew.find((member) => Number(member.employeeId) === both.employeeId)?.name ?? 'Uma pessoa'} está na equipe e também como falta ou dispensa`);

  const lines = (await db.service_Assignment.findMany({ where: { orderId: report.orderId, date: report.date, reportId: null }, orderBy: { id: 'asc' } }))
    .filter((line) => clash(line.shift, report.shift));
  const used = new Set<number>();
  /** A linha da pessoa naquele dia: a da mesma parte do dia, senão uma prevista que cruze. */
  const lineOf = (employeeId: number): Service_Assignment | undefined => {
    const mine = lines.filter((line) => line.employeeId === employeeId && !used.has(line.id));
    return mine.find((line) => line.shift === report.shift) ?? mine.find((line) => line.status === 'previsto');
  };

  for (const [position, member] of crew.entries()) {
    const employeeId = Number(member.employeeId);
    const data = {
      status: 'presente', hours: Number(member.hours) || 0, overtime: Number(member.overtime) || 0,
      inTime: member.in || null, outTime: member.out || null, leaveReason: member.leaveReason || null, reportId: report.id, reportPosition: position,
      role: String(member.role ?? '').slice(0, 80), professionalId: Number(member.professionalId) > 0 ? Number(member.professionalId) : null,
    };
    const line = lineOf(employeeId);
    if (line) {
      used.add(line.id);
      await db.service_Assignment.update({ where: { id: line.id }, data });
    } else {
      await db.service_Assignment.create({ data: { companyId: report.companyId, orderId: report.orderId, employeeId, date: report.date, shift: report.shift, origin: 'rdo', createdByUserId: userId, ...data } });
    }
  }

  for (const absence of absences) {
    const line = lineOf(absence.employeeId);
    // falta só existe para quem estava escalado; quem não estava simplesmente não entra
    if (!line) continue;
    used.add(line.id);
    await db.service_Assignment.update({ where: { id: line.id }, data: { status: absence.status, hours: null, overtime: 0, inTime: null, outTime: null, leaveReason: absence.reason, reportId: report.id } });
  }

  if (report.status === 'fechado') {
    const missing = lines.filter((line) => !used.has(line.id) && line.status === 'previsto' && (report.shift === 'integral' || line.shift === report.shift));
    if (missing.length) await db.service_Assignment.updateMany({ where: { id: { in: missing.map((line) => line.id) } }, data: { status: 'falta', leaveReason: AUTO_ABSENCE, reportId: report.id } });
  }
}

/** Quem estava escalado naquela parte do dia e não está no RDO nem como falta/dispensa (ao fechar, vira falta). */
export async function scheduledOutside(db: Db, report: Pick<Service_DailyReport, 'id' | 'orderId' | 'date' | 'shift' | 'status'>): Promise<Array<{ employeeId: number; name: string; role: string }>> {
  if (report.status === 'fechado') return [];
  const lines = await db.service_Assignment.findMany({
    where: { orderId: report.orderId, date: report.date, status: 'previsto', reportId: null },
    include: { employee: { select: { name: true } } }, orderBy: { id: 'asc' },
  });
  const seen = new Set<number>();
  return lines
    .filter((line) => report.shift === 'integral' || line.shift === report.shift)
    .filter((line) => !seen.has(line.employeeId) && seen.add(line.employeeId))
    .map((line) => ({ employeeId: line.employeeId, name: line.employee.name, role: line.role }));
}

/**
 * Quem a Escala pôs naquele dia e naquela parte do dia (o RDO do dia inteiro cobre
 * qualquer parte; o de meio período, só a mesma). A tela do RDO compara com a
 * equipe para mostrar quem estava escalado e não está nela.
 */
export async function scheduledOfDay(db: Db, orderId: number, date: Date, shift: string): Promise<Array<{ employeeId: number; name: string; role: string }>> {
  const lines = await db.service_Assignment.findMany({
    where: { orderId, date, origin: 'escala', status: { not: 'dispensado' }, ...(shift === 'integral' ? {} : { shift }) },
    include: { employee: { select: { name: true } } }, orderBy: { id: 'asc' },
  });
  const seen = new Set<number>();
  return lines.filter((line) => !seen.has(line.employeeId) && seen.add(line.employeeId)).map((line) => ({ employeeId: line.employeeId, name: line.employee.name, role: line.role }));
}

/** A equipe de cada RDO como está na Escala (presentes), na ordem em que o RDO lançou. */
export async function crewOfReports(db: Db, reportIds: number[]): Promise<Map<number, CrewLine[]>> {
  const out = new Map<number, CrewLine[]>();
  if (!reportIds.length) return out;
  const rows = await db.service_Assignment.findMany({
    where: { reportId: { in: reportIds }, status: 'presente' },
    include: { employee: { select: { name: true } } }, orderBy: [{ reportPosition: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
  });
  for (const row of rows) {
    const list = out.get(row.reportId!) ?? [];
    list.push({ name: row.employee.name, role: row.role, hours: row.hours ?? 0, overtime: row.overtime, in: row.inTime, out: row.outTime, leaveReason: row.leaveReason, employeeId: row.employeeId, professionalId: row.professionalId });
    out.set(row.reportId!, list);
  }
  return out;
}

/** A equipe de um RDO (presentes na Escala). */
export async function crewOfReport(db: Db, reportId: number): Promise<CrewLine[]> {
  return (await crewOfReports(db, [reportId])).get(reportId) ?? [];
}
