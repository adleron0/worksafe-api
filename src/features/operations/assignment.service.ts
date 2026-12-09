import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Service_Assignment, Service_Order } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { recordFlowEvent } from 'src/common/flow/flow';
import { SHIFTS, Shift, allocationWindow, overlaps, shiftOf, shiftsClash } from 'src/features/hr/allocation';
import { OrderActor, SERVICE_ORDER_FLOW, ordersVisibleTo } from './service-order.service';
import { orderPeople, peopleOf } from './assignment.queries';

/**
 * Escala: quem trabalha em qual obra, em que dia e em que parte do dia.
 *
 * É o único lugar da equipe. Uma linha por pessoa × OS × dia × turno: a Escala
 * planeja (`previsto`) e o RDO do dia confirma a mesma linha (`presente`, com as
 * horas, ou `falta`). Escalar é por período, mas grava um dia por linha, para que
 * mudar um dia seja mexer só nele.
 *
 * Regras:
 * - pessoa sempre do cadastro de funcionários; inativo e desligado não entram;
 * - domingo fica de fora, salvo quando pedido;
 * - dia com RDO fechado daquela obra (no mesmo turno) está travado: reabre o RDO para mudar;
 * - só o previsto se tira ou muda: o confirmado é do RDO;
 * - férias, outra obra no mesmo turno, atividade e turma são avisos, não travas.
 */
type Body = Record<string, any>;
export const SCHEDULE_PERMISSION = 'update_escala';
export const ASSIGNMENT_STATUSES = ['previsto', 'presente', 'falta', 'dispensado'] as const;
/** Escalar de uma vez no máximo este período. */
const MAX_DAYS = 120;

const blank = (value: unknown) => value === undefined || value === null || value === '';
const iso = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
const br = (value: string) => value.split('-').reverse().join('/');
const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (value: string, days: number) => new Date(asDate(value).getTime() + days * 86400000).toISOString().slice(0, 10);
const isSunday = (value: string) => asDate(value).getUTCDay() === 0;
function dateOf(value: unknown, label: string): string {
  const raw = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(String(value ?? '').trim())?.[1] ?? '';
  if (!raw || Number.isNaN(asDate(raw).getTime()) || iso(asDate(raw)) !== raw) throw new BadRequestException(`${label}: informe uma data válida`);
  return raw;
}
const idOf = (value: unknown) => (Number(value) > 0 && Number.isInteger(Number(value)) ? Number(value) : null);

export interface ScheduleResult {
  created: number;
  updated: number;
  /** Dias que não entraram, e por quê (domingo, RDO fechado, já confirmado). */
  skipped: Array<{ employeeId: number; name: string; date: string; reason: string }>;
  /** Avisos para quem escalou conferir (férias, outra obra, atividade, turma, fora do período da obra). */
  warnings: string[];
}

@Injectable()
export class AssignmentService {
  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------------ apoio

  private async orderOf(actor: OrderActor, orderId: number): Promise<Service_Order> {
    const order = await this.prisma.service_Order.findFirst({ where: { id: orderId, companyId: actor.companyId, inactiveAt: null, AND: [await ordersVisibleTo(this.prisma, actor)] } });
    if (!order) throw new NotFoundException('Ordem de serviço não encontrada');
    return order;
  }

  private assertOpen(order: Service_Order) {
    if (order.status === 'cancelada' || order.status === 'encerrada') {
      throw new ConflictException(`Ordem de serviço ${SERVICE_ORDER_FLOW.labels[order.status].toLowerCase()}: não recebe mais escala`);
    }
  }

  private shiftOrFail(value: unknown): Shift {
    if (blank(value)) return 'integral';
    if (!SHIFTS.some((shift) => shift.id === value)) throw new BadRequestException('Parte do dia: escolha dia inteiro, manhã, tarde ou noite');
    return value as Shift;
  }

  /** Dias travados de uma obra: têm RDO fechado num turno que cruza com o pedido. Chave `data|turno`. */
  private async lockedDays(orderId: number, from: string, to: string): Promise<Array<{ date: string; shift: Shift }>> {
    const reports = await this.prisma.service_DailyReport.findMany({
      where: { orderId, status: 'fechado', inactiveAt: null, date: { gte: asDate(from), lte: asDate(to) } },
      select: { date: true, shift: true },
    });
    return reports.map((report) => ({ date: iso(report.date)!, shift: shiftOf(report.shift) }));
  }

  private isLocked(locked: Array<{ date: string; shift: Shift }>, date: string, shift: Shift) {
    return locked.some((day) => day.date === date && shiftsClash(day.shift, shift));
  }

