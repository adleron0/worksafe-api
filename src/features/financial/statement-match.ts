/**
 * Auxiliares da conciliação inteligente: o que dá para tirar do histórico de
 * uma linha do extrato (CNPJ, CPF, chave PIX) e a chave das regras aprendidas.
 */

/** CNPJ do Asaas: os repasses do saldo do gateway para o banco chegam com ele (ou com o nome). */
export const ASAAS_CNPJ = '19540550000121';

const fold = (text: string) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export interface MemoDocs {
  /** CNPJs (14 dígitos) e CPFs (11 dígitos) completos */
  full: string[];
  /** CPF mascarado pelo banco (***.123.456-**): os 6 dígitos do meio */
  masked: string[];
  /** histórico em minúsculas sem acento, para procurar chave PIX */
  text: string;
  /** só os dígitos do histórico, para chave PIX numérica (telefone, CPF) */
  digits: string;
}

/** Documentos que aparecem no histórico, com ou sem pontuação. */
export function memoDocs(memo: string): MemoDocs {
  const text = fold(memo ?? '');
  const full = new Set<string>();
  for (const m of text.matchAll(/(?<![\d])(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})(?![\d])/g)) full.add(m[1].replace(/\D/g, ''));
  for (const m of text.matchAll(/(?<![\d])(\d{3}\.?\d{3}\.?\d{3}-?\d{2})(?![\d])/g)) {
    const doc = m[1].replace(/\D/g, '');
    if (doc.length === 11) full.add(doc);
  }
  const masked = new Set<string>();
  for (const m of text.matchAll(/[*x•]{3}\.?(\d{3})\.?(\d{3})-?[*x•]{2}/g)) masked.add(`${m[1]}${m[2]}`);
  return { full: [...full].filter((doc) => doc.length === 11 || doc.length === 14), masked: [...masked], text, digits: text.replace(/\D/g, '') };
}

/** A chave PIX cadastrada aparece no histórico? (e-mail, aleatória, telefone ou documento) */
export function pixIn(pixKey: string | null | undefined, docs: MemoDocs): boolean {
  const key = fold(String(pixKey ?? '').trim());
  if (key.length < 8) return false;
  if (/^[\d\s()+.\-/]+$/.test(key)) {
    const digits = key.replace(/\D/g, '');
    return digits.length >= 10 && docs.digits.includes(digits.replace(/^55(?=\d{10,11}$)/, ''));
  }
  return docs.text.replace(/\s+/g, '').includes(key.replace(/\s+/g, ''));
}

/** Palavras que aparecem em quase todo histórico e sozinhas não dizem de quem é o movimento. */
const GENERIC = new Set([
  'pix', 'ted', 'doc', 'tev', 'enviado', 'enviada', 'recebido', 'recebida', 'transf', 'transferencia', 'pagamento', 'pagto', 'pgto', 'pag', 'pagt',
  'boleto', 'compra', 'debito', 'credito', 'deb', 'cred', 'cartao', 'automatico', 'aut', 'de', 'da', 'do', 'das', 'dos', 'para', 'a', 'o', 'e', 'em',
  'no', 'na', 'via', 'internet', 'app', 'conta', 'cc', 'ag', 'banco', 'qr', 'code', 'saque', 'deposito', 'dep', 'liquidacao', 'titulo', 'cobranca',
  'remessa', 'envio', 'receb', 'mesma', 'titularidade', 'ltda', 'me', 'eireli', 'sa', 'epp', 'cpf', 'cnpj',
]);

/**
 * Chave da regra: o histórico sem números, datas e pontuação, em até 6 palavras.
 * Precisa sobrar ao menos uma palavra que não seja genérica ("PIX RECEBIDO"
 * sozinho não vira regra: cada um é de alguém).
 */
export function ruleKey(memo: string): string | null {
  const words = fold(memo ?? '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !/\d/.test(w) && w.length > 1);
  const key = words.slice(0, 6).join(' ').slice(0, 120);
  if (!words.slice(0, 6).some((w) => !GENERIC.has(w) && w.length >= 3)) return null;
  return key || null;
}

/**
 * Subconjunto de valores (2 a `max` itens) que soma exatamente `target`
 * (centavos). Devolve os índices, ou null. Os itens vêm na ordem de preferência.
 */
export function subsetSum(values: number[], target: number, max = 6): number[] | null {
  const cents = values.map((v) => Math.round(v * 100));
  const goal = Math.round(target * 100);
  const n = Math.min(cents.length, 14);
  const pick: number[] = [];
  const walk = (start: number, rest: number): boolean => {
    if (rest === 0) return pick.length >= 2;
    if (pick.length >= max) return false;
    for (let i = start; i < n; i++) {
      if (cents[i] > rest) continue;
      pick.push(i);
      if (walk(i + 1, rest - cents[i])) return true;
      pick.pop();
    }
    return false;
  };
  return walk(0, goal) ? [...pick] : null;
}
