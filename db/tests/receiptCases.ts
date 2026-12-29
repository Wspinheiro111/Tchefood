/**
 * É o mesmo comprovante? A mesma tabela roda no aparelho (src/__tests__/externalReceipt.test.ts) e no banco de verdade
 * (maquininhaSeparada.pg.test.ts), nas duas ordens, para as duas cópias da regra não se separarem.
 */
export interface Paper { method: 'CREDIT' | 'DEBIT' | 'PIX'; nsu: string; code: string | null; amount?: number }
export interface ReceiptCase {
  name: string;
  a: Paper;
  b: Paper;
  /** Dias entre os dois. */
  days: 0 | 3;
  /** O segundo é recusado? [entrou a e depois b, entrou b e depois a] */
  used: [boolean, boolean];
}

const ID = 'E18236120202612241400S0123456789';
const OTHER_ID = 'E60701190202612241401A9876543210';
const card = (nsu: string, code: string, method: 'CREDIT' | 'DEBIT' = 'CREDIT'): Paper => ({ method, nsu, code });
const pix = (nsu: string, code: string | null = null, amount?: number): Paper => ({ method: 'PIX', nsu, code, ...(amount ? { amount } : {}) });
const both = (v: boolean): [boolean, boolean] => [v, v];

export const RECEIPT_CASES: ReceiptCase[] = [
  { name: 'cartão: mesmo NSU e autorização, dias depois', a: card('004512', 'A1B2C3'), b: card('4512', 'A1B2C3', 'DEBIT'), days: 3, used: both(true) },
  { name: 'cartão: mesmo NSU, outra autorização (outra maquininha)', a: card('004512', 'A1B2C3'), b: card('004512', 'Z9Y8X7'), days: 0, used: both(false) },
  // Rodada 2, P1-99-R2-01: os dois números do papel digitados com os campos trocados.
  { name: 'cartão: NSU e autorização trocados de campo, crédito', a: card('004512', '778899'), b: card('778899', '004512'), days: 0, used: both(true) },
  { name: 'cartão: NSU e autorização trocados de campo, crédito e débito, dias depois, zeros à esquerda', a: card('004512', '778899'), b: card('778899', '4512', 'DEBIT'), days: 3, used: both(true) },
  { name: 'cartão: NSU e autorização trocados de campo, os dois no débito', a: card('004512', '778899', 'DEBIT'), b: card('778899', '004512', 'DEBIT'), days: 3, used: both(true) },
  { name: 'cartão: só um dos números coincide com o campo trocado (outra venda)', a: card('004512', '778899'), b: card('778899', '004513'), days: 0, used: both(false) },
  // P1-01: as duas ordens entre cartão e Pix.
  { name: 'cartão e Pix com o mesmo NSU no mesmo dia', a: card('004512', 'A1B2C3'), b: pix('004512'), days: 0, used: both(true) },
  { name: 'cartão e Pix com o mesmo NSU no mesmo dia, zeros à esquerda e código do Pix', a: card('4512', 'A1B2C3'), b: pix('004512', ID), days: 0, used: both(true) },
  { name: 'cartão e Pix com o mesmo NSU dias depois (o contador voltou)', a: card('004512', 'A1B2C3'), b: pix('004512'), days: 3, used: both(false) },
  // P0-02: os dois números do mesmo papel.
  { name: 'Pix: mesmo papel, um com o código e o outro só com o NSU, no mesmo dia', a: pix('004512', ID), b: pix('004512'), days: 0, used: both(true) },
  { name: 'Pix: mesmo código, NSU digitado diferente, dias depois', a: pix('004512', ID), b: pix('004513', ID), days: 3, used: both(true) },
  { name: 'Pix: o código de um (só números) foi digitado como NSU no outro', a: pix('004512', '80012345678901'), b: pix('80012345678901'), days: 3, used: both(true) },
  { name: 'Pix: mesmo NSU, códigos diferentes: duas vendas em duas maquininhas', a: pix('004512', ID), b: pix('004512', OTHER_ID), days: 0, used: both(false) },
  { name: 'Pix: mesmo NSU sem código dias depois: o contador voltou', a: pix('004512'), b: pix('004512'), days: 3, used: both(false) },
  // Registrado com o código e trazido de novo sem ele: pede o código. Ao contrário, o primeiro papel não tinha código e o segundo tem: é outro.
  { name: 'Pix: com o código e, dias depois, só com o NSU e o mesmo valor', a: pix('004512', ID), b: pix('004512'), days: 3, used: [true, false] },
  { name: 'Pix: com o código e, dias depois, só com o NSU e outro valor', a: pix('004512', ID, 10), b: pix('004512', null, 12), days: 3, used: both(false) },
  // P1-02: zeros à esquerda não mudam a regra, em nenhuma ordem.
  { name: 'Pix: NSU comprido com e sem zeros à esquerda, dias depois', a: pix('0000012345678901234'), b: pix('12345678901234'), days: 3, used: both(false) },
  { name: 'Pix: NSU comprido com e sem zeros à esquerda, no mesmo dia', a: pix('0000012345678901234'), b: pix('12345678901234'), days: 0, used: both(true) },
  { name: 'Pix: código com e sem zeros à esquerda, dias depois', a: pix('004512', '00000012345678901234'), b: pix('004599', '12345678901234'), days: 3, used: both(true) },
];