  // ------------------------------------------------------------------ leitura

  /** Os dias da Escala de uma obra, com o nome de cada pessoa (para a OS e o RDO). */
  async ofOrder(actor: OrderActor, orderId: number, query: Record<string, string> = {}) {
    const order = await this.orderOf(actor, orderId);
    const from = blank(query.from) ? null : dateOf(query.from, 'De');
    const to = blank(query.to) ? null : dateOf(query.to, 'Até');
    const rows = await this.prisma.service_Assignment.findMany({
      where: { orderId: order.id, ...(from || to ? { date: { ...(from ? { gte: asDate(from) } : {}), ...(to ? { lte: asDate(to) } : {}) } } : {}) },
      include: { employee: { select: { id: true, name: true } } },
      orderBy: [{ date: 'asc' }, { employeeId: 'asc' }, { id: 'asc' }],
      take: 5000,
    });
    return {
      order: { id: order.id, number: order.number, status: order.status, plannedStart: iso(order.plannedStart), plannedEnd: iso(order.plannedEnd), startedAt: iso(order.startedAt), finishedAt: iso(order.finishedAt) },
      days: rows.map((row) => this.present(row, row.employee.name)),
      people: peopleOf(rows),
    };
  }

  private present(row: Service_Assignment, name: string) {
    return {
      id: row.id, employeeId: row.employeeId, name, date: iso(row.date)!, shift: row.shift, professionalId: row.professionalId, role: row.role,
      status: row.status, hours: row.hours, overtime: row.overtime, inTime: row.inTime, outTime: row.outTime, leaveReason: row.leaveReason,
      reportId: row.reportId, origin: row.origin,
    };
  }

  // ------------------------------------------------------------------ escalar

