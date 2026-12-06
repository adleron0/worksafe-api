/**
 * HTML de uma página da internet → texto limpo para o modelo, com o que
 * interessa a uma cotação: produtos e preços declarados pela loja (JSON-LD
 * schema.org e metatags de produto) e os "R$" que aparecem no texto.
 * Sem dependência: regex simples, com limite de tamanho na entrada.
 */

export interface PageProduct {
  nome: string | null;
  preco: number | null;
  precoMinimo?: number | null;
  precoMaximo?: number | null;
  moeda: string | null;
  disponibilidade: string | null;
  loja: string | null;
  marca: string | null;
  sku: string | null;
}

export interface PageText {
  titulo: string | null;
  texto: string;
  produtos: PageProduct[];
  precos: { valor: string; contexto: string }[];
}

const MAX_HTML = 2_000_000;

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  aacute: 'á', agrave: 'à', acirc: 'â', atilde: 'ã', eacute: 'é', ecirc: 'ê', iacute: 'í', oacute: 'ó', ocirc: 'ô', otilde: 'õ', uacute: 'ú', ccedil: 'ç',
  Aacute: 'Á', Agrave: 'À', Acirc: 'Â', Atilde: 'Ã', Eacute: 'É', Ecirc: 'Ê', Iacute: 'Í', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Uacute: 'Ú', Ccedil: 'Ç',
  ordm: 'º', ordf: 'ª', deg: '°', copy: '©', reg: '®', trade: '™', times: '×', middot: '·', bull: '•', euro: '€',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d?);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return NAMED[entity] ?? match;
  });
}

const clean = (value: unknown, max = 200) => {
  if (value === null || value === undefined) return null;
  const out = decodeEntities(String(value)).replace(/\s+/g, ' ').trim().slice(0, max);
  return out || null;
};

/** "1.234,56", "1234.56", 1234.5 → 1234.56 */
export function parsePrice(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
  let raw = String(value ?? '').replace(/[^\d.,]/g, '');
  if (!raw) return null;
  const lastComma = raw.lastIndexOf(',');
  const lastDot = raw.lastIndexOf('.');
  if (lastComma > lastDot) raw = raw.replace(/\./g, '').replace(',', '.');
  else if (lastDot > lastComma && lastComma >= 0) raw = raw.replace(/,/g, '');
  else if (lastDot >= 0 && raw.length - lastDot - 1 === 3 && raw.indexOf('.') === lastDot && !/^0\./.test(raw)) raw = raw.replace('.', ''); // "1.234" = mil e duzentos
  const number = Number(raw);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) / 100 : null;
}

const typeOf = (node: any): string[] => {
  const type = node?.['@type'];
  return (Array.isArray(type) ? type : [type]).filter(Boolean).map((item) => String(item).toLowerCase());
};

function productOf(node: any): PageProduct[] {
  const offersRaw = node.offers ? (Array.isArray(node.offers) ? node.offers : [node.offers]) : [null];
  const brand = typeof node.brand === 'string' ? node.brand : node.brand?.name;
  return offersRaw.slice(0, 5).map((offer: any) => ({
    nome: clean(node.name),
    preco: parsePrice(offer?.price ?? offer?.priceSpecification?.price ?? offer?.lowPrice),
    precoMinimo: offer?.lowPrice !== undefined ? parsePrice(offer.lowPrice) : undefined,
    precoMaximo: offer?.highPrice !== undefined ? parsePrice(offer.highPrice) : undefined,
    moeda: clean(offer?.priceCurrency ?? offer?.priceSpecification?.priceCurrency, 5),
    disponibilidade: clean(String(offer?.availability ?? '').replace(/^https?:\/\/schema\.org\//, ''), 40),
    loja: clean(typeof offer?.seller === 'string' ? offer.seller : offer?.seller?.name, 80),
    marca: clean(brand, 80),
    sku: clean(node.sku ?? node.mpn ?? node.gtin13, 60),
  }));
}

/** Produtos declarados em JSON-LD (schema.org Product/Offer), até 10. */
function jsonLdProducts(html: string): PageProduct[] {
  const out: PageProduct[] = [];
  const re = /<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) && out.length < 10) {
    let data: unknown;
    try {
      data = JSON.parse(match[1].trim());
    } catch {
      continue;
    }
    const stack: any[] = [data];
    let guard = 0;
    while (stack.length && guard++ < 500 && out.length < 10) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) { stack.push(...node); continue; }
      const types = typeOf(node);
      if (types.includes('product') || types.includes('productgroup')) out.push(...productOf(node));
      for (const key of ['@graph', 'itemListElement', 'item', 'mainEntity', 'hasVariant']) if (node[key]) stack.push(node[key]);
    }
  }
  return out.filter((item) => item.nome || item.preco !== null).slice(0, 10);
}

