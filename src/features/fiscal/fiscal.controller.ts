import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Post, Put, Query, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import { Permissions } from 'src/auth/decorators/permissions.decorator';
import { FiscalInvoiceService } from './invoice.service';
import { InvoiceOriginService } from './invoice.origin';
import { FiscalReceivedService } from './received.service';
import { FiscalActor, FiscalSettingsService, ibsCbsSuggestionOf } from './settings.service';
import { FiscalTaxCheckService } from './tax-check.service';

type Json = Record<string, unknown>;
const actorOf = (req: Request): FiscalActor => {
  const user = (req as Request & { user?: { sub?: number; companyId?: number } }).user;
  return { userId: Number(user?.sub ?? 0), companyId: Number(user?.companyId ?? 0) };
};
const sendFile = (res: Response, body: Buffer, fileName: string, type: string, download: boolean) => {
  res.set({
    'Content-Type': type, 'Content-Length': String(body.length), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  });
  res.end(body);
};

/** Área fiscal: configuração (certificado, série, serviços fiscais) e notas fiscais de serviço. */
@Controller('fiscal')
export class FiscalController {
  constructor(private readonly settings: FiscalSettingsService, private readonly invoices: FiscalInvoiceService, private readonly origins: InvoiceOriginService, private readonly received_: FiscalReceivedService, private readonly taxes: FiscalTaxCheckService) {}

  // configuração
  // configuração: uma por CNPJ do grupo (?entityId=; sem ele, o CNPJ padrão)
  @Permissions('view_nfse') @Get('settings')
  async getSettings(@Req() req: Request, @Query('entityId') entityId?: string) {
    const companyId = actorOf(req).companyId;
    return this.settings.get(companyId, entityId ? await this.settings.entityOf(companyId, entityId) : undefined);
  }

  @Permissions('view_nfse') @Get('settings/overview')
  overview(@Req() req: Request) { return this.settings.overview(actorOf(req).companyId); }

  @Permissions('config_fiscal') @Put('settings')
  updateSettings(@Req() req: Request, @Body() body: Json, @Query('entityId') entityId?: string) { return this.settings.update(actorOf(req), body ?? {}, entityId); }

  @Permissions('config_fiscal') @Put('settings/preferences')
  updatePreferences(@Req() req: Request, @Body() body: Json) { return this.settings.updatePreferences(actorOf(req), body ?? {}); }

