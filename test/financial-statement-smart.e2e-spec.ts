import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { memoDocs, pixIn, ruleKey, subsetSum } from 'src/features/financial/statement-match';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Conciliação inteligente: quem é o favorecido pelo histórico (CNPJ, CPF
 * mascarado, chave PIX), funcionário na conta a pagar, juros e desconto, várias
 * contas num movimento, retenção de imposto, repasse do Asaas, regras
 * aprendidas e o fechamento do mês.
 */
describe('Financeiro — conciliação inteligente do extrato (e2e)', () => {
  const FIN = ['list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  const ALL = ['usar_mcp', ...FIN, 'importar_extrato_bots'];
  let jwt: JwtService;
  let catalog: ToolCatalogService;
  let userId = 0;

  beforeAll(async () => { const app = await bootTestApp(); jwt = app.get(JwtService); catalog = app.get(ToolCatalogService); });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, permissions: string[] = ALL) => ({
    Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}`,
  });
  const api = () => request(httpServer());
  const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const plus = (days: number) => { const d = new Date(`${today()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'mcp' };
    const call = async (tool: string, input: Record<string, unknown> = {}) => {
      const out = await catalog.call(ctx, tool, input, null);
      return { ...out, data: JSON.parse(out.content) };
    };
    const bank = (await api().post('/financial-bank-accounts').set(auth(company.id)).send({ name: 'Itaú', type: 'corrente', openingBalance: 1000, openingBalanceDate: plus(-40) }).expect(201)).body;
    const plano = await call('fin_plano_de_contas');
    const leaf = (tree: any, nature: string): any => {
      const nodes = Array.isArray(tree) ? tree : tree?.rows ?? tree?.accounts ?? tree?.tree ?? [];
      for (const node of nodes) {
        if (node.nature === nature && node.acceptsEntries) return node;
        const inner = leaf(node.children ?? [], nature);
        if (inner) return inner;
      }
      return null;
    };
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } as any });
    const state = await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } as any });
    const city = await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } as any });
    const customer = await db.customer.create({
      data: { name: 'Indústria Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id, phone: '8133334444', email: 'fin@alfa.local', stateId: state.id, cityId: city.id },
    });
    // extrato: só o que cada teste manda; a soma confere sempre
    const draft = async (lines: Array<{ date: string; amount: number; memo: string }>, opening = 1000) => {
      const closing = Math.round((opening + lines.reduce((sum, l) => sum + l.amount, 0)) * 100) / 100;
      return (await api().post('/financial/statement-drafts').set(auth(company.id)).send({ bankAccountId: bank.id, openingBalance: opening, closingBalance: closing, lines, source: 'mcp' }).expect(201)).body;
    };
    const apply = async (id: number) => (await api().post(`/financial/statement-drafts/${id}/apply`).set(auth(company.id)).send({}).expect(201)).body;
    return { db, company, call, bank, despesa: leaf(plano.data, 'despesa'), receita: leaf(plano.data, 'receita'), customer, draft, apply };
  }

  it('lê documentos, chave PIX e a chave da regra; acha várias contas que somam o valor', () => {
    expect(memoDocs('PIX ENVIADO 12.345.678/0001-90 CEMIG').full).toEqual(['12345678000190']);
    expect(memoDocs('TED 123.456.789-09 JOAO').full).toEqual(['12345678909']);
    expect(memoDocs('PIX ENVIADO ***.456.789-** JOAO').masked).toEqual(['456789']);
    expect(pixIn('financeiro@cemig.com.br', memoDocs('PIX ENV FINANCEIRO@CEMIG.COM.BR'))).toBe(true);
    expect(pixIn('(81) 99999-8888', memoDocs('PIX 81999998888 FULANO'))).toBe(true);
    expect(ruleKey('TARIFA MANUTENCAO CONTA 11/2026')).toBe('tarifa manutencao conta');
    expect(ruleKey('PIX RECEBIDO 12345')).toBeNull();
    expect(subsetSum([100, 70, 50, 30], 150)).toEqual([0, 2]);
    expect(subsetSum([100, 70], 150)).toBeNull();
  });

  it('favorecido pelo CNPJ e pelo CPF mascarado; funcionário vira favorecido da conta a pagar', async () => {
    const { db, company, call, draft, apply, despesa } = await cenario();
    const cemig = (await api().post('/financial-suppliers').set(auth(company.id)).send({ name: 'Cemig', document: '12345678000190' }).expect(201)).body;
    const joao = await db.hr_Employee.create({ data: { companyId: company.id, name: 'João Silva', cpf: '12345678909' } });

    const d = await draft([
      { date: plus(-10), amount: -250, memo: 'PIX ENVIADO 12.345.678/0001-90 CEMIG' },
      { date: plus(-8), amount: -1800, memo: 'PIX ENVIADO ***.456.789-** JOAO S' },
    ]);
    expect(d.items[0]).toMatchObject({ status: 'sem_par', party: { kind: 'supplier', id: cemig.id, how: 'CNPJ no histórico' }, proposed: { action: 'criar', supplierId: cemig.id } });
    expect(d.items[1]).toMatchObject({ party: { kind: 'employee', id: joao.id, how: 'CPF mascarado no histórico' }, proposed: { action: 'criar', employeeId: joao.id } });

    const lido = await call('fin_ver_rascunho_extrato', { rascunhoId: d.id });
    expect(lido.data.linhasParaDecidir[1].quemE).toContain('funcionário');
    await call('fin_sugerir_classificacao_extrato', { rascunhoId: d.id, linhas: [{ linha: 1, acao: 'criar', contaDoPlanoId: despesa.id }, { linha: 2, acao: 'criar', contaDoPlanoId: despesa.id, descricao: 'Salário' }] });
    const out = await apply(d.id);
    expect(out.applied).toBe(2);
    const salario = await db.financial_Payable.findFirst({ where: { companyId: company.id, description: 'Salário' } });
    expect(salario).toMatchObject({ employeeId: joao.id, status: 'paga' });
    expect(await db.financial_Payable.findFirst({ where: { companyId: company.id, supplierId: cemig.id } })).toBeTruthy();

    // na lista e no filtro de contas a pagar
    const lista = (await api().get('/financial/payables').query({ view: 'pagas', employeeId: joao.id }).set(auth(company.id)).expect(200)).body;
    expect(JSON.stringify(lista)).toContain('João Silva');
    const options = (await api().get('/financial/employee-options').set(auth(company.id)).expect(200)).body;
    expect(options).toEqual([{ id: joao.id, name: 'João Silva' }]);
    expect(JSON.stringify(options)).not.toContain('12345678909');
    // cadastro direto com funcionário
    await api().post('/financial-payables').set(auth(company.id)).send({ description: 'Reembolso', value: 80, dueDate: plus(5), employeeId: joao.id }).expect(201);
    const outra = await makeCompany();
    const estranho = await db.hr_Employee.create({ data: { companyId: outra.id, name: 'Outro' } });
    await api().post('/financial-payables').set(auth(company.id)).send({ description: 'X', value: 1, dueDate: plus(5), employeeId: estranho.id }).expect(400);
  });

  it('juros de boleto pago atrasado, várias contas num PIX e desconto só do mesmo favorecido', async () => {
    const { db, company, draft, apply } = await cenario();
    const forn = (await api().post('/financial-suppliers').set(auth(company.id)).send({ name: 'Andaimes SA', document: '22333444000155' }).expect(201)).body;
    const pay = async (description: string, value: number, dueDate: string, supplierId?: number) => (await api().post('/financial-payables').set(auth(company.id)).send({ description, value, dueDate, supplierId }).expect(201)).body;
    const aluguel = await pay('Aluguel', 1000, plus(-15));
    const b1 = await pay('Boleto 1', 300, plus(-12), forn.id);
    const b2 = await pay('Boleto 2', 200, plus(-11), forn.id);
    await pay('Boleto 3', 1500, plus(-11), forn.id);
    const parecida = await pay('Conta parecida', 1010, plus(-14));
    const nota = await pay('Nota 77', 400, plus(-2), forn.id);

    const d = await draft([
      { date: plus(-10), amount: -1032.5, memo: 'PAG BOLETO ALUGUEL' }, // 5 dias depois do vencimento, com juros
      { date: plus(-10), amount: -500, memo: 'PIX ENVIADO ANDAIMES' }, // dois boletos juntos
      { date: plus(-3), amount: -390, memo: 'PIX 22.333.444/0001-55' }, // desconto de 2,5% do mesmo fornecedor
      { date: plus(-3), amount: -380, memo: 'PIX OUTRO' }, // 5% a menos sem saber de quem é: não vira par
    ]);
    // duas contas cabem com juros (aluguel e a parecida) e o histórico não diz de quem é: a pessoa escolhe
    expect(d.items[0]).toMatchObject({ status: 'sugerido', ambiguous: true, proposed: { action: 'ignorar' } });
    expect(d.items[0].candidates.map((c: any) => c.id).sort()).toEqual([aluguel.id, parecida.id].sort());
    expect(d.items[1].candidates[0]).toMatchObject({ ids: [b1.id, b2.id], value: 500 });
    expect(d.items[1].proposed).toMatchObject({ action: 'baixar', targetIds: [b1.id, b2.id] });
    expect(d.items[2].candidates[0]).toMatchObject({ id: nota.id, adjustment: -10 });
    expect(d.items[3].status).toBe('sem_par');

    await api().put(`/financial/statement-drafts/${d.id}/suggestions`).set(auth(company.id)).send({ items: [{ index: 0, action: 'baixar', type: 'payable', targetId: aluguel.id }, { index: 3, action: 'ignorar' }] }).expect(200);
    const out = await apply(d.id);
    expect(out.errors).toEqual([]);
    expect(await db.financial_Payable.findUnique({ where: { id: aluguel.id } })).toMatchObject({ status: 'paga' });
    expect(Number((await db.financial_Payable.findUnique({ where: { id: aluguel.id } }))!.interestValue)).toBe(32.5);
    for (const id of [b1.id, b2.id]) expect((await db.financial_Payable.findUnique({ where: { id } }))!.status).toBe('paga');
    expect(Number((await db.financial_Payable.findUnique({ where: { id: nota.id } }))!.discountValue)).toBe(10);
    const ref = (await db.financial_Payable.findUnique({ where: { id: b1.id } }))!.statementRef;
    expect((await db.financial_Payable.findUnique({ where: { id: b2.id } }))!.statementRef).toBe(ref);
    // relendo, tudo fica conciliado
    const again = await draft([{ date: plus(-10), amount: -500, memo: 'PIX ENVIADO ANDAIMES' }]);
    expect(again.items[0].status).toBe('conciliado');
  });

  it('recebimento menor com ISS retido pela nota: grava a retenção e baixa pelo líquido', async () => {
    const { db, company, customer, draft, apply, call } = await cenario();
    const record = (await api().post('/financial-records').set(auth(company.id)).send({ customerId: customer.id, value: 1000, dueDate: plus(-6), description: 'Serviço NR-35', paymentMethod: 'transferencia' }).expect(201)).body;
    const invoice = await db.fiscal_Invoice.create({
      data: {
        companyId: company.id, status: 'autorizada', taker: {}, service: {}, description: 'Serviço', placeOfService: '2611606', competence: new Date(`${plus(-20)}T12:00:00Z`),
        grossValue: 1000, issRate: 5, issValue: 50, issWithheld: true, federalRetentions: { ir: 15 }, netValue: 935,
        links: { create: { amount: 1000, financialRecordId: record.id } },
      },
    });
    expect(invoice.id).toBeGreaterThan(0);
    const d = await draft([{ date: plus(-5), amount: 935, memo: 'TED RECEBIDA 11.222.333/0001-81 INDUSTRIA ALFA' }]);
    expect(d.items[0]).toMatchObject({ status: 'sugerido', party: { kind: 'customer', id: customer.id }, candidates: [{ id: record.id, retentions: [{ tax: 'iss', value: 50 }, { tax: 'ir', value: 15 }] }] });
    const lido = await call('fin_ver_rascunho_extrato', { rascunhoId: d.id });
    expect(lido.data.linhasParaDecidir[0].par).toContain('retenção de ISS');
    await apply(d.id);
    const after = await db.financialRecords.findUnique({ where: { id: record.id }, include: { retentions: true } });
    expect(after).toMatchObject({ status: 'received' });
    expect(Number(after!.netValue)).toBe(935);
    expect(Number(after!.receivedValue)).toBe(935);
    expect(after!.discountValue).toBeNull();
    expect(after!.retentions.map((r) => r.tax).sort()).toEqual(['ir', 'iss']);
  });

  it('repasse do Asaas e conta de outro CNPJ do grupo viram transferência', async () => {
    const { db, company, bank, draft, apply } = await cenario();
    const asaas = await db.financial_BankAccount.create({ data: { companyId: company.id, name: 'Asaas', type: 'gateway', gateway: 'asaas', openingBalance: 5000, openingBalanceDate: new Date(`${plus(-40)}T12:00:00Z`) } });
    const poupanca = (await api().post('/financial-bank-accounts').set(auth(company.id)).send({ name: 'Poupança', type: 'poupanca', holderDocument: '55.666.777/0001-88', openingBalance: 0, openingBalanceDate: plus(-40) }).expect(201)).body;
    const d = await draft([
      { date: plus(-4), amount: 700, memo: 'TED RECEBIDA ASAAS GESTAO FINANCEIRA' },
      { date: plus(-3), amount: -200, memo: 'TED MESMA TITULARIDADE 55666777000188' },
    ]);
    expect(d.items[0]).toMatchObject({ transfer: { otherBankAccountId: asaas.id, reason: 'repasse do saldo do Asaas' }, proposed: { action: 'transferir', otherBankAccountId: asaas.id } });
    expect(d.items[1]).toMatchObject({ proposed: { action: 'transferir', otherBankAccountId: poupanca.id } });
    await apply(d.id);
    const transfers = await db.financial_Transfer.findMany({ where: { companyId: company.id }, orderBy: { id: 'asc' } });
    expect(transfers.map((t) => [t.fromBankAccountId, t.toBankAccountId, Number(t.value)])).toEqual([[asaas.id, bank.id, 700], [bank.id, poupanca.id, 200]]);
  });

  it('aprende a regra ao lançar e propõe a mesma classificação no mês seguinte; regra à mão pelo assistente', async () => {
    const { company, call, draft, apply, despesa } = await cenario();
    const d1 = await draft([{ date: plus(-35), amount: -45.9, memo: 'TARIFA MANUTENCAO CONTA 10/2026' }]);
    await api().put(`/financial/statement-drafts/${d1.id}/suggestions`).set(auth(company.id)).send({ items: [{ index: 0, action: 'criar', chartAccountId: despesa.id, description: 'Tarifa do banco' }] }).expect(200);
    await apply(d1.id);
    const regras = await call('fin_regras_extrato');
    expect(regras.data.regras[0]).toMatchObject({ historico: 'tarifa manutencao conta', tipo: 'saída', acao: 'criar', origem: 'aprendida', usos: 1 });

    const d2 = await draft([{ date: plus(-5), amount: -47.1, memo: 'TARIFA MANUTENCAO CONTA 11/2026' }], 954.1);
    expect(d2.items[0]).toMatchObject({ status: 'sem_par', rule: { action: 'criar' }, proposed: { action: 'criar', chartAccountId: despesa.id, description: 'Tarifa do banco' } });
    const lido = await call('fin_ver_rascunho_extrato', { rascunhoId: d2.id });
    expect(lido.data.linhasParaDecidir[0].regra).toContain('aprendida');
    const card = await call('fin_lancar_extrato', { rascunhoId: d2.id });
    expect(card.status).toBe('pending');

    expect((await call('fin_salvar_regra_extrato', { historico: 'PIX RECEBIDO 123', tipo: 'entrada', acao: 'criar' })).status).toBe('refused');
    const manual = await call('fin_salvar_regra_extrato', { historico: 'IOF ADICIONAL', tipo: 'saida', acao: 'criar', contaDoPlanoId: despesa.id });
    expect(manual.status).toBe('ok');
    expect(manual.data.regra).toMatchObject({ key: 'iof adicional', source: 'manual' });
    const off = await call('fin_salvar_regra_extrato', { excluirId: manual.data.regra.id });
    expect(off.status).toBe('ok');
    expect((await call('fin_regras_extrato', { busca: 'iof' })).data.total).toBe(0);
  });

  it('fechamento do mês: venceu e não apareceu, baixa fora do extrato e diferença de saldo', async () => {
    const { db, company, bank, call, draft, apply, customer } = await cenario();
    const esquecida = (await api().post('/financial-payables').set(auth(company.id)).send({ description: 'Internet', value: 120, dueDate: plus(-9) }).expect(201)).body;
    await api().post('/financial-records').set(auth(company.id)).send({ customerId: customer.id, value: 800, dueDate: plus(-7), description: 'Turma fechada', paymentMethod: 'pix' }).expect(201);
    const manual = (await api().post('/financial-payables').set(auth(company.id)).send({ description: 'Paga à mão', value: 60, dueDate: plus(-6) }).expect(201)).body;
    await api().patch(`/financial-payables/settle/${manual.id}`).set(auth(company.id)).send({ paidAt: plus(-6), bankAccountId: bank.id }).expect(200);

    const d = await draft([{ date: plus(-8), amount: -30, memo: 'TARIFA AVULSA' }]);
    await api().put(`/financial/statement-drafts/${d.id}/suggestions`).set(auth(company.id)).send({ items: [{ index: 0, action: 'criar' }] }).expect(200);
    await db.financial_StatementDraft.update({ where: { id: d.id }, data: { periodFrom: plus(-10), periodTo: plus(-1) } });
    await apply(d.id);
    const out = await call('fin_fechamento_extrato', { rascunhoId: d.id });
    expect(out.status).toBe('ok');
    expect(out.data.venceramENaoApareceram.contasAPagar.linhas.map((l: any) => l.id)).toEqual([esquecida.id]);
    expect(out.data.venceramENaoApareceram.contasAReceber.linhas).toHaveLength(1);
    expect(out.data.baixadasForaDoExtrato.contasAPagar.linhas.map((l: any) => l.id)).toEqual([manual.id]);
    // extrato terminou em 970; o sistema tem 1000 - 30 - 60 = 910
    expect(out.data.saldo).toMatchObject({ extrato: 970, sistema: 910, diferenca: 60 });
    const semRascunho = (await api().get('/financial/reconciliation/closing').query({ bankAccountId: bank.id, from: plus(-10), to: plus(-1) }).set(auth(company.id)).expect(200)).body;
    expect(semRascunho.balance.statement).toBeNull();
  });
});
