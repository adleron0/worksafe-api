import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import PDFDocument = require('pdfkit');
import { encryptPayload } from 'src/utils/crypto';
import { PrivateStorageService } from 'src/common/storage/private-storage.service';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * O extrato lido pelo bot não é mais aceito pela palavra do modelo: a API relê
 * o PDF anexado na conversa, procura cada linha no texto (data + valor) e soma
 * contra o resumo do banco. Caso real: Santander de outubro/2026, conta com
 * resgate automático (ContaMax) — começa e termina todo dia em zero, então
 * "saldo inicial + linhas = saldo final" fechava com as 207 linhas inventadas
 * (R$ 136.259,26) no lugar das 122 reais (R$ 96.672,91).
 */
type Row = [string, number, string];
const CASO = JSON.parse(readFileSync(join(__dirname, 'fixtures/extrato-santander-outubro-2026.json'), 'utf8')) as {
  resumo: { saldoAnterior: number; totalCreditos: number; totalDebitos: number; saldoFinal: number };
  reais: Row[];
  inventadas: Row[][];
};

const brMoney = (n: number) => Math.abs(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Texto para comparar: o "R$" do Intl vem com espaço não separável. */
const texto = (value: unknown) => JSON.stringify(value).replace(/\u00a0|\s/g, ' ');
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/**
 * PDF no leiaute do "Extrato Consolidado Inteligente" do Santander: resumo com
 * totais, movimentação com a data só na 1ª linha do dia, débito com "-" no fim,
 * saldo do dia na coluna da direita, e depois a seção de investimentos (com
 * datas e valores que não são movimento da conta).
 */
function santanderPdf(rows: Row[], opts: { totais?: boolean } = {}) {
  return new Promise<Buffer>((resolve) => {
    const doc = new PDFDocument({ margin: 30, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.fontSize(8);
    doc.text('EXTRATO CONSOLIDADO INTELIGENTE   outubro/2026');
    doc.text('Prezado Cliente, use o Pix 24h por dia. Promoção válida de 01/10 a 31/10: tarifa de 1.234,56 isenta.');
    doc.text('Resumo - outubro/2026');
    doc.text('(=) Saldo de Conta Corrente em 30/09   0,00');
    if (opts.totais !== false) {
      doc.text(`(+) Total de Créditos   ${brMoney(CASO.resumo.totalCreditos)}`);
      doc.text(`(-) Total de Débitos   ${brMoney(CASO.resumo.totalDebitos)}`);
    }
    doc.text('(=) Saldo de Conta Corrente em 31/10   0,00');
    doc.text('(+) Saldo de Investimentos com Resgate Automático**   16.551,24');
    doc.text('Conta Corrente   Movimentação');
    doc.text('Data   Descrição   Nº Documento   Movimentos (R$) Créditos Débitos   Saldo (R$)');
    doc.text('SALDO EM 30/09   0,00');
    let last = '';
    for (const [date, amount, memo] of rows) {
      const head = date !== last ? `${dm(date)}   ` : '';
      last = date;
      const value = amount < 0 ? `${brMoney(amount)}-` : brMoney(amount);
      doc.text(`${head}${memo}   -   ${value}${memo.startsWith('RESGATE CONTAMAX') ? '   0,00' : ''}`);
    }
    doc.text('SALDO EM 31/10   0,00');
    doc.text('Investimentos  ContaMax Empresarial');
    doc.text('01/10   APLICACAO CDB   16.551,24');
    doc.text('31/10   RENDIMENTO   1.111,11');
    doc.end();
  });
}

describe('Financeiro — extrato do bot conferido com o PDF (e2e)', () => {
  const FIN = ['list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  const ALL = ['usar_mcp', 'usar_bots', ...FIN, 'importar_extrato_bots'];
  let jwt: JwtService;
  let catalog: ToolCatalogService;
  let storage: PrivateStorageService;
  let userId = 0;

  beforeAll(async () => { const app = await bootTestApp(); jwt = app.get(JwtService); catalog = app.get(ToolCatalogService); storage = app.get(PrivateStorageService); });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number) => ({
    Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions: ALL, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}`,
  });
  const api = () => request(httpServer());
  const linhas = (rows: Row[]) => rows.map(([data, valor, historico]) => ({ data, valor, historico }));

  /** Empresa, conta Santander com saldo zero em 30/09 e a conversa com o bot do Financeiro, com o PDF anexado. */
  async function cenario(pdf?: Buffer) {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    await setUserPermissions(userId, ALL);
    const bank = (await api().post('/financial-bank-accounts').set(auth(company.id)).send({ name: 'Santander CC', type: 'corrente', openingBalance: 0, openingBalanceDate: '2026-09-30' }).expect(201)).body;
    await api().get('/ai/bots').set(auth(company.id)).expect(200);
    const bot = await db.ai_Bot.findFirstOrThrow({ where: { companyId: company.id, key: 'financeiro' } });
    const conversation = await db.ai_Conversation.create({ data: { companyId: company.id, userId, botId: bot.id, title: 'Extrato' } });
    if (pdf) {
      const key = `ai/${company.id}/${conversation.id}/extrato-outubro`;
      await storage.put(key, pdf, 'application/pdf');
      await db.ai_Message.create({ data: { conversationId: conversation.id, role: 'user', content: { text: 'pode fazer estes lançamentos no sistema?', attachments: [{ name: 'extrato-consolidado-pj.pdf', mediaType: 'application/pdf', size: pdf.length, key }] } } });
    }
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'bots', botId: bot.id, conversationId: conversation.id };
    const call = async (tool: string, input: Record<string, unknown> = {}, extra: Partial<ToolContext> = {}) => {
      const out = await catalog.call({ ...ctx, ...extra }, tool, input, null);
      return { ...out, data: JSON.parse(out.content) };
    };
    return { company, bank, db, call };
  }

  it('PDF bom: as 122 linhas reais estão no PDF e somam o resumo do banco; o rascunho mostra a conferência e pode ser lançado', async () => {
    const { company, bank, call, db } = await cenario(await santanderPdf(CASO.reais));
    const lido = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, periodoDe: '2026-10-01', periodoAte: '2026-10-31', lancamentos: linhas(CASO.reais) });
    expect(lido.status).toBe('ok');
    expect(lido.data.conferencia).toMatchObject({ confere: true, entradas: 96672.91, saidas: -96672.91 });
    expect(lido.data.conferenciaComPdf).toMatchObject({
      situacao: 'confere', travaOLancamento: false, motivos: [], linhasAchadasNoPdf: 122, linhasQueNaoEstaoNoPdf: 0,
      resumoDoPdf: { saldoAnterior: 0, totalDeCreditos: 96672.91, totalDeDebitos: 96672.91, saldoFinal: 0 },
      somaDasLinhas: { creditos: 96672.91, debitos: 96672.91 },
    });
    expect(lido.data.podeLancar).toBe(true);
    expect(lido.data.proximoPasso).toContain('Todas as linhas estão no PDF');

    // a tela recebe a mesma conferência, linha a linha
    const tela = (await api().get(`/financial/statement-drafts/${lido.data.rascunhoId}`).set(auth(company.id)).expect(200)).body;
    expect(tela.pdf).toMatchObject({ source: 'pdf', status: 'confere', blocks: false, found: 122, missing: 0 });
    expect(tela.canApply).toBe(true);
    expect(tela.check.zeroBalances).toBe(true);
    expect(tela.items.every((item: any) => item.pdf === 'achada')).toBe(true);
    const lista = (await api().get('/financial/statement-drafts').set(auth(company.id)).expect(200)).body;
    expect(lista[0].pdf).toEqual({ status: 'confere', blocks: false, missing: 0 });

    // o cartão de confirmação diz que foi conferido com o PDF
    const cartao = await call('fin_lancar_extrato', { rascunhoId: lido.data.rascunhoId });
    expect(cartao.status).toBe('pending');
    const card = await db.ai_PendingAction.findUniqueOrThrow({ where: { id: cartao.data.acaoPendenteId } });
    expect(texto(card.details)).toContain('Conferido com o PDF');
    expect(texto(card.details)).toContain('122 linha(s) achadas no PDF');
  });

  it('linhas inventadas (o caso de outubro): 207 linhas em 2 partes que fecham em zero, nenhuma está no PDF — nada é lançado', async () => {
    const { company, bank, call, db } = await cenario(await santanderPdf(CASO.reais));
    const [p1, p2] = CASO.inventadas;
    expect(p1.length + p2.length).toBe(207);
    const parte1 = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, periodoDe: '2026-10-01', periodoAte: '2026-10-15', arquivo: 'extrato-consolidado-pj.pdf (parte 1: 01/10 a 15/10)', lancamentos: linhas(p1) });
    const parte2 = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, periodoDe: '2026-10-16', periodoAte: '2026-10-31', arquivo: 'extrato-consolidado-pj.pdf (parte 2: 16/10 a 31/10)', lancamentos: linhas(p2) });

    // a conta antiga passava: saldo zero + linhas = saldo zero
    expect(parte1.data.conferencia.confere).toBe(true);
    expect(parte2.data.conferencia.confere).toBe(true);
    // a conferência com o PDF não
    expect(parte1.data.conferenciaComPdf).toMatchObject({ situacao: 'nao_confere', travaOLancamento: true, linhasAchadasNoPdf: 0, linhasQueNaoEstaoNoPdf: 95 });
    expect(parte2.data.conferenciaComPdf).toMatchObject({ situacao: 'nao_confere', travaOLancamento: true, linhasAchadasNoPdf: 0, linhasQueNaoEstaoNoPdf: 112 });
    expect(parte2.data.conferenciaComPdf.naoAchadas[0]).toMatchObject({ linha: 1 });
    expect(parte2.data.podeLancar).toBe(false);
    expect(parte2.data.proximoPasso).toMatch(/não existem no PDF.*Não invente/);
    // as duas partes do mesmo PDF somam juntas contra o resumo: 136.259,26 × 96.672,91
    const tela = (await api().get(`/financial/statement-drafts/${parte2.data.rascunhoId}`).set(auth(company.id)).expect(200)).body;
    expect(tela.pdf.group).toEqual({ draftIds: [parte1.data.rascunhoId, parte2.data.rascunhoId], credits: 136259.26, debits: 136259.26 });
    expect(texto(tela.pdf.reasons)).toContain('somam R$ 136.259,26 de créditos e R$ 136.259,26 de débitos; o resumo do PDF diz R$ 96.672,91 e R$ 96.672,91');
    expect(tela.items.every((item: any) => item.pdf === 'nao_achada')).toBe(true);
    expect(tela.canApply).toBe(false);

    // nem o bot nem a tela conseguem lançar
    const cartao = await call('fin_lancar_extrato', { rascunhoId: parte1.data.rascunhoId });
    expect(cartao.status).toBe('refused');
    expect(cartao.content).toContain('conferência com o PDF não passou');
    const negado = await api().post(`/financial/statement-drafts/${parte2.data.rascunhoId}/apply`).set(auth(company.id)).send({}).expect(400);
    expect(negado.body.message).toContain('conferência com o PDF não passou');
    expect(await db.financial_Payable.count({ where: { companyId: company.id } })).toBe(0);
    expect(await db.financialRecords.count({ where: { companyId: company.id } })).toBe(0);
  });

  it('em partes: a 1ª parte espera a 2ª, as duas juntas batem com o resumo, e descartar uma trava a outra de novo', async () => {
    const { company, bank, call } = await cenario(await santanderPdf(CASO.reais));
    const ate15 = CASO.reais.filter(([date]) => date <= '2026-10-15');
    const depois = CASO.reais.filter(([date]) => date > '2026-10-15');
    const parte1 = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, lancamentos: linhas(ate15) });
    expect(parte1.data.conferenciaComPdf).toMatchObject({ situacao: 'nao_confere', linhasQueNaoEstaoNoPdf: 0 });
    expect(parte1.data.proximoPasso).toContain('mande as outras partes');
    const parte2 = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, lancamentos: linhas(depois) });
    expect(parte2.data.conferenciaComPdf).toMatchObject({ situacao: 'confere', somaDasLinhas: { creditos: 96672.91, debitos: 96672.91 } });
    const ver = async (id: number) => (await api().get(`/financial/statement-drafts/${id}`).set(auth(company.id)).expect(200)).body;
    expect((await ver(parte1.data.rascunhoId)).pdf.status).toBe('confere');

    await api().patch(`/financial/statement-drafts/${parte2.data.rascunhoId}/discard`).set(auth(company.id)).expect(200);
    const sozinha = await ver(parte1.data.rascunhoId);
    expect(sozinha.pdf).toMatchObject({ status: 'nao_confere', blocks: true });
    expect(sozinha.canApply).toBe(false);
  });

  it('linha alterada ou repetida no meio das reais: só ela fica marcada, e ela sozinha trava o lançamento', async () => {
    const { company, bank, call } = await cenario(await santanderPdf(CASO.reais));
    const rows = CASO.reais.map((row) => [...row] as Row);
    const tarifa = rows.findIndex(([, , memo]) => memo.startsWith('TARIFA MENSALIDADE'));
    rows[tarifa][1] = -149; // o PDF diz 118,50
    const pix = rows.findIndex(([, amount, memo]) => memo === 'PIX ENVIADO' && amount < -1000);
    rows.splice(pix + 1, 0, [...rows[pix]] as Row); // o mesmo PIX mandado duas vezes; o PDF tem um
    const lido = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, lancamentos: linhas(rows) });
    expect(lido.data.conferenciaComPdf).toMatchObject({ situacao: 'nao_confere', linhasAchadasNoPdf: 121, linhasQueNaoEstaoNoPdf: 2 });
    expect(lido.data.conferenciaComPdf.naoAchadas.map((l: any) => l.linha)).toEqual([tarifa + 1, pix + 2]);
    const tela = (await api().get(`/financial/statement-drafts/${lido.data.rascunhoId}`).set(auth(company.id)).expect(200)).body;
    expect(tela.items.filter((item: any) => item.pdf === 'nao_achada').length).toBe(2);
    await api().post(`/financial/statement-drafts/${lido.data.rascunhoId}/apply`).set(auth(company.id)).send({}).expect(400);
  });

  it('PDF sem "Total de Créditos/Débitos" e saldo zero nas pontas: não há como provar a soma, então trava', async () => {
    const { bank, call } = await cenario(await santanderPdf(CASO.reais, { totais: false }));
    const lido = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, lancamentos: linhas(CASO.reais) });
    expect(lido.data.conferenciaComPdf).toMatchObject({ situacao: 'nao_confere', travaOLancamento: true, linhasQueNaoEstaoNoPdf: 0 });
    expect(lido.data.conferenciaComPdf.motivos.join(' ')).toContain('saldo zero no início e no fim não prova a soma');
    expect((await call('fin_lancar_extrato', { rascunhoId: lido.data.rascunhoId })).status).toBe('refused');
  });

  it('sem PDF (MCP): saldo zero nas pontas só passa com os totais do resumo, e eles têm de bater com as linhas', async () => {
    const { bank, call, db } = await cenario();
    const mcp = { origin: 'mcp' as const, botId: null, conversationId: null };
    const [p1] = CASO.inventadas;
    const semTotais = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, lancamentos: linhas(p1) }, mcp);
    expect(semTotais.data.conferenciaComPdf).toMatchObject({ situacao: 'sem_pdf', travaOLancamento: true });
    expect(semTotais.data.conferenciaComPdf.motivos[0]).toContain('informe o Total de Créditos e o Total de Débitos');
    expect((await call('fin_lancar_extrato', { rascunhoId: semTotais.data.rascunhoId }, mcp)).status).toBe('refused');

    const errados = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, totalCreditos: 96672.91, totalDebitos: 96672.91, lancamentos: linhas(p1), substituiRascunhoId: semTotais.data.rascunhoId }, mcp);
    expect(errados.data.conferenciaComPdf).toMatchObject({ situacao: 'sem_pdf', travaOLancamento: true });

    const certos = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 0, saldoFinal: 0, totalCreditos: 96672.91, totalDebitos: 96672.91, lancamentos: linhas(CASO.reais), substituiRascunhoId: errados.data.rascunhoId }, mcp);
    expect(certos.data.conferenciaComPdf).toMatchObject({ situacao: 'sem_pdf', travaOLancamento: false });
    expect(certos.data.podeLancar).toBe(true);
    const cartao = await call('fin_lancar_extrato', { rascunhoId: certos.data.rascunhoId }, mcp);
    expect(cartao.status).toBe('pending');
    const card = await db.ai_PendingAction.findUniqueOrThrow({ where: { id: cartao.data.acaoPendenteId } });
    expect(texto(card.details)).toContain('Sem PDF');

    // com saldo de verdade nas pontas, a conta da soma continua valendo sozinha (como antes)
    const comSaldo = await call('fin_ler_extrato', { contaBancariaId: bank.id, saldoInicial: 100, saldoFinal: 90, lancamentos: [{ data: '2026-11-03', valor: -10, historico: 'TARIFA' }] }, mcp);
    expect(comSaldo.data.conferenciaComPdf).toMatchObject({ situacao: 'sem_pdf', travaOLancamento: false });
  });
});