  @Permissions('config_fiscal') @Post('settings/certificate') @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 60_000, files: 1 } }))
  certificate(@Req() req: Request, @UploadedFile() file: Express.Multer.File, @Body() body: Json, @Query('entityId') entityId?: string) {
    return this.settings.saveCertificate(actorOf(req), file?.buffer, body?.password, entityId ?? body?.entityId);
  }

  @Permissions('config_fiscal') @Delete('settings/certificate')
  removeCertificate(@Req() req: Request, @Query('entityId') entityId?: string) { return this.settings.removeCertificate(actorOf(req), entityId); }

  @Permissions('config_fiscal') @Post('settings/test') @HttpCode(200)
  test(@Req() req: Request, @Query('entityId') entityId?: string) { return this.settings.testConnection(actorOf(req).companyId, entityId); }

  // tabelas oficiais
  @Permissions('view_nfse') @Get('catalog/services')
  nationalCodes(@Query('q') q: string) { return this.settings.searchNationalCodes(q); }

  @Permissions('view_nfse') @Get('catalog/ibscbs-suggestion')
  ibsCbsSuggestion(@Query('code') code: string) { return ibsCbsSuggestionOf(String(code ?? '').replace(/\D/g, '').padStart(6, '0')) ?? {}; }

  @Permissions('view_nfse') @Get('catalog/indop')
  indOp() { return this.settings.listIndOp(); }

  @Permissions('view_nfse') @Get('catalog/nbs')
  nbs(@Query('q') q: string) { return this.settings.searchNbs(q); }

  // serviços fiscais
  @Permissions('view_nfse') @Get('service-codes')
  serviceCodes(@Req() req: Request, @Query('all') all?: string, @Query('entityId') entityId?: string) {
    return this.settings.listServiceCodes(actorOf(req).companyId, all === '1', Number(entityId) > 0 ? Number(entityId) : undefined);
  }

  @Permissions('config_fiscal') @Post('service-codes')
  createServiceCode(@Req() req: Request, @Body() body: Json) { return this.settings.createServiceCode(actorOf(req), body ?? {}); }

  @Permissions('config_fiscal') @Put('service-codes/:id')
  updateServiceCode(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.settings.updateServiceCode(actorOf(req), id, body ?? {}); }

  // notas
  @Permissions('view_nfse') @Get('invoices')
  list(@Req() req: Request, @Query() query: Json) { return this.invoices.list(actorOf(req).companyId, query ?? {}); }

  @Permissions('view_nfse') @Post('invoices/preview') @HttpCode(200)
  preview(@Req() req: Request, @Body() body: Json) { return this.invoices.preview(actorOf(req).companyId, body ?? {}); }

  @Permissions('emitir_nfse') @Get('invoices/from-origin')
  fromOrigin(@Req() req: Request, @Query() query: Json) { return this.origins.suggest(actorOf(req).companyId, query ?? {}); }

  // faturamento mensal (RBT12 do Simples), impostos do mês e conferência de guias
  @Permissions('view_nfse') @Get('revenue')
  revenue(@Req() req: Request, @Query() query: Json) { return this.taxes.revenue(actorOf(req).companyId, query ?? {}); }

  @Permissions('emitir_nfse') @Put('revenue')
  saveRevenue(@Req() req: Request, @Body() body: Json) { return this.taxes.saveRevenue(actorOf(req), body ?? {}, body?.source === 'bot' ? 'bot' : 'manual'); }

  // extrato do PGDAS-D (PDF): multipart "file" pela tela ou { pdfBase64 } pela Helena
  @Permissions('emitir_nfse') @Post('revenue/pgdas') @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 8 * 1024 * 1024, files: 1 } }))
  importPgdas(@Req() req: Request, @UploadedFile() file: Express.Multer.File | undefined, @Body() body: Json) { return this.taxes.importPgdas(actorOf(req), file?.buffer, body ?? {}); }

  // IBS/CBS dentro do DAS ou fora (regime regular), por CNPJ e semestre (2027 em diante)
  @Permissions('view_nfse') @Get('simples-periods')
  simplesPeriods(@Req() req: Request, @Query() query: Json) { return this.taxes.simplesPeriods(actorOf(req).companyId, query ?? {}); }

  @Permissions('emitir_nfse') @Put('simples-periods')
  saveSimplesPeriod(@Req() req: Request, @Body() body: Json) { return this.taxes.saveSimplesPeriod(actorOf(req), body ?? {}); }

  // o que falta para o faturamento dos 12 meses e as escolhas do Simples (o "!" da Helena)
  @Permissions('view_nfse') @Get('revenue/questions')
  revenueQuestions(@Req() req: Request) { return this.taxes.pendingQuestions(actorOf(req).companyId); }

  @Permissions('view_nfse') @Get('tax-month')
  taxMonth(@Req() req: Request, @Query() query: Json) { return this.taxes.month(actorOf(req).companyId, query ?? {}); }

  @Permissions('view_nfse') @Get('guide-checks')
  guideChecks(@Req() req: Request, @Query() query: Json) { return this.taxes.list(actorOf(req).companyId, query ?? {}); }

  @Permissions('view_nfse') @Post('guide-checks')
  checkGuide(@Req() req: Request, @Body() body: Json) { return this.taxes.check({ ...actorOf(req), botId: Number(body?.botId) > 0 ? Number(body.botId) : null }, body ?? {}); }

  // notas recebidas (fornecedores) e pacote do contador
  @Permissions('view_nfse') @Get('received')
  received(@Req() req: Request, @Query() query: Json) { return this.received_.list(actorOf(req).companyId, query ?? {}); }

  @Permissions('view_nfse') @Post('received/sync') @HttpCode(200)
  syncReceived(@Req() req: Request, @Body() body: Json) { return this.received_.sync(actorOf(req).companyId, body?.entityId || undefined); }

  @Permissions('create_financeiro') @Post('received/:id/payable') @HttpCode(200)
  receivedPayable(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.received_.createPayable(actorOf(req), id, body ?? {}); }

  @Permissions('view_nfse') @Post('received/:id/ignore') @HttpCode(200)
  ignoreReceived(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.received_.setStatus(actorOf(req), id, body?.undo ? 'nova' : 'ignorada'); }

  @Permissions('view_nfse') @Get('received/:id')
  receivedOne(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.received_.get(actorOf(req).companyId, id); }

  @Permissions('view_nfse') @Get('received/:id/xml')
  async receivedXml(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Res() res: Response) {
    const { body, fileName } = await this.received_.xml(actorOf(req).companyId, id);
    sendFile(res, body, fileName, 'application/xml', true);
  }

  @Permissions('view_nfse') @Get('export')
  async export(@Req() req: Request, @Res() res: Response, @Query('month') month: string, @Query('entityId') entityId?: string) {
    const { body, fileName } = await this.received_.accountantPackage(actorOf(req).companyId, month, entityId || undefined);
    sendFile(res, body, fileName, 'application/zip', true);
  }

  @Permissions('view_nfse') @Get('training/pending')
  pendingTraining(@Req() req: Request) { return this.origins.pendingTraining(actorOf(req).companyId); }

  @Permissions('view_nfse') @Get('contracts/:id/summary')
  contractSummary(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.origins.contractSummary(actorOf(req).companyId, id); }

  @Permissions('emitir_nfse') @Post('invoices/external')
  external(@Req() req: Request, @Body() body: Json) { return this.invoices.registerExternal(actorOf(req), body ?? {}); }

  @Permissions('view_nfse') @Get('invoices/:id')
  get(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.get(actorOf(req).companyId, id); }

  @Permissions('emitir_nfse') @Post('invoices')
  create(@Req() req: Request, @Body() body: Json) { return this.invoices.create(actorOf(req), body ?? {}); }

  @Permissions('emitir_nfse') @Put('invoices/:id')
  update(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.invoices.update(actorOf(req), id, body ?? {}); }

  @Permissions('emitir_nfse') @Delete('invoices/:id')
  remove(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.remove(actorOf(req), id); }

  @Permissions('emitir_nfse') @Post('invoices/:id/emit') @HttpCode(200)
  emit(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.emit(actorOf(req), id); }

  @Permissions('emitir_nfse') @Post('invoices/:id/check') @HttpCode(200)
  check(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.check(actorOf(req), id); }

  @Permissions('cancelar_nfse') @Post('invoices/:id/cancel') @HttpCode(200)
  cancel(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.invoices.cancel(actorOf(req), id, body ?? {}); }

  @Permissions('cancelar_nfse', 'emitir_nfse') @Post('invoices/:id/replace') @HttpCode(200)
  replace(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.startReplacement(actorOf(req), id); }

  @Permissions('emitir_nfse') @Get('invoices/:id/email-preview')
  emailPreview(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.invoices.emailPreview(actorOf(req).companyId, id); }

  @Permissions('emitir_nfse') @Post('invoices/:id/send') @HttpCode(200)
  send(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.invoices.send(actorOf(req), id, body ?? {}); }

  @Permissions('view_nfse') @Get('invoices/:id/pdf')
  async pdf(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Res() res: Response, @Query('download') download?: string) {
    const { body, fileName } = await this.invoices.pdf(actorOf(req).companyId, id);
    sendFile(res, body, fileName, 'application/pdf', download === '1');
  }

  @Permissions('view_nfse') @Get('invoices/:id/xml')
  async xml(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Res() res: Response) {
    const { body, fileName } = await this.invoices.xml(actorOf(req).companyId, id);
    sendFile(res, body, fileName, 'application/xml', true);
  }
}