function metaContent(html: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:property|name|itemprop)\\s*=\\s*["']${name.replace(/[.:]/g, '\\$&')}["'][^>]*>`, 'i');
    const tag = re.exec(html)?.[0];
    const content = tag ? /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] : null;
    if (content) return content;
  }
  return null;
}

/** Os "R$ 1.234,56" do texto, com um pedaço do que vem antes (o nome do produto, em geral). */
export function pricesInText(text: string, limit = 15): { valor: string; contexto: string }[] {
  const out: { valor: string; contexto: string }[] = [];
  const seen = new Set<string>();
  const re = /R\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{2})?|R\$\s?\d+(?:,\d{2})?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) && out.length < limit) {
    const value = match[0].replace(/\s+/g, ' ');
    const context = text.slice(Math.max(0, match.index - 90), match.index + match[0].length + 30).replace(/\s+/g, ' ').trim();
    const key = `${value}|${context.slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ valor: value, contexto: context });
  }
  return out;
}

export function htmlToText(rawHtml: string): PageText {
  const html = rawHtml.length > MAX_HTML ? rawHtml.slice(0, MAX_HTML) : rawHtml;
  const titulo = clean(metaContent(html, ['og:title']) ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1], 200);
  const produtos = jsonLdProducts(html);
  if (!produtos.length) {
    const price = parsePrice(metaContent(html, ['product:price:amount', 'og:price:amount', 'price']));
    if (price !== null) {
      produtos.push({
        nome: titulo, preco: price, moeda: clean(metaContent(html, ['product:price:currency', 'og:price:currency', 'priceCurrency']), 5),
        disponibilidade: clean(metaContent(html, ['product:availability', 'og:availability']), 40), loja: clean(metaContent(html, ['og:site_name']), 80), marca: clean(metaContent(html, ['product:brand']), 80), sku: null,
      });
    }
  }
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|form|select)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|table|ul|ol|dd|dt|blockquote)\s*>/gi, '\n')
    .replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  const lines: string[] = [];
  for (const line of decodeEntities(body).split('\n')) {
    const value = line.replace(/[ \t\u00a0\u200b]+/g, ' ').replace(/^[ |]+|[ |]+$/g, '').trim();
    if (value && value !== lines[lines.length - 1]) lines.push(value);
  }
  const texto = lines.join('\n');
  return { titulo, texto, produtos, precos: pricesInText(texto) };
}

/** Trechos do texto em volta de um termo (para páginas longas). */
export function excerpts(text: string, term: string, max = 8, radius = 350): string[] {
  const needle = term.trim().toLowerCase();
  if (needle.length < 2) return [];
  const lower = text.toLowerCase();
  const out: string[] = [];
  let from = 0;
  let lastStart = -1;
  let lastEnd = -1;
  while (out.length <= max) {
    const index = lower.indexOf(needle, from);
    if (index < 0) break;
    const start = Math.max(0, index - radius);
    const end = Math.min(text.length, index + needle.length + radius);
    if (start > lastEnd) {
      if (out.length === max) break;
      out.push(text.slice(start, end));
      lastStart = start;
    } else {
      out[out.length - 1] = text.slice(lastStart, end); // trechos encostados viram um só
    }
    lastEnd = end;
    from = index + needle.length;
  }
  return out;
}