  /**
   * Escala pessoas numa obra por um período. Cria uma linha por dia (sem domingo,
   * salvo `includeSundays`); dia que já existe tem a função atualizada se ainda
   * for previsto. Pula o dia travado por RDO fechado e o já confirmado.
   */
  async schedule(actor: OrderActor, body: Body): Promise<ScheduleResult> {
    const order = await this.orderOf(actor, Number(body.orderId));
    this.assertOpen(order);
    const from = dateOf(body.from, 'Início');
    const to = blank(body.to) ? from : dateOf(body.to, 'Fim');
    if (to < from) throw new BadRequestException('O fim não pode ser antes do início');
    const span = Math.round((asDate(to).getTime() - asDate(from).getTime()) / 86400000) + 1;
    if (span > MAX_DAYS) throw new BadRequestException(`Escale no máximo ${MAX_DAYS} dias de uma vez`);
    const shift = this.shiftOrFail(body.shift);
    const includeSundays = body.includeSundays === true;

    const people = (Array.isArray(body.people) ? body.people : []) as Body[];
    if (!people.length) throw new BadRequestException('Escolha pelo menos uma pessoa');
    if (people.length > 60) throw new BadRequestException('Pessoas demais de uma vez');
    const employeeIds = people.map((person) => idOf(person?.employeeId));
    if (employeeIds.some((id) => !id)) throw new BadRequestException('Pessoa sem cadastro: a escala só aceita quem está no cadastro de funcionários (terceiro entra pelo cadastro rápido)');
    if (new Set(employeeIds).size !== employeeIds.length) throw new BadRequestException('A mesma pessoa veio duas vezes');
    const professionalIds = [...new Set(people.map((person) => idOf(person?.professionalId)).filter((id): id is number => !!id))];
    const [employees, professionals] = await Promise.all([
      this.prisma.hr_Employee.findMany({
        where: { id: { in: employeeIds as number[] }, companyId: actor.companyId },
        select: { id: true, name: true, inactiveAt: true, terminationDate: true, roles: { orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }], select: { professional: { select: { id: true, name: true } } } } },
      }),
      this.prisma.commercial_Professional.findMany({ where: { id: { in: professionalIds }, companyId: actor.companyId }, select: { id: true, name: true } }),
    ]);
    if (employees.length !== employeeIds.length) throw new BadRequestException('Pessoa não encontrada no cadastro de funcionários');
    if (professionals.length !== professionalIds.length) throw new BadRequestException('Função não encontrada no cadastro de profissionais');
    const employeeOf = new Map(employees.map((employee) => [employee.id, employee]));
    const professionalOf = new Map(professionals.map((professional) => [professional.id, professional]));

    const dates: string[] = [];
    const skipped: ScheduleResult['skipped'] = [];
    for (let day = from; day <= to; day = addDays(day, 1)) dates.push(day);
    const locked = await this.lockedDays(order.id, from, to);
    const existing = await this.prisma.service_Assignment.findMany({ where: { orderId: order.id, employeeId: { in: employeeIds as number[] }, date: { gte: asDate(from), lte: asDate(to) } } });
    const existingOf = new Map(existing.map((row) => [`${row.employeeId}|${iso(row.date)}|${row.shift}`, row]));

    const creates: Prisma.Service_AssignmentCreateManyInput[] = [];
    const updates: Array<{ id: number; professionalId: number | null; role: string }> = [];
    for (const person of people) {
      const employee = employeeOf.get(Number(person.employeeId))!;
      if (employee.inactiveAt) throw new BadRequestException(`${employee.name} está com o cadastro inativo e não pode ser escalado`);
      const left = iso(employee.terminationDate);
      const professional = idOf(person.professionalId) ? professionalOf.get(idOf(person.professionalId)!)! : employee.roles[0]?.professional ?? null;
      const role = (professional?.name ?? '').slice(0, 80);
      for (const date of dates) {
        if (isSunday(date) && !includeSundays) { skipped.push({ employeeId: employee.id, name: employee.name, date, reason: 'domingo' }); continue; }
        if (left && date >= left) { skipped.push({ employeeId: employee.id, name: employee.name, date, reason: `desligado em ${br(left)}` }); continue; }
        if (this.isLocked(locked, date, shift)) { skipped.push({ employeeId: employee.id, name: employee.name, date, reason: 'RDO fechado' }); continue; }
        const current = existingOf.get(`${employee.id}|${date}|${shift}`);
        if (current) {
          if (current.status !== 'previsto') { skipped.push({ employeeId: employee.id, name: employee.name, date, reason: 'já confirmado no RDO' }); continue; }
          if (current.professionalId !== (professional?.id ?? null) || current.role !== role) updates.push({ id: current.id, professionalId: professional?.id ?? null, role });
          continue;
        }
        creates.push({ companyId: actor.companyId, orderId: order.id, employeeId: employee.id, date: asDate(date), shift, professionalId: professional?.id ?? null, role, status: 'previsto', origin: 'escala', createdByUserId: actor.userId || null });
      }
    }
    // desligado no meio do período: não é erro, mas ninguém entra depois da data
    const fullyLeft = employees.filter((employee) => employee.terminationDate && iso(employee.terminationDate)! <= from);
    if (fullyLeft.length) throw new BadRequestException(`${fullyLeft[0].name} foi desligado em ${br(iso(fullyLeft[0].terminationDate)!)} e não pode ser escalado`);

    const warnings = await this.warningsFor(actor, order, employees.map((employee) => ({ id: employee.id, name: employee.name })), from, to, shift);
    await this.prisma.$transaction(async (tx) => {
      if (creates.length) await tx.service_Assignment.createMany({ data: creates, skipDuplicates: true });
      for (const update of updates) await tx.service_Assignment.update({ where: { id: update.id }, data: { professionalId: update.professionalId, role: update.role } });
      if (creates.length || updates.length) {
        await recordFlowEvent(tx, SERVICE_ORDER_FLOW.entity, {
          companyId: order.companyId, entityId: order.id, type: 'escala', userId: actor.userId,
          note: `Escala: ${employees.map((employee) => employee.name).join(', ')} de ${br(from)} a ${br(to)}`.slice(0, 1000),
        });
      }
    });
    return { created: creates.length, updated: updates.length, skipped, warnings };
  }

  /**
   * O que conferir antes de confirmar: férias e afastamento, outra obra no mesmo
   * turno, atividade fora de OS, turma, e dia fora do período previsto da obra.
   */
  private async warningsFor(actor: OrderActor, order: Service_Order, people: Array<{ id: number; name: string }>, from: string, to: string, shift: Shift): Promise<string[]> {
    const window = await allocationWindow(this.prisma, actor.companyId, from, to);
    const out: string[] = [];
    for (const person of people) {
      for (const span of window.unavailable.filter((item) => item.employeeId === person.id && overlaps(item.start, item.end, from, to))) {
        out.push(`${person.name}: ${span.label.toLowerCase()} de ${br(span.start)}${span.end ? ` a ${br(span.end)}` : ' sem data para voltar'}.`);
      }
      const others = window.days.filter((day) => day.employeeId === person.id && day.orderId !== order.id && ['previsto', 'presente'].includes(day.status) && shiftsClash(day.shift, shift));
      const byOrder = new Map<string, string[]>();
      for (const day of others) {
        const label = day.hidden ? 'obra de outro CNPJ do grupo' : window.spans.find((item) => item.orderId === day.orderId)?.number ?? `OS ${day.orderId}`;
        byOrder.set(label, [...(byOrder.get(label) ?? []), day.date]);
      }
      for (const [label, dates] of byOrder) out.push(`${person.name}: também escalado na ${label} em ${dates.length} dia${dates.length === 1 ? '' : 's'} (${dates.slice(0, 3).map(br).join(', ')}${dates.length > 3 ? '…' : ''}).`);
      for (const item of window.activities.filter((activity) => activity.employeeId === person.id && activity.occupies && shiftsClash(activity.shift, shift))) {
        out.push(`${person.name}: ${item.typeName} de ${br(item.start)} a ${br(item.end)}.`);
      }
      for (const item of window.classes.filter((klass) => klass.employeeId === person.id)) {
        out.push(`${person.name}: ${item.role === 'instrutor' ? 'dá aula' : 'faz treinamento'} na turma ${item.className} de ${br(item.start)} a ${br(item.end)}.`);
      }
    }
    const start = iso(order.startedAt) ?? iso(order.plannedStart);
    const end = iso(order.finishedAt) ?? iso(order.plannedEnd);
    if (start && from < start) out.push(`A obra começa em ${br(start)}: há dias escalados antes disso.`);
    if (end && to > end) out.push(`A obra termina em ${br(end)} (previsto): há dias escalados depois disso.`);
    return out;
  }

  // ------------------------------------------------------------------ tirar e mudar

  /**
   * Tira dias da Escala: de uma pessoa num período, ou linhas pelo id. Só sai o
   * previsto de dia não travado; o confirmado é do RDO.
   */
  async remove(actor: OrderActor, body: Body) {
    const order = await this.orderOf(actor, Number(body.orderId));
    this.assertOpen(order);
    const ids = Array.isArray(body.ids) ? [...new Set((body.ids as unknown[]).map(idOf).filter((id): id is number => !!id))] : [];
    const employeeId = idOf(body.employeeId);
    if (!ids.length && !employeeId) throw new BadRequestException('Diga quem tirar da escala');
    const from = blank(body.from) ? null : dateOf(body.from, 'Início');
    const to = blank(body.to) ? from : dateOf(body.to, 'Fim');
    const shift = blank(body.shift) ? null : this.shiftOrFail(body.shift);
    const rows = await this.prisma.service_Assignment.findMany({
      where: {
        orderId: order.id,
        ...(ids.length ? { id: { in: ids } } : { employeeId: employeeId!, ...(from ? { date: { gte: asDate(from), lte: asDate(to!) } } : {}), ...(shift ? { shift } : {}) }),
      },
    });
    if (ids.length && rows.length !== ids.length) throw new NotFoundException('Dia da escala não encontrado nesta obra');
    const dates = rows.map((row) => iso(row.date)!).sort();
    const locked = dates.length ? await this.lockedDays(order.id, dates[0], dates[dates.length - 1]) : [];
    const removable = rows.filter((row) => row.status === 'previsto' && !this.isLocked(locked, iso(row.date)!, shiftOf(row.shift)));
    const kept = rows.length - removable.length;
    if (removable.length) {
      await this.prisma.$transaction(async (tx) => {
        await tx.service_Assignment.deleteMany({ where: { id: { in: removable.map((row) => row.id) } } });
        const names = await tx.hr_Employee.findMany({ where: { id: { in: [...new Set(removable.map((row) => row.employeeId))] } }, select: { name: true } });
        await recordFlowEvent(tx, SERVICE_ORDER_FLOW.entity, {
          companyId: order.companyId, entityId: order.id, type: 'escala', userId: actor.userId,
          note: `Saiu da escala: ${names.map((item) => item.name).join(', ')} (${removable.length} dia${removable.length === 1 ? '' : 's'})`.slice(0, 1000),
        });
      });
    }
    return { removed: removable.length, kept, note: kept ? `${kept} dia${kept === 1 ? '' : 's'} ficaram: já confirmados no RDO ou com o RDO fechado` : null };
  }

  /** Muda a parte do dia ou a função de um dia previsto. */
  async update(actor: OrderActor, id: number, body: Body) {
    const row = await this.prisma.service_Assignment.findFirst({ where: { id, companyId: actor.companyId } });
    if (!row) throw new NotFoundException('Dia da escala não encontrado');
    const order = await this.orderOf(actor, row.orderId);
    this.assertOpen(order);
    if (row.status !== 'previsto') throw new ConflictException('Este dia já foi confirmado no RDO: corrija pelo RDO');
    const date = iso(row.date)!;
    const data: Prisma.Service_AssignmentUncheckedUpdateInput = {};
    const shift = 'shift' in body ? this.shiftOrFail(body.shift) : shiftOf(row.shift);
    if ('shift' in body) data.shift = shift;
    const locked = await this.lockedDays(order.id, date, date);
    if (this.isLocked(locked, date, shiftOf(row.shift)) || this.isLocked(locked, date, shift)) throw new ConflictException(`O RDO de ${br(date)} está fechado: reabra o RDO para mudar a escala do dia`);
    if ('professionalId' in body) {
      if (blank(body.professionalId)) { data.professionalId = null; data.role = ''; }
      else {
        const professional = await this.prisma.commercial_Professional.findFirst({ where: { id: Number(body.professionalId), companyId: actor.companyId }, select: { id: true, name: true } });
        if (!professional) throw new BadRequestException('Função não encontrada no cadastro de profissionais');
        data.professionalId = professional.id;
        data.role = professional.name.slice(0, 80);
      }
    }
    try {
      const saved = await this.prisma.service_Assignment.update({ where: { id }, data, include: { employee: { select: { name: true } } } });
      return this.present(saved, saved.employee.name);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('A pessoa já está escalada nesta obra nessa parte do dia');
      throw error;
    }
  }

  /** Quem está na escala da obra. */
  employeesOf(orderId: number) { return orderPeople(this.prisma, orderId); }

  // ------------------------------------------------------------------ apoio da tela

  /**
   * Obras abertas para escalar (a mobilizar, agendada, em execução), com quantas
   * pessoas cada uma tem daqui para frente. As que têm zero são as "obras a escalar".
   */
  async openOrders(actor: OrderActor) {
    const visible = await ordersVisibleTo(this.prisma, actor);
    const orders = await this.prisma.service_Order.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, status: { in: ['a_mobilizar', 'agendada', 'em_execucao'] }, AND: [visible] },
      orderBy: [{ plannedStart: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }], take: 300,
      select: { id: true, number: true, title: true, status: true, customerId: true, plannedStart: true, plannedEnd: true, startedAt: true, location: true },
    });
    const now = today();
    const [customers, staffed] = await Promise.all([
      this.prisma.customer.findMany({ where: { id: { in: [...new Set(orders.map((order) => order.customerId))] } }, select: { id: true, name: true } }),
      orders.length ? this.prisma.service_Assignment.groupBy({
        by: ['orderId', 'employeeId'], where: { orderId: { in: orders.map((order) => order.id) }, status: { in: ['previsto', 'presente'] }, date: { gte: asDate(now) } },
      }) : [],
    ]);
    const customerOf = new Map(customers.map((customer) => [customer.id, customer.name]));
    const people = new Map<number, number>();
    for (const row of staffed) people.set(row.orderId, (people.get(row.orderId) ?? 0) + 1);
    return {
      today: now,
      rows: orders.map((order) => ({
        id: order.id, number: order.number, title: order.title, status: order.status, customer: customerOf.get(order.customerId) ?? null, location: order.location,
        start: iso(order.startedAt) ?? iso(order.plannedStart), end: iso(order.plannedEnd), people: people.get(order.id) ?? 0,
      })),
    };
  }

  /**
   * Cadastro rápido de terceiro (diarista, prestador): quem escala cria a pessoa
   * sem passar pelo RH, só com nome, função e telefone. O RH completa depois.
   * Nome igual a alguém do cadastro não cria outro: escolha na lista.
   */
  async quickPerson(actor: OrderActor, body: Body) {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (name.length < 3) throw new BadRequestException('Informe o nome da pessoa');
    const same = await this.prisma.hr_Employee.findFirst({ where: { companyId: actor.companyId, inactiveAt: null, name: { equals: name, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (same) throw new ConflictException(`${same.name} já está no cadastro: escolha na lista`);
    const professionalId = idOf(body.professionalId);
    if (professionalId && !(await this.prisma.commercial_Professional.findFirst({ where: { id: professionalId, companyId: actor.companyId }, select: { id: true } }))) {
      throw new BadRequestException('Função não encontrada no cadastro de profissionais');
    }
    const phone = String(body.phone ?? '').trim().slice(0, 30) || null;
    const created = await this.prisma.hr_Employee.create({ data: {
      companyId: actor.companyId, name, phone, contractType: 'terceiro', notes: 'Cadastro rápido feito na Escala',
      ...(professionalId ? { roles: { create: [{ professionalId, isPrimary: true }] } } : {}),
    }, select: { id: true, name: true } });
    return created;
  }
}

export { today as assignmentToday };
