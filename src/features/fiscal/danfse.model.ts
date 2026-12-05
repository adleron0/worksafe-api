import { DOMParser } from '@xmldom/xmldom';
import { cityOfIbge, digits } from './fiscal.utils';

/**
 * Conteúdo do DANFSe (NT SE/CGNFS-e 008, v1.02), já formatado para impressão.
 *
 * A NT manda que os campos representem as tags do XML da NFS-e e proíbe
 * imprimir o que não está no arquivo (item 2.1), então a fonte é o XML
 * autorizado (`danfseFromXml`). Campo vazio sai com traço (nota 12).
 * Rascunho, que ainda não tem XML, usa `danfseFromDraft` e sai como prévia.
 */

export interface DanfseParty {
  doc: string;
  im: string;
  fone: string;
  nome: string;
  municipio: string;
  ibgeCep: string;
  endereco: string;
  email: string;
}

export interface DanfseDoc {
  homologacao: boolean; // tpAmb = 2: "NFS-e SEM VALIDADE JURÍDICA"
  preview: boolean; // rascunho, sem XML autorizado
  watermark: 'CANCELADA' | 'SUBSTITUÍDA' | null;
  header: { municipio: string | null; ambienteGerador: string; tipoAmbiente: string };
  chave: string | null;
  ident: { numero: string; competencia: string; dhProc: string; nDps: string; serie: string; dhEmi: string; emitente: string; situacao: string; finalidade: string };
  prestador: DanfseParty & { simples: string; regimeSN: string };
  tomador: DanfseParty | null;
  destinatario: DanfseParty | 'tomador' | null;
  intermediario: DanfseParty | null;
  servico: { codigo: string; nbs: string; local: string; descCodigo: string; descricao: string };
  issqn: null | {
    tipo: string; incidencia: string;
    regimeEspecial: string; imunidade: string; suspensao: string; processo: string;
    beneficio: string; calculoBM: string; deducoes: string; descontoIncond: string; showBMRow: boolean;
    bc: string; aliquota: string; retencao: string; apurado: string;
  };
  federal: { irrf: string; cp: string; contribRetidas: string; pis: string; cofins: string; descContrib: string; showPisCofins: boolean };
  ibscbs: {
    cstClass: string; indicador: string;
    exclusoes: string; bc: string; redAliq: string; aliqIbs: string;
    efetMun: string; vMun: string; efetUf: string; vUf: string;
    vIbs: string; aliqCbs: string; efetCbs: string; vCbs: string;
  };
  total: { servico: string; descIncond: string; descCond: string; retencoes: string; liquido: string; ibscbs: string; liquidoTotal: string };
  infoCompl: string;
  totais: string;
}

// ------------------------------------------------------------------ formatação

export const DASH = '-';
const nz = (v: string | null | undefined) => (v === undefined || v === null || v.trim() === '' ? DASH : v.trim());

