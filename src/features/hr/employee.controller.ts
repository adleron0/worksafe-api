import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import * as multer from 'multer';
import { Request, Response } from 'express';
import { Permissions } from 'src/auth/decorators/permissions.decorator';
import { permissionsOf } from 'src/features/commercial/proposal.controller';
import { DOCUMENTS_VIEW_PERMISSION, DOCUMENT_MAX_BYTES, EmployeeDocumentService, UploadedDocument } from './document.service';
import { EmployeeActor, EmployeeService, OCCURRENCES_VIEW_PERMISSION, OCCURRENCES_WRITE_PERMISSION, PERSONAL_PERMISSION } from './employee.service';

const actorOf = (req: Request): EmployeeActor => {
  const user = (req as Request & { user?: { sub?: number; companyId?: number; permissions?: unknown } }).user;
  const permissions = permissionsOf(user?.permissions);
  return {
    userId: Number(user?.sub ?? 0), companyId: Number(user?.companyId ?? 0),
    seesPersonal: permissions.includes(PERSONAL_PERMISSION),
    seesOccurrences: permissions.includes(OCCURRENCES_VIEW_PERMISSION) || permissions.includes(OCCURRENCES_WRITE_PERMISSION),
    writesOccurrences: permissions.includes(OCCURRENCES_WRITE_PERMISSION),
  };
};
type Json = Record<string, unknown>;
/** O anexo passa pela memória da API até o armazenamento privado: nunca vai para o bucket público. */
const UPLOAD = { storage: multer.memoryStorage(), limits: { fileSize: DOCUMENT_MAX_BYTES } };

/** Funcionários (RH): cadastro, funções e histórico. */
@Controller('employees')
export class EmployeeController {
  constructor(private readonly employees: EmployeeService, private readonly documents: EmployeeDocumentService) {}

  @Permissions('list_funcionarios') @Get()
  async list(@Req() req: Request, @Query() query: Record<string, string>) {
    const actor = actorOf(req);
    const result = await this.employees.list(actor, query ?? {});
    // o sinal de documentos (em dia, a vencer, vencido, faltando) só vai para quem pode ver documentos
    const user = (req as Request & { user?: { permissions?: unknown } }).user;
    if (!permissionsOf(user?.permissions).includes(DOCUMENTS_VIEW_PERMISSION)) return { ...result, rows: result.rows.map((row) => ({ ...row, documents: null })) };
    const signals = await this.documents.signals(actor.companyId, result.rows.map((row) => row.id));
    return { ...result, rows: result.rows.map((row) => ({ ...row, documents: signals.get(row.id) ?? null })) };
  }

  /** Profissionais (funções) para o RH: nome, salário e quantos exercem. Sem custo hora (dado do Comercial). */
  @Permissions('list_profissionais|list_comercial') @Get('professionals')
  professionals(@Req() req: Request) { return this.employees.professionals(actorOf(req)); }

  /** Ausências de todos (férias, atestado, licença, folga, falta...): a lista do menu Pessoas. */
  @Permissions('view_funcionarios|view_alocacao') @Get('absences')
  absences(@Req() req: Request, @Query() query: Record<string, string>) { return this.employees.absences(actorOf(req), query ?? {}); }

  /** A mesma ausência para várias pessoas de uma vez (férias coletivas, recesso). */
  @Permissions('update_ocorrencias_funcionarios') @Post('absences')
  addAbsences(@Req() req: Request, @Body() body: Json) { return this.employees.addAbsences(actorOf(req), body ?? {}); }

  /** Quem precisa ter férias programadas (estimativa pela admissão). */
  @Permissions('view_funcionarios|view_alocacao') @Get('vacation-due')
  vacationDue(@Req() req: Request, @Query() query: Record<string, string>) { return this.employees.vacationDue(actorOf(req), query ?? {}); }

  /** Feriados nacionais (calculados) e os dias sem expediente da empresa. */
  @Permissions('view_funcionarios|view_alocacao') @Get('holidays')
  holidays(@Req() req: Request, @Query() query: Record<string, string>) { return this.employees.holidays(actorOf(req), query ?? {}); }

  @Permissions('update_alocacao') @Post('holidays')
  createHoliday(@Req() req: Request, @Body() body: Json) { return this.employees.createHoliday(actorOf(req), body ?? {}); }

