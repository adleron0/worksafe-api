import { existsSync } from 'fs';
import { join } from 'path';
import * as QRCode from 'qrcode';
// pdfkit é CommonJS com `module.exports = PDFDocument` (sem esModuleInterop)
import PDFDocument = require('pdfkit');
import { DanfseDoc, DanfseParty } from './danfse.model';

export { danfseFromDraft, danfseFromXml } from './danfse.model';
export type { DanfseDoc, DanfseDraft } from './danfse.model';

/**
 * DANFSe v2.0 — Documento Auxiliar da NFS-e (NT SE/CGNFS-e 008, v1.02).
 *
 * Desde 03/08/2026 o ambiente nacional não gera mais o PDF; cada sistema monta
 * o seu seguindo o Anexo I da NT: A4 retrato em uma página, moldura de 1 pt,
 * linhas de 0,5 pt entre os blocos, sombreamento de 5% no cabeçalho, nos
 * títulos dos blocos, em "Emitente da NFS-e" e em "Valor Líquido + IBS/CBS",
 * Arial nos rótulos (aqui Arimo, que tem as mesmas medidas) e conteúdo em
 * 7 pt. As medidas abaixo estão em centímetros, como na NT.
 *
 * O canhoto é opcional e não é impresso; o espaço dele e o dos blocos
 * resumidos ("não identificado") vai para a descrição do serviço e para as
 * informações complementares (nota 7 da NT).
 */

const FONTS = join(process.cwd(), 'assets', 'fonts');
const LOGO = join(process.cwd(), 'assets', 'fiscal', 'nfse-logo.png');
export const consultaUrl = (key: string) => `${process.env.FISCAL_CONSULTA_URL || 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave='}${key}`;

const PT = 28.3465; // pontos por centímetro
const p = (cm: number) => cm * PT;

const LEFT = 0.3;
const RIGHT = 20.7;
const TOP = 0.3;
const BOTTOM = 29.4;
const COLS = [0.3, 5.41, 10.51, 15.62];
const PAD = 0.12;
const ROW = 0.65; // linha dos blocos de partes e tributos
const ID_ROW = 0.69; // linha do bloco de identificação
const SUMMARY_ROW = 0.42; // bloco resumido (mínimo 0,32 na NT)
const LINE_7 = 0.29; // altura de uma linha de 7 pt
const SHADE = '#f2f2f2'; // 5% de preto
const BLACK = '#000000';

const colX = (c: number) => COLS[c];
const colW = (c: number, span = 1) => (c + span < 4 ? COLS[c + span] : RIGHT) - COLS[c];

type Doc = PDFKit.PDFDocument;