const num = (v: string | null | undefined): number | null => {
  if (v === undefined || v === null || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const money = (v: number | null | undefined) =>
  v === null || v === undefined ? DASH : `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const pct = (v: number | null | undefined) =>
  v === null || v === undefined ? DASH : `${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;

export const fmtDoc = (doc?: string | null) => {
  const d = digits(doc);
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return nz(doc ?? '');
};

const fmtCep = (cep?: string | null) => {
  const d = digits(cep);
  return d.length === 8 ? d.replace(/^(\d{2})(\d{3})(\d{3})$/, '$1.$2-$3') : nz(cep ?? '');
};

const fmtPhone = (fone?: string | null) => {
  const d = digits(fone);
  if (d.length === 11) return d.replace(/^(\d{2})(\d{5})(\d{4})$/, '($1) $2-$3');
  if (d.length === 10) return d.replace(/^(\d{2})(\d{4})(\d{4})$/, '($1) $2-$3');
  return nz(fone ?? '');
};

/** AAAA-MM-DD → DD/MM/AAAA. */
export const fmtDate = (v?: string | null) => {
  const m = v?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : DASH;
};

/** Data e hora do XML (com fuso) → DD/MM/AAAA hh:mm:ss, na hora local em que foi gravada. */
export const fmtDateTime = (v?: string | null) => {
  const m = v?.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}:${m[6]}` : DASH;
};

/** 080201 → 08.02.01 (código de tributação nacional). */
const fmtTribNac = (v?: string | null) => {
  const d = digits(v);
  return d.length === 6 ? d.replace(/^(\d{2})(\d{2})(\d{2})$/, '$1.$2.$3') : nz(v ?? '');
};

/** 123456789 → 1.2345.67.89 (NBS). */
const fmtNbs = (v?: string | null) => {
  const d = digits(v);
  return d.length === 9 ? d.replace(/^(\d)(\d{4})(\d{2})(\d{2})$/, '$1.$2.$3.$4') : nz(v ?? '');
};

const cityUf = (ibge?: string | null, fallbackName?: string | null) => {
  const c = ibge ? cityOfIbge(digits(ibge)) : null;
  if (c) return `${c.name} / ${c.uf}`;
  return fallbackName ? fallbackName : DASH;
};

// ------------------------------------------------------------------ descrições dos códigos (XSD 1.01 / NT 009)

const TP_EMIT: Record<string, string> = { '1': 'Prestador', '2': 'Tomador', '3': 'Intermediário' };
const C_STAT: Record<string, string> = { '100': 'NFS-e Gerada', '101': 'NFS-e de Substituição Gerada', '102': 'NFS-e de Decisão Judicial', '103': 'NFS-e Avulsa', '107': 'NFS-e MEI' };
const FIN_NFSE: Record<string, string> = { '0': 'NFS-e regular', '1': 'NFS-e de crédito', '2': 'NFS-e de débito' };
const AMB_GER: Record<string, string> = { '1': 'Prefeitura', '2': 'Sistema Nacional da NFS-e' };
const TP_AMB: Record<string, string> = { '1': 'Produção', '2': 'Homologação' };
const OP_SIMP: Record<string, string> = { '1': 'Não Optante', '2': 'Optante - MEI', '3': 'Optante - ME/EPP' };
const REG_AP_SN: Record<string, string> = {
  '1': 'Regime de apuração dos tributos federais e municipal pelo SN',
  '2': 'Regime de apuração dos tributos federais pelo SN e o ISSQN por fora do SN conforme respectiva legislação municipal',
  '3': 'Regime de apuração dos tributos federais e municipal por fora do SN conforme respectivas legislações',
};
const TRIB_ISSQN: Record<string, string> = { '1': 'Operação Tributável', '2': 'Imunidade', '3': 'Exportação de Serviço', '4': 'Não Incidência' };
const REG_ESP: Record<string, string> = { '0': 'Nenhum', '1': 'Ato Cooperado (Cooperativa)', '2': 'Estimativa', '3': 'Microempresa Municipal', '4': 'Notário ou Registrador', '5': 'Profissional Autônomo', '6': 'Sociedade de Profissionais', '9': 'Outros' };
const IMUNIDADE: Record<string, string> = {
  '0': 'Imunidade (tipo não informado na nota de origem)',
  '1': 'Patrimônio, renda ou serviços, uns dos outros',
  '2': 'Templos de qualquer culto',
  '3': 'Patrimônio, renda ou serviços dos partidos políticos, entidades sindicais, instituições de educação e de assistência social',
  '4': 'Livros, jornais, periódicos e o papel destinado a sua impressão',
  '5': 'Fonogramas e videofonogramas musicais produzidos no Brasil',
};
const SUSPENSAO: Record<string, string> = { '1': 'Exigibilidade Suspensa por Decisão Judicial', '2': 'Exigibilidade Suspensa por Processo Administrativo' };
const BENEFICIO: Record<string, string> = { '1': 'Isenção', '2': 'Redução da BC em %', '3': 'Redução da BC em R$', '4': 'Alíquota Diferenciada' };
const RET_ISSQN: Record<string, string> = { '1': 'Não Retido', '2': 'Retido pelo Tomador', '3': 'Retido pelo Intermediário' };
const RET_PIS_COFINS: Record<string, string> = {
  '0': 'PIS/COFINS/CSLL Não Retidos',
  '1': 'PIS/COFINS Retidos',
  '2': 'PIS/COFINS Não Retidos',
  '3': 'PIS/COFINS/CSLL Retidos',
  '4': 'PIS/COFINS Retidos, CSLL Não Retido',
  '5': 'PIS Retido, COFINS/CSLL Não Retido',
  '6': 'COFINS Retido, PIS/CSLL Não Retido',
  '7': 'PIS Não Retido, COFINS/CSLL Retidos',
  '8': 'PIS/COFINS Não Retidos, CSLL Retido',
  '9': 'COFINS Não Retido, PIS/CSLL Retidos',
};
const PIS_RETIDO = new Set(['1', '3', '4', '5', '9']);
const COFINS_RETIDO = new Set(['1', '3', '4', '6', '7']);

const label = (map: Record<string, string>, code?: string | null) => (code === undefined || code === null || code === '' ? DASH : map[code] ?? code);

// ------------------------------------------------------------------ leitura do XML

type El = Element;

const kids = (el: El | null | undefined): El[] => {
  if (!el) return [];
  const out: El[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) out.push(n as El);
  return out;
};

/** Caminho de filhos diretos pelo nome local ("a/b/c"). */
const at = (el: El | null | undefined, path: string): El | null => {
  let cur: El | null = el ?? null;
  for (const part of path.split('/')) {
    if (!cur) return null;
    cur = kids(cur).find((k) => k.localName === part) ?? null;
  }
  return cur;
};

/** Primeiro descendente com o nome local (para tags que mudaram de lugar entre leiautes). */
const find = (el: El | null | undefined, name: string): El | null => {
  if (!el) return null;
  for (const k of kids(el)) {
    if (k.localName === name) return k;
    const deep = find(k, name);
    if (deep) return deep;
  }
  return null;
};

const txt = (el: El | null | undefined, path?: string): string | null => {
  const node = path ? at(el, path) : el;
  const v = node?.textContent?.trim();
  return v ? v : null;
};

const ftxt = (el: El | null | undefined, name: string) => txt(find(el, name));

function partyDoc(p: El | null): string {
  const cnpj = txt(p, 'CNPJ');
  const cpf = txt(p, 'CPF');
  const nif = txt(p, 'NIF');
  if (cnpj) return fmtDoc(cnpj);
  if (cpf) return fmtDoc(cpf);
  if (nif) return nif;
  return DASH;
}

/** Endereço de prest/toma/dest/interm (TCEndereco) ou do emit (TCEnderecoEmitente). */
function addressOf(endEl: El | null, emitEnder?: El | null) {
  if (endEl) {
    const nac = at(endEl, 'endNac');
    const ext = at(endEl, 'endExt');
    const street = [txt(endEl, 'xLgr'), txt(endEl, 'nro'), txt(endEl, 'xCpl'), txt(endEl, 'xBairro')].filter(Boolean).join(', ');
    if (nac) {
      const ibge = txt(nac, 'cMun');
      return { municipio: cityUf(ibge), ibgeCep: `${nz(ibge)} / ${fmtCep(txt(nac, 'CEP'))}`, endereco: nz(street) };
    }
    if (ext) {
      return { municipio: [txt(ext, 'xCidade'), txt(ext, 'xEstProvReg')].filter(Boolean).join(' / ') || DASH, ibgeCep: `${DASH} / ${nz(txt(ext, 'cEndPost'))} (${nz(txt(ext, 'cPais'))})`, endereco: nz(street) };
    }
    return { municipio: DASH, ibgeCep: `${DASH} / ${DASH}`, endereco: nz(street) };
  }
  if (emitEnder) {
    const ibge = txt(emitEnder, 'cMun');
    const street = [txt(emitEnder, 'xLgr'), txt(emitEnder, 'nro'), txt(emitEnder, 'xCpl'), txt(emitEnder, 'xBairro')].filter(Boolean).join(', ');
    const c = ibge ? cityOfIbge(ibge) : null;
    return { municipio: c ? `${c.name} / ${txt(emitEnder, 'UF') ?? c.uf}` : DASH, ibgeCep: `${nz(ibge)} / ${fmtCep(txt(emitEnder, 'CEP'))}`, endereco: nz(street) };
  }
  return { municipio: DASH, ibgeCep: `${DASH} / ${DASH}`, endereco: DASH };
}

function partyOf(p: El | null): DanfseParty | null {
  if (!p) return null;
  return { doc: partyDoc(p), im: nz(txt(p, 'IM')), fone: fmtPhone(txt(p, 'fone')), nome: nz(txt(p, 'xNome')), email: nz(txt(p, 'email')), ...addressOf(at(p, 'end')) };
}

const sum = (...values: Array<number | null>) => {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? Math.round(present.reduce((a, b) => a + b, 0) * 100) / 100 : null;
};

/** "Totais Aproximados dos Tributos" (Lei 12.741/2012, nota 10): linha fixa das informações complementares. */
function totaisOf(totTrib: El | null): string {
  const head = 'Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012:';
  const v = at(totTrib, 'vTotTrib');
  if (v) return `${head} Federais: ${money(num(txt(v, 'vTotTribFed')))} ; Estaduais: ${money(num(txt(v, 'vTotTribEst')))} ; Municipais: ${money(num(txt(v, 'vTotTribMun')))}`;
  const p = at(totTrib, 'pTotTrib');
  if (p) return `${head} Federais: ${pct(num(txt(p, 'pTotTribFed')))} ; Estaduais: ${pct(num(txt(p, 'pTotTribEst')))} ; Municipais: ${pct(num(txt(p, 'pTotTribMun')))}`;
  const sn = num(txt(totTrib, 'pTotTribSN'));
  if (sn !== null) return `${head} Federais: ${DASH} ; Estaduais: ${DASH} ; Municipais: ${DASH} ; Simples Nacional: ${pct(sn)}`;
  return `${head} Federais: ${DASH} ; Estaduais: ${DASH} ; Municipais: ${DASH}`;
}

export interface DanfseStatus {
  status: string; // situação no sistema: autorizada, cancelada, substituida...
}

export function danfseFromXml(xml: string, opts: DanfseStatus): DanfseDoc {
  const dom = new DOMParser({ errorHandler: { warning: () => undefined, error: () => undefined, fatalError: () => undefined } }).parseFromString(xml, 'text/xml');
  const root = dom?.documentElement as unknown as El | null;
  const nfse = root?.localName === 'infNFSe' ? root : find(root, 'infNFSe');
  if (!nfse) throw new Error('XML sem infNFSe');
  const dps = find(nfse, 'infDPS');
  const emit = at(nfse, 'emit');
  const emitEnder = at(emit, 'enderNac');
  const prest = at(dps, 'prest');
  const valNfse = at(nfse, 'valores');
  const valDps = at(dps, 'valores');
  const trib = at(valDps, 'trib');
  const tribMun = at(trib, 'tribMun');
  const tribFed = at(trib, 'tribFed');
  const piscofins = at(tribFed, 'piscofins');
  const serv = at(dps, 'serv');
  const cServ = at(serv, 'cServ');
  const ibsNfse = at(nfse, 'IBSCBS');
  const ibsDps = at(dps, 'IBSCBS');
  const tot = at(ibsNfse, 'totCIBS');

  const id = nfse.getAttribute('Id') ?? '';
  const chave = id.replace(/^NFS/, '') || null;
  const tpAmb = txt(dps, 'tpAmb');
  const cTribNac = txt(cServ, 'cTribNac');
  const competence = txt(dps, 'dCompet');

  // prestador: no leiaute da DPS emitida pelo próprio prestador, nome e endereço vêm do emit
  const prestAddress = at(prest, 'end') ? addressOf(at(prest, 'end')) : addressOf(null, emitEnder);
  const regTrib = at(prest, 'regTrib');
  const prestador = {
    doc: prest ? partyDoc(prest) : partyDoc(emit),
    im: nz(txt(prest, 'IM') ?? txt(emit, 'IM')),
    fone: fmtPhone(txt(prest, 'fone') ?? txt(emit, 'fone')),
    nome: nz(txt(prest, 'xNome') ?? txt(emit, 'xNome')),
    email: nz(txt(prest, 'email') ?? txt(emit, 'email')),
    ...prestAddress,
    simples: label(OP_SIMP, txt(regTrib, 'opSimpNac')),
    regimeSN: label(REG_AP_SN, txt(regTrib, 'regApTribSN')),
  };

  const tomador = partyOf(at(dps, 'toma'));
  const destEl = at(dps, 'dest') ?? at(ibsDps, 'dest');
  const indDest = txt(dps, 'indDest') ?? txt(ibsDps, 'indDest');
  const destinatario: DanfseDoc['destinatario'] = destEl ? partyOf(destEl) : tomador && indDest !== '1' ? 'tomador' : null;

  // serviço
  const cTribMun = txt(cServ, 'cTribMun');
  const locPrest = at(serv, 'locPrest');
  const cLocPrest = txt(locPrest, 'cLocPrestacao');
  const placeCity = cLocPrest ? cityOfIbge(cLocPrest) : null;
  const local = cLocPrest
    ? `${txt(nfse, 'xLocPrestacao') ?? placeCity?.name ?? cLocPrest} / ${placeCity?.uf ?? DASH} / BR`
    : `${nz(txt(nfse, 'xLocPrestacao'))} / ${DASH} / ${nz(txt(locPrest, 'cPaisPrestacao'))}`;

  // ISSQN (nota 4: sem incidência = bloco resumido)
  const tribIssqn = txt(tribMun, 'tribISSQN');
  const vDescIncond = num(txt(valDps, 'vDescCondIncond/vDescIncond'));
  const vDescCond = num(txt(valDps, 'vDescCondIncond/vDescCond'));
  const vIss = num(txt(valNfse, 'vISSQN'));
  const vPis = num(txt(piscofins, 'vPis'));
  const vCofins = num(txt(piscofins, 'vCofins'));
  let issqn: DanfseDoc['issqn'] = null;
  if (tribMun && tribIssqn !== '4') {
    const cLocIncid = txt(nfse, 'cLocIncid');
    const incidCity = cLocIncid ? cityOfIbge(cLocIncid) : null;
    const exig = at(tribMun, 'exigSusp');
    const bm = at(tribMun, 'BM');
    const calcBM = num(txt(valNfse, 'vCalcBM')) ?? num(txt(bm, 'vRedBCBM'));
    const deducoes = sum(num(txt(valDps, 'vDedRed/vDR')), num(txt(valNfse, 'vCalcDR')), num(txt(valNfse, 'vCalcAjusteBCISSQN')), num(txt(ibsNfse, 'valores/vCalcReeRepRes')));
    const beneficio = txt(valNfse, 'tpBM');
    issqn = {
      tipo: label(TRIB_ISSQN, tribIssqn),
      incidencia: cLocIncid ? `${txt(nfse, 'xLocIncid') ?? incidCity?.name ?? cLocIncid} / ${incidCity?.uf ?? DASH} / ${txt(tribMun, 'cPaisResult') ?? 'BR'}` : DASH,
      regimeEspecial: label(REG_ESP, txt(regTrib, 'regEspTrib')),
      imunidade: label(IMUNIDADE, txt(tribMun, 'tpImunidade')),
      suspensao: label(SUSPENSAO, txt(exig, 'tpSusp')),
      processo: nz(txt(exig, 'nProcesso')),
      beneficio: label(BENEFICIO, beneficio),
      calculoBM: money(calcBM),
      deducoes: money(deducoes),
      descontoIncond: money(vDescIncond),
      showBMRow: !!(beneficio || calcBM !== null || deducoes !== null || vDescIncond !== null),
      bc: money(num(txt(valNfse, 'vBC'))),
      aliquota: pct(num(txt(valNfse, 'pAliqAplic'))),
      retencao: label(RET_ISSQN, txt(tribMun, 'tpRetISSQN')),
      apurado: money(vIss),
    };
  }

  // federais (NT 1.02: PIS/COFINS retidos somam em "Contribuições Sociais - Retidas" e zeram o débito próprio)
  const tpRet = txt(piscofins, 'tpRetPisCofins');
  const pisRet = tpRet !== null && PIS_RETIDO.has(tpRet);
  const cofinsRet = tpRet !== null && COFINS_RETIDO.has(tpRet);
  const vCsll = num(txt(tribFed, 'vRetCSLL'));
  const federal = {
    irrf: money(num(txt(tribFed, 'vRetIRRF'))),
    cp: money(num(txt(tribFed, 'vRetCP'))),
    contribRetidas: money(sum(vCsll, pisRet ? vPis : null, cofinsRet ? vCofins : null)),
    pis: piscofins ? money(pisRet ? 0 : vPis) : DASH,
    cofins: piscofins ? money(cofinsRet ? 0 : vCofins) : DASH,
    descContrib: label(RET_PIS_COFINS, tpRet),
    showPisCofins: !competence || competence <= '2026-12-31',
  };

  // IBS/CBS
  const vIbs = num(txt(tot, 'gIBS/vIBSTot'));
  const vCbs = num(txt(tot, 'gCBS/vCBS'));
  const ibsVal = at(ibsNfse, 'valores');
  const cst = ftxt(ibsDps, 'CST');
  const cClass = ftxt(ibsDps, 'cClassTrib');
  const cLocIbs = txt(ibsNfse, 'cLocalidadeIncid');
  const ibsCity = cLocIbs ? cityOfIbge(cLocIbs) : null;
  const ibscbs = {
    cstClass: cst || cClass ? `${nz(cst)} / ${nz(cClass)}` : DASH,
    indicador: ibsDps || ibsNfse ? `${nz(txt(ibsDps, 'cIndOp'))} / ${nz(cLocIbs)} / ${nz(txt(ibsNfse, 'xLocalidadeIncid') ?? ibsCity?.name)} / ${ibsCity?.uf ?? DASH}` : DASH,
    exclusoes: ibsNfse ? money(sum(vDescIncond, num(txt(ibsVal, 'vCalcReeRepRes')), vIss, vPis, vCofins) ?? 0) : DASH,
    bc: money(num(txt(ibsVal, 'vBC'))),
    redAliq: ibsVal ? `${pct(num(txt(ibsVal, 'uf/pRedAliqUF')))} / ${pct(num(txt(ibsVal, 'mun/pRedAliqMun')))} / ${pct(num(txt(ibsVal, 'fed/pRedAliqCBS')))}` : DASH,
    aliqIbs: ibsVal ? `${pct(num(txt(ibsVal, 'uf/pIBSUF')))} / ${pct(num(txt(ibsVal, 'mun/pIBSMun')))}` : DASH,
    efetMun: pct(num(txt(ibsVal, 'mun/pAliqEfetMun'))),
    vMun: money(num(txt(tot, 'gIBS/gIBSMunTot/vIBSMun'))),
    efetUf: pct(num(txt(ibsVal, 'uf/pAliqEfetUF'))),
    vUf: money(num(txt(tot, 'gIBS/gIBSUFTot/vIBSUF'))),
    vIbs: money(vIbs),
    aliqCbs: pct(num(txt(ibsVal, 'fed/pCBS'))),
    efetCbs: pct(num(txt(ibsVal, 'fed/pAliqEfetCBS'))),
    vCbs: money(vCbs),
  };

  // informações complementares (ordem da NT, separadas por pipe)
  const infoCompl = at(serv, 'infoCompl');
  const obra = at(serv, 'obra');
  const items = kids(at(infoCompl, 'gItemPed')).map((k) => txt(k)).filter(Boolean);
  const parts: Array<[string, string | null]> = [
    ['Inf. Cont.', txt(infoCompl, 'xInfComp')],
    ['NFS-e Subst.', txt(dps, 'subst/chSubstda')],
    ['Doc. Ref.', txt(infoCompl, 'docRef')],
    ['Cod. Obra', txt(obra, 'cObra')],
    ['Insc. Imob.', txt(obra, 'inscImobFisc') ?? ftxt(at(ibsDps, 'imovel'), 'inscImobFisc')],
    ['Cod. Evt.', txt(serv, 'atvEvento/idAtvEvt')],
    ['Doc. Tec.', txt(infoCompl, 'idDocTec')],
    ['Núm. Ped.', txt(infoCompl, 'xPed')],
    ['Item Ped.', items.length ? items.join(', ') : null],
    ['Inf. A. T. Mun.', txt(nfse, 'xOutInf')],
  ];

  const municipioEmissor = txt(nfse, 'xLocEmi');
  const ufEmissor = txt(emitEnder, 'UF');
  return {
    homologacao: tpAmb === '2',
    preview: false,
    watermark: opts.status === 'cancelada' ? 'CANCELADA' : opts.status === 'substituida' ? 'SUBSTITUÍDA' : null,
    header: {
      municipio: cTribNac?.startsWith('99') || !municipioEmissor ? null : `Município: ${municipioEmissor}${ufEmissor ? ` / ${ufEmissor}` : ''}`,
      ambienteGerador: label(AMB_GER, txt(nfse, 'ambGer')),
      tipoAmbiente: label(TP_AMB, tpAmb),
    },
    chave,
    ident: {
      numero: nz(txt(nfse, 'nNFSe')),
      competencia: fmtDate(competence),
      dhProc: fmtDateTime(txt(nfse, 'dhProc')),
      nDps: nz(txt(dps, 'nDPS')),
      serie: nz(txt(dps, 'serie')),
      dhEmi: fmtDateTime(txt(dps, 'dhEmi')),
      emitente: label(TP_EMIT, txt(dps, 'tpEmit')),
      situacao: label(C_STAT, txt(nfse, 'cStat')),
      finalidade: label(FIN_NFSE, txt(dps, 'finNFSe') ?? txt(ibsDps, 'finNFSe')),
    },
    prestador,
    tomador,
    destinatario,
    intermediario: partyOf(at(dps, 'interm')),
    servico: {
      codigo: cTribMun ? `${fmtTribNac(cTribNac)} / ${cTribMun}` : fmtTribNac(cTribNac),
      nbs: fmtNbs(txt(cServ, 'cNBS')),
      local,
      descCodigo: nz(txt(nfse, 'xTribMun') ?? txt(nfse, 'xTribNac')),
      descricao: nz(txt(cServ, 'xDescServ')),
    },
    issqn,
    federal,
    ibscbs,
    total: {
      servico: money(num(txt(valDps, 'vServPrest/vServ'))),
      descIncond: money(vDescIncond),
      descCond: money(vDescCond),
      retencoes: money(num(txt(valNfse, 'vTotalRet'))),
      liquido: money(num(txt(valNfse, 'vLiq'))),
      ibscbs: money(sum(vIbs, vCbs)),
      liquidoTotal: money(num(txt(tot, 'vTotNF'))),
    },
    infoCompl: parts.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' | '),
    totais: totaisOf(at(trib, 'totTrib')),
  };
}

// ------------------------------------------------------------------ prévia do rascunho

export interface DanfseDraft {
  environment: 'restrita' | 'producao';
  dpsSeries: string | null;
  dpsNumber: number | null;
  competence: Date;
  emitter: { name: string; cnpj: string; municipalRegistration?: string | null; address: string; cityName?: string | null; uf?: string | null; ibge?: string | null; email?: string | null; phone?: string | null };
  simples: { option: number; regime?: number | null; specialRegime: number; totalRate?: number | null };
  taker: { document?: string; name?: string; municipalRegistration?: string | null; email?: string | null; phone?: string | null; address?: { street?: string; number?: string; complement?: string | null; district?: string; cep?: string; ibge?: string } | null } | null;
  service: { nationalCode?: string; nationalLabel?: string | null; municipalCode?: string | null; nbsCode?: string | null };
  description: string;
  placeOfService: string;
  values: {
    gross: number; discount: number; issRate: number | null; issValue: number; issWithheld: boolean;
    federal: { inss: number; ir: number; csll: number; pis: number; cofins: number };
    net: number;
  };
  notes?: string | null;
}

/** Prévia de rascunho: o mesmo leiaute, com o que a nota levará (sem chave, sem QR). */
export function danfseFromDraft(d: DanfseDraft): DanfseDoc {
  const v = d.values;
  const t = d.taker;
  const ta = t?.address;
  const competence = d.competence.toISOString().slice(0, 10);
  const retained = round2(v.federal.csll + v.federal.pis + v.federal.cofins);
  const place = cityOfIbge(d.placeOfService);
  return {
    homologacao: d.environment !== 'producao',
    preview: true,
    watermark: null,
    header: { municipio: d.emitter.cityName && !d.service.nationalCode?.startsWith('99') ? `Município: ${d.emitter.cityName}${d.emitter.uf ? ` / ${d.emitter.uf}` : ''}` : null, ambienteGerador: AMB_GER['2'], tipoAmbiente: d.environment === 'producao' ? TP_AMB['1'] : TP_AMB['2'] },
    chave: null,
    ident: { numero: DASH, competencia: fmtDate(competence), dhProc: DASH, nDps: d.dpsNumber ? String(d.dpsNumber) : DASH, serie: nz(d.dpsSeries), dhEmi: DASH, emitente: TP_EMIT['1'], situacao: DASH, finalidade: FIN_NFSE['0'] },
    prestador: {
      doc: fmtDoc(d.emitter.cnpj), im: nz(d.emitter.municipalRegistration), fone: fmtPhone(d.emitter.phone), nome: nz(d.emitter.name), email: nz(d.emitter.email),
      municipio: d.emitter.cityName ? `${d.emitter.cityName} / ${d.emitter.uf ?? DASH}` : DASH, ibgeCep: `${nz(d.emitter.ibge)} / ${DASH}`, endereco: nz(d.emitter.address),
      simples: label(OP_SIMP, String(d.simples.option)), regimeSN: d.simples.option === 3 ? label(REG_AP_SN, d.simples.regime ? String(d.simples.regime) : null) : DASH,
    },
    tomador: t && (t.document || t.name) ? {
      doc: fmtDoc(t.document), im: nz(t.municipalRegistration), fone: fmtPhone(t.phone), nome: nz(t.name), email: nz(t.email),
      municipio: cityUf(ta?.ibge), ibgeCep: `${nz(ta?.ibge)} / ${fmtCep(ta?.cep)}`, endereco: nz([ta?.street, ta?.number, ta?.complement, ta?.district].filter(Boolean).join(', ')),
    } : null,
    destinatario: t && (t.document || t.name) ? 'tomador' : null,
    intermediario: null,
    servico: {
      codigo: d.service.municipalCode ? `${fmtTribNac(d.service.nationalCode)} / ${d.service.municipalCode}` : fmtTribNac(d.service.nationalCode),
      nbs: fmtNbs(d.service.nbsCode), local: place ? `${place.name} / ${place.uf} / BR` : DASH, descCodigo: nz(d.service.nationalLabel), descricao: nz(d.description),
    },
    issqn: {
      tipo: TRIB_ISSQN['1'], incidencia: place ? `${place.name} / ${place.uf} / BR` : DASH, regimeEspecial: label(REG_ESP, String(d.simples.specialRegime)), imunidade: DASH, suspensao: DASH, processo: DASH,
      beneficio: DASH, calculoBM: DASH, deducoes: DASH, descontoIncond: money(v.discount || null), showBMRow: !!v.discount,
      bc: v.issRate !== null ? money(round2(v.gross - v.discount)) : DASH, aliquota: pct(v.issRate), retencao: v.issWithheld ? RET_ISSQN['2'] : RET_ISSQN['1'], apurado: v.issValue ? money(v.issValue) : DASH,
    },
    federal: { irrf: money(v.federal.ir || null), cp: money(v.federal.inss || null), contribRetidas: money(retained || null), pis: DASH, cofins: DASH, descContrib: DASH, showPisCofins: competence <= '2026-12-31' },
    ibscbs: { cstClass: DASH, indicador: DASH, exclusoes: DASH, bc: DASH, redAliq: DASH, aliqIbs: DASH, efetMun: DASH, vMun: DASH, efetUf: DASH, vUf: DASH, vIbs: DASH, aliqCbs: DASH, efetCbs: DASH, vCbs: DASH },
    total: { servico: money(v.gross), descIncond: money(v.discount || null), descCond: DASH, retencoes: money(round2(v.gross - v.discount - v.net) || null), liquido: money(v.net), ibscbs: DASH, liquidoTotal: DASH },
    infoCompl: d.notes ? `Inf. Cont.: ${d.notes}` : '',
    totais: d.simples.totalRate !== null && d.simples.totalRate !== undefined
      ? `Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Federais: ${DASH} ; Estaduais: ${DASH} ; Municipais: ${DASH} ; Simples Nacional: ${pct(d.simples.totalRate)}`
      : `Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Federais: ${DASH} ; Estaduais: ${DASH} ; Municipais: ${DASH}`,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
