import * as sharp from 'sharp';
import { safeImageUrl, textOnColor, validColor } from 'src/features/commercial/document.blocks';
import { brl } from './invoice.calc';

/**
 * E-mail que leva a NFS-e ao cliente, com a identidade da empresa (logo e cor).
 *
 * A logo vai só aqui: o DANFSe segue o modelo oficial da NT 008, que não aceita
 * a logo do emitente. O envio é sempre uma escolha de quem está na tela (botão
 * "Enviar por e-mail" na nota); nada sai sozinho quando a nota é autorizada.
 */

export interface InvoiceEmailData {
  number: string | null;
  accessKey: string | null;
  competence: string | null; // AAAA-MM-DD
  gross: number;
  net: number;
  emitter: { tradeName: string; name: string; cnpj: string; email: string | null; phone: string | null; website?: string | null };
  taker: { name: string | null; document: string | null } | null;
  brand: { color: string; hasLogo: boolean };
}

export const LOGO_CID = 'logo-nfse@worksafe';

const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmtDoc = (value: string | null | undefined) => {
  const d = String(value ?? '').replace(/\D/g, '');
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return d;
};
const fmtCompetence = (value: string | null) => {
  const m = /^(\d{4})-(\d{2})/.exec(String(value ?? ''));
  return m ? `${m[2]}/${m[1]}` : '';
};

export function invoiceEmailSubject(d: InvoiceEmailData): string {
  return `Nota fiscal de serviço nº ${d.number ?? ''} — ${d.emitter.tradeName}`.replace(/\s+/g, ' ').trim();
}

/** HTML em tabelas e estilos na linha, que é o que os leitores de e-mail respeitam. */
export function invoiceEmailHtml(d: InvoiceEmailData): string {
  const color = validColor(d.brand.color);
  const onColor = textOnColor(color);
  const font = "font-family:Arial,Helvetica,sans-serif";
  const row = (label: string, value: string, strong = false) => value
    ? `<tr><td style="${font};font-size:13px;color:#6b7280;padding:7px 0;border-bottom:1px solid #eef0f2;width:42%">${esc(label)}</td>`
      + `<td style="${font};font-size:13px;color:#111827;padding:7px 0;border-bottom:1px solid #eef0f2;text-align:right;${strong ? 'font-weight:bold' : ''}">${value}</td></tr>`
    : '';
  const hasNet = Math.abs(d.net - d.gross) >= 0.005;
  const header = d.brand.hasLogo
    ? `<img src="cid:${LOGO_CID}" alt="${esc(d.emitter.tradeName)}" height="48" style="display:block;height:48px;width:auto;max-width:220px;border:0;outline:none">`
    : `<span style="${font};font-size:20px;font-weight:bold;color:${color}">${esc(d.emitter.tradeName)}</span>`;
  const site = String(d.emitter.website ?? '').replace(/^https?:\/\//i, '').replace(/\/$/, '');
  const contact = [d.emitter.phone, d.emitter.email, site].filter(Boolean).map(esc).join(' &nbsp;·&nbsp; ');

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(invoiceEmailSubject(d))}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
  <tr><td style="padding:22px 28px">${header}</td></tr>
  <tr><td style="background:${color};padding:14px 28px;${font};font-size:16px;font-weight:bold;color:${onColor}">Nota fiscal de serviço${d.number ? ` nº ${esc(d.number)}` : ''}</td></tr>
  <tr><td style="padding:24px 28px 8px;${font};font-size:14px;line-height:1.55;color:#111827">
    <p style="margin:0 0 12px">Olá${d.taker?.name ? `, ${esc(d.taker.name)}` : ''}.</p>
    <p style="margin:0">Segue a nota fiscal de serviço emitida por <b>${esc(d.emitter.tradeName)}</b>. O PDF (DANFSe) e o XML estão anexos a este e-mail.</p>
  </td></tr>
  <tr><td style="padding:12px 28px 4px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${row('Número', esc(d.number ?? ''), true)}
      ${row('Competência', esc(fmtCompetence(d.competence)))}
      ${row('Emitente', `${esc(d.emitter.name)}<br><span style="color:#6b7280">CNPJ ${esc(fmtDoc(d.emitter.cnpj))}</span>`)}
      ${row('Tomador', d.taker?.name ? `${esc(d.taker.name)}${d.taker.document ? `<br><span style="color:#6b7280">${esc(fmtDoc(d.taker.document))}</span>` : ''}` : '')}
      ${row('Valor do serviço', esc(brl(d.gross)), !hasNet)}
      ${hasNet ? row('Líquido a pagar', esc(brl(d.net)), true) : ''}
    </table>
  </td></tr>
  ${d.accessKey ? `<tr><td style="padding:14px 28px 4px;${font};font-size:12px;color:#6b7280">Chave de acesso<br><span style="font-family:'Courier New',monospace;font-size:12px;color:#111827;word-break:break-all">${esc(d.accessKey)}</span></td></tr>` : ''}
  <tr><td style="padding:14px 28px 24px;${font};font-size:12px;line-height:1.5;color:#6b7280">A autenticidade pode ser conferida no portal da NFS-e Nacional (www.nfse.gov.br), pela chave de acesso ou pelo QR Code do PDF.</td></tr>
  <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 28px;${font};font-size:12px;line-height:1.5;color:#6b7280">
    <b style="color:#374151">${esc(d.emitter.name)}</b> &nbsp;·&nbsp; CNPJ ${esc(fmtDoc(d.emitter.cnpj))}${contact ? `<br>${contact}` : ''}
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
}

/**
 * Baixa a logo e devolve um PNG para ir embutido no e-mail (cid): imagem de
 * fora costuma vir bloqueada e SVG não abre no Gmail/Outlook. Sem logo ou com
 * falha, o e-mail sai com o nome da empresa no lugar.
 */
export async function logoForEmail(url: string | null | undefined, fetcher: typeof fetch = fetch): Promise<Buffer | null> {
  const safe = safeImageUrl(url);
  if (!safe) return null;
  try {
    const res = await fetcher(safe, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const raw = Buffer.from(await res.arrayBuffer());
    if (!raw.length || raw.length > 5 * 1024 * 1024) return null;
    // 96 px de altura = nítido nos 48 px do e-mail em tela de alta densidade
    return await sharp(raw, { density: 300 }).resize({ height: 96, withoutEnlargement: false, fit: 'inside' }).png().toBuffer();
  } catch {
    return null;
  }
}