export async function renderDanfse(d: DanfseDoc): Promise<Buffer> {
  const qr = d.chave ? await QRCode.toBuffer(consultaUrl(d.chave), { margin: 0, width: 300, errorCorrectionLevel: 'M' }) : null;
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: true, info: { Title: `DANFSe ${d.ident.numero !== '-' ? d.ident.numero : ''}`.trim(), Creator: 'WorkSafe' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      draw(doc, d, qr);
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

// ------------------------------------------------------------------ texto

function fonts(doc: Doc) {
  const r = join(FONTS, 'arimo-400.ttf');
  const b = join(FONTS, 'arimo-700.ttf');
  const R = existsSync(r) ? r : 'Helvetica';
  const B = existsSync(b) ? b : 'Helvetica-Bold';
  doc.registerFont('R', R);
  doc.registerFont('B', B);
}

/** Corta o texto com "..." para caber na largura (item 2.1 da NT). */
function fit(doc: Doc, text: string, width: number): string {
  if (doc.widthOfString(text) <= width) return text;
  let t = text;
  while (t.length > 1 && doc.widthOfString(`${t}...`) > width) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

/** Quebra em linhas pela largura, respeitando as quebras do próprio texto. */
function wrap(doc: Doc, text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let line = '';
    for (const w of words) {
      const candidate = line ? `${line} ${w}` : w;
      if (doc.widthOfString(candidate) <= width) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      let word = w;
      while (doc.widthOfString(word) > width) {
        let i = word.length;
        while (i > 1 && doc.widthOfString(word.slice(0, i)) > width) i--;
        out.push(word.slice(0, i));
        word = word.slice(i);
      }
      line = word;
    }
    out.push(line);
  }
  return out;
}

function clamp(doc: Doc, lines: string[], max: number, width: number): string[] {
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, Math.max(1, max));
  kept[kept.length - 1] = fit(doc, `${kept[kept.length - 1]}...`, width);
  return kept;
}

function put(doc: Doc, text: string, x: number, y: number, width: number, opts: { font?: 'R' | 'B'; size?: number; color?: string; align?: 'left' | 'center' | 'right' | 'justify' } = {}) {
  doc.font(opts.font ?? 'R').fontSize(opts.size ?? 7).fillColor(opts.color ?? BLACK);
  doc.text(fit(doc, text, p(width)), p(x), p(y), { width: p(width), lineBreak: false, align: opts.align ?? 'left' });
}

// ------------------------------------------------------------------ desenho

function draw(doc: Doc, d: DanfseDoc, qr: Buffer | null) {
  fonts(doc);

  const hline = (y: number) => doc.moveTo(p(LEFT), p(y)).lineTo(p(RIGHT), p(y)).lineWidth(0.5).strokeColor(BLACK).stroke();
  const shade = (x: number, y: number, w: number, h: number) => doc.rect(p(x), p(y), p(w), p(h)).fill(SHADE);

  /** Uma célula: rótulo em cima, conteúdo embaixo, numa linha. */
  const cell = (c: number, span: number, y: number, label: string, value: string | null, o: { caps?: boolean; shaded?: boolean; h?: number } = {}) => {
    const x = colX(c);
    const w = colW(c, span);
    if (o.shaded) shade(x, y, w, o.h ?? ROW);
    put(doc, label, x + PAD, y + 0.07, w - PAD * 2, { font: 'B', size: o.caps ? 7 : 6 });
    if (value !== null) put(doc, value, x + PAD, y + (o.caps ? 0.36 : 0.32), w - PAD * 2);
  };

  /** Título do bloco na primeira coluna, sombreado. */
  const title = (y: number, text: string, h = ROW) => {
    shade(colX(0), y, colW(0), h);
    put(doc, text, colX(0) + PAD, y + 0.1, colW(0) - PAD * 2, { font: 'B', size: 7 });
  };

  /** Bloco resumido: uma linha só, na largura toda (notas 3, 4 e 5 da NT). */
  const summary = (y: number, text: string) => {
    hline(y);
    put(doc, text, LEFT + PAD, y + 0.11, RIGHT - LEFT - PAD * 2, { font: 'B', size: 7 });
    return y + SUMMARY_ROW;
  };

  // ---------------- cabeçalho
  shade(LEFT, TOP, RIGHT - LEFT, 1.48 - TOP);
  if (existsSync(LOGO)) doc.image(LOGO, p(0.49), p(0.44), { fit: [p(4.0), p(0.85)], valign: 'center' });
  put(doc, 'DANFSe v2.0', 5.41, 0.42, 10.19, { font: 'B', size: 9, align: 'center' });
  put(doc, 'Documento Auxiliar da NFS-e', 5.41, 0.78, 10.19, { font: 'B', size: 9, align: 'center' });
  if (d.preview) put(doc, 'PRÉVIA - NFS-e AINDA NÃO AUTORIZADA', 5.41, 1.12, 10.19, { font: 'B', size: 9, color: '#c00000', align: 'center' });
  else if (d.homologacao) put(doc, 'NFS-e SEM VALIDADE JURÍDICA', 5.41, 1.12, 10.19, { font: 'B', size: 9, color: '#c00000', align: 'center' });
  if (d.header.municipio) {
    doc.font('R').fontSize(8).fillColor(BLACK);
    const lines = clamp(doc, wrap(doc, d.header.municipio, p(4.98)), 2, p(4.98));
    lines.forEach((l, i) => doc.text(l, p(15.62), p(0.32 + i * 0.3), { width: p(4.98), lineBreak: false }));
  }
  put(doc, `Ambiente Gerador: ${d.header.ambienteGerador}`, 15.62, 0.97, 4.98, { size: 6 });
  put(doc, `Tipo de Ambiente: ${d.header.tipoAmbiente}`, 15.62, 1.22, 4.98, { size: 6 });

  // ---------------- identificação
  let y = 1.48;
  hline(y);
  cell(0, 3, y, 'CHAVE DE ACESSO DA NFS-E', d.chave ?? '-', { caps: true });
  y = 2.27;
  const idRows: Array<Array<[string, string]>> = [
    [['NÚMERO DA NFS-E', d.ident.numero], ['COMPETÊNCIA DA NFS-E', d.ident.competencia], ['DATA E HORA DA EMISSÃO DA NFS-E', d.ident.dhProc]],
    [['NÚMERO DA DPS', d.ident.nDps], ['SÉRIE DA DPS', d.ident.serie], ['DATA E HORA DA EMISSÃO DA DPS', d.ident.dhEmi]],
    [['EMITENTE DA NFS-E', d.ident.emitente], ['SITUAÇÃO DA NFS-E', d.ident.situacao], ['FINALIDADE', d.ident.finalidade]],
  ];
  idRows.forEach((row, r) => {
    row.forEach(([l, v], c) => cell(c, 1, y, l, v, { caps: true, shaded: r === 2 && c === 0, h: ID_ROW }));
    y += ID_ROW;
  });
  if (qr) {
    doc.image(qr, p(17.48), p(1.67), { width: p(1.52), height: p(1.52) });
    doc.font('R').fontSize(6).fillColor(BLACK);
    doc.text('A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e', p(15.8), p(3.36), { width: p(4.72), align: 'justify', height: p(0.85), ellipsis: true });
  } else {
    doc.font('B').fontSize(7).fillColor('#7f7f7f');
    doc.text('O QR Code e a chave de acesso saem quando a nota for autorizada.', p(15.8), p(2.3), { width: p(4.72), align: 'center' });
  }

  // ---------------- prestador
  const party = (yy: number, heading: string, pt: DanfseParty, withIm: boolean) => {
    hline(yy);
    title(yy, heading);
    cell(1, 1, yy, 'CNPJ / CPF / NIF', pt.doc);
    if (withIm) cell(2, 1, yy, 'Indicador Municipal (Inscrição)', pt.im);
    cell(3, 1, yy, 'Telefone', pt.fone);
    yy += ROW;
    cell(0, 2, yy, 'Nome / Nome Empresarial', pt.nome);
    cell(2, 1, yy, 'Município / Sigla UF', pt.municipio);
    cell(3, 1, yy, 'Código IBGE / CEP', pt.ibgeCep);
    yy += ROW;
    cell(0, 2, yy, 'Endereço', pt.endereco);
    cell(2, 2, yy, 'E-mail', pt.email);
    return yy + ROW;
  };
  y = party(y, 'PRESTADOR / FORNECEDOR', d.prestador, true);
  cell(0, 1, y, 'Simples Nacional na Data de Competência', d.prestador.simples);
  cell(1, 3, y, 'Regime de Apuração Tributária pelo SN', d.prestador.regimeSN);
  y += ROW;

  // ---------------- tomador, destinatário, intermediário
  y = d.tomador ? party(y, 'TOMADOR / ADQUIRENTE', d.tomador, true) : summary(y, 'TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');
  if (d.destinatario === 'tomador') y = summary(y, 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO');
  else if (d.destinatario) y = party(y, 'DESTINATÁRIO DA OPERAÇÃO', d.destinatario, false);
  else y = summary(y, 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');
  y = d.intermediario ? party(y, 'INTERMEDIÁRIO DA OPERAÇÃO', d.intermediario, true) : summary(y, 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');

  // ---------------- altura do que vem depois da descrição (para dividir a sobra)
  const issqnH = d.issqn ? ROW * (d.issqn.showBMRow ? 4 : 3) : SUMMARY_ROW;
  const federalH = ROW * 2;
  const ibsH = ROW * 4;
  const totalH = ROW * 2 + 0.08;
  const textW = RIGHT - LEFT - PAD * 2;
  doc.font('R').fontSize(7);
  const infoLines = [...(d.infoCompl ? wrap(doc, d.infoCompl, p(textW)) : []), ...wrap(doc, d.totais, p(textW))];
  const infoMin = 0.42 + Math.max(3, Math.min(infoLines.length, 12)) * LINE_7 + 0.15;

  // ---------------- serviço prestado
  hline(y);
  title(y, 'SERVIÇO PRESTADO');
  cell(1, 1, y, 'Código de Tributação Nacional / Municipal', d.servico.codigo);
  cell(2, 1, y, 'Código da NBS', d.servico.nbs);
  cell(3, 1, y, 'Local da Prestação / Sigla UF / País', d.servico.local);
  y += ROW;
  put(doc, d.servico.descCodigo, LEFT + PAD, y + 0.08, textW);
  y += 0.4;
  put(doc, 'Descrição do Serviço', LEFT + PAD, y + 0.04, textW, { font: 'B', size: 6 });
  const descTop = y + 0.32;
  const room = BOTTOM - descTop - issqnH - federalH - ibsH - totalH - infoMin - 0.1;
  doc.font('R').fontSize(7);
  const descAll = wrap(doc, d.servico.descricao, p(textW));
  const descWanted = Math.max(descAll.length, 8);
  // a descrição usa o que precisa; o resto da sobra fica com as informações complementares
  const descMaxLines = Math.max(2, Math.floor(room / LINE_7));
  const descLines = clamp(doc, descAll, descMaxLines, p(textW));
  descLines.forEach((l, i) => doc.font('R').fontSize(7).fillColor(BLACK).text(l, p(LEFT + PAD), p(descTop + i * LINE_7), { width: p(textW), lineBreak: false }));
  y = descTop + Math.min(descWanted, descMaxLines) * LINE_7 + 0.1;

  // ---------------- tributação municipal
  if (d.issqn) {
    const t = d.issqn;
    hline(y);
    title(y, 'TRIBUTAÇÃO MUNICIPAL (ISSQN)');
    cell(1, 1, y, 'Tipo de Tributação do ISSQN', t.tipo);
    cell(2, 2, y, 'Município / Sigla UF / País de Incidência do ISSQN', t.incidencia);
    y += ROW;
    cell(0, 1, y, 'Regime Especial de Tributação do ISSQN', t.regimeEspecial);
    cell(1, 1, y, 'Tipo de Imunidade do ISSQN', t.imunidade);
    cell(2, 1, y, 'Suspensão da Exigibilidade do ISSQN', t.suspensao);
    cell(3, 1, y, 'Número Processo Suspensão', t.processo);
    y += ROW;
    if (t.showBMRow) {
      cell(0, 1, y, 'Benefício Municipal', t.beneficio);
      cell(1, 1, y, 'Cálculo do BM', t.calculoBM);
      cell(2, 1, y, 'Total Deduções/Reduções', t.deducoes);
      cell(3, 1, y, 'Desconto Incondicionado', t.descontoIncond);
      y += ROW;
    }
    cell(0, 1, y, 'BC ISSQN', t.bc);
    cell(1, 1, y, 'Alíquota Aplicada', t.aliquota);
    cell(2, 1, y, 'Retenção do ISSQN', t.retencao);
    cell(3, 1, y, 'ISSQN Apurado', t.apurado);
    y += ROW;
  } else {
    y = summary(y, 'TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN');
  }

  // ---------------- tributação federal
  const f = d.federal;
  hline(y);
  title(y, 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)');
  cell(1, 1, y, 'IRRF', f.irrf);
  cell(2, 1, y, 'Contribuição Previdenciária - Retida', f.cp);
  cell(3, 1, y, 'Contribuições Sociais - Retidas', f.contribRetidas);
  y += ROW;
  if (f.showPisCofins) {
    cell(0, 1, y, 'PIS - Débito Apuração Própria', f.pis);
    cell(1, 1, y, 'COFINS - Débito Apuração Própria', f.cofins);
  }
  cell(2, 2, y, 'Descrição Contrib. Sociais - Retidas', f.descContrib);
  y += ROW;

  // ---------------- IBS / CBS
  const g = d.ibscbs;
  hline(y);
  title(y, 'TRIBUTAÇÃO IBS / CBS');
  cell(1, 1, y, 'CST / cClassTrib', g.cstClass);
  cell(2, 2, y, 'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', g.indicador);
  y += ROW;
  cell(0, 1, y, 'Exclusões e Reduções da Base de Cálculo', g.exclusoes);
  cell(1, 1, y, 'Base de Cálculo Após Exclusões e Reduções', g.bc);
  cell(2, 1, y, 'Red. Alíquota IBS UF / IBS Mun / CBS', g.redAliq);
  cell(3, 1, y, 'Alíquota - IBS UF / IBS Mun', g.aliqIbs);
  y += ROW;
  cell(0, 1, y, 'Alíq. Efetiva Municipal - IBS', g.efetMun);
  cell(1, 1, y, 'Valor Apurado Municipal - IBS', g.vMun);
  cell(2, 1, y, 'Alíq. Efetiva Estadual - IBS', g.efetUf);
  cell(3, 1, y, 'Valor Apurado Estadual - IBS', g.vUf);
  y += ROW;
  cell(0, 1, y, 'Valor Total Apurado - IBS', g.vIbs);
  cell(1, 1, y, 'Alíquota - CBS', g.aliqCbs);
  cell(2, 1, y, 'Alíquota Efetiva - CBS', g.efetCbs);
  cell(3, 1, y, 'Valor Total Apurado - CBS', g.vCbs);
  y += ROW;

  // ---------------- valor total
  const v = d.total;
  const totalRow = ROW + 0.04;
  hline(y);
  title(y, 'VALOR TOTAL DA NFS-E', totalRow);
  cell(1, 1, y, 'VALOR DA OPERAÇÃO / SERVIÇO', v.servico, { caps: true });
  cell(2, 1, y, 'Desconto Incondicionado', v.descIncond);
  cell(3, 1, y, 'Desconto Condicionado', v.descCond);
  y += totalRow;
  cell(0, 1, y, 'Total das Retenções (ISSQN / Federais)', v.retencoes);
  cell(1, 1, y, 'VALOR LÍQUIDO DA NFS-E', v.liquido, { caps: true });
  cell(2, 1, y, 'Total do IBS/CBS', v.ibscbs);
  cell(3, 1, y, 'VALOR LÍQUIDO DA NFS-E + IBS/CBS', v.liquidoTotal, { caps: true, shaded: true, h: totalRow });
  y += totalRow;

  // ---------------- informações complementares (até o pé da página)
  hline(y);
  put(doc, 'INFORMAÇÕES COMPLEMENTARES', LEFT + PAD, y + 0.1, textW, { font: 'B', size: 7 });
  const infoTop = y + 0.42;
  const infoMax = Math.max(1, Math.floor((BOTTOM - infoTop - 0.1) / LINE_7));
  const shown = clamp(doc.font('R').fontSize(7), infoLines, infoMax, p(textW));
  shown.forEach((l, i) => doc.font('R').fontSize(7).fillColor(BLACK).text(l, p(LEFT + PAD), p(infoTop + i * LINE_7), { width: p(textW), lineBreak: false }));

  // ---------------- moldura
  doc.rect(p(LEFT), p(TOP), p(RIGHT - LEFT), p(BOTTOM - TOP)).lineWidth(1).strokeColor(BLACK).stroke();

  // ---------------- marca d'água (cancelada / substituída / prévia)
  const mark = d.watermark ?? (d.preview ? 'PRÉVIA' : null);
  if (mark) {
    const cx = p(10.5);
    const cy = p(14.85);
    doc.save();
    doc.rotate(-55, { origin: [cx, cy] });
    doc.font('B').fontSize(84).fillColor('#a6a6a6').fillOpacity(0.55);
    const w = doc.widthOfString(mark);
    doc.text(mark, cx - w / 2, cy - 42, { lineBreak: false });
    doc.restore();
    doc.fillOpacity(1);
  }
}