  @Permissions('update_alocacao') @Put('holidays/:holidayId')
  updateHoliday(@Param('holidayId', ParseIntPipe) holidayId: number, @Req() req: Request, @Body() body: Json) { return this.employees.updateHoliday(actorOf(req), holidayId, body ?? {}); }

  @Permissions('update_alocacao') @Delete('holidays/:holidayId')
  removeHoliday(@Param('holidayId', ParseIntPipe) holidayId: number, @Req() req: Request) { return this.employees.removeHoliday(actorOf(req), holidayId); }

  @Permissions('list_funcionarios') @Get('options')
  options(@Req() req: Request) { return this.employees.options(actorOf(req)); }

  /** Mapa de alocação: quem está em qual obra, quem está livre e quem está indisponível numa janela de datas. */
  @Permissions('view_alocacao') @Get('allocation')
  allocation(@Req() req: Request, @Query() query: Record<string, string>) { return this.employees.allocation(actorOf(req), query ?? {}); }

  /** A alocação de um dia por lugar: quem está em cada ponto do mapa, quem está livre e quem está indisponível. */
  @Permissions('view_alocacao') @Get('allocation/map')
  allocationMap(@Req() req: Request, @Query() query: Record<string, string>) { return this.employees.allocationMap(actorOf(req), query ?? {}); }

  /** A alocação de uma pessoa só (a aba Alocação da ficha). */
  @Permissions('view_funcionarios') @Get(':id/allocation')
  allocationOf(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Query() query: Record<string, string>) { return this.employees.allocation(actorOf(req), query ?? {}, id); }

  @Permissions('view_funcionarios') @Get(':id')
  get(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.employees.get(actorOf(req), id); }

  @Permissions('create_funcionarios') @Post()
  create(@Req() req: Request, @Body() body: Json) { return this.employees.create(actorOf(req), body ?? {}); }

  @Permissions('update_funcionarios') @Put(':id')
  update(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.employees.update(actorOf(req), id, body ?? {}); }

  @Permissions('inactive_funcionarios') @Patch(':id/inactive')
  inactivate(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.employees.setActive(actorOf(req), id, false); }

  @Permissions('activate_funcionarios') @Patch(':id/active')
  activate(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.employees.setActive(actorOf(req), id, true); }

  /** Histórico: a rota pede ver o funcionário; lançar pede a permissão de ocorrências, conferida no serviço. */
  @Permissions('view_funcionarios') @Post(':id/events')
  addEvent(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.employees.addEvent(actorOf(req), id, body ?? {}); }

  @Permissions('view_funcionarios') @Patch(':id/events/:eventId')
  endEvent(@Param('id', ParseIntPipe) id: number, @Param('eventId', ParseIntPipe) eventId: number, @Req() req: Request, @Body() body: Json) {
    return this.employees.endEvent(actorOf(req), id, eventId, body ?? {});
  }

  /** Anexo do registro (atestado, aviso de férias assinado): enviar pede lançar ocorrências; abrir, ver o histórico. */
  @Permissions('view_funcionarios') @Post(':id/events/:eventId/file')
  @UseInterceptors(FileInterceptor('file', UPLOAD))
  attachEventFile(@Param('id', ParseIntPipe) id: number, @Param('eventId', ParseIntPipe) eventId: number, @Req() req: Request, @UploadedFile() file?: UploadedDocument) {
    return this.employees.attachEventFile(actorOf(req), id, eventId, file);
  }

  @Permissions('view_funcionarios') @Get(':id/events/:eventId/file')
  async eventFile(@Param('id', ParseIntPipe) id: number, @Param('eventId', ParseIntPipe) eventId: number, @Req() req: Request, @Res() res: Response, @Query('download') download?: string) {
    const { body, fileName, mimeType } = await this.employees.eventFile(actorOf(req), id, eventId);
    res.set({
      'Content-Type': mimeType, 'Content-Length': String(body.length), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    });
    res.end(body);
  }

  @Permissions('view_funcionarios') @Delete(':id/events/:eventId')
  removeEvent(@Param('id', ParseIntPipe) id: number, @Param('eventId', ParseIntPipe) eventId: number, @Req() req: Request) {
    return this.employees.removeEvent(actorOf(req), id, eventId);
  }
}
