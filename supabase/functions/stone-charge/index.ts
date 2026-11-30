// supabase/functions/stone-charge/index.ts
//
// Cobrança na maquininha Stone pela nuvem (Stone Connect 2.0 via Pagar.me v5).
//
//   POST /functions/v1/stone-charge
//   Authorization: Bearer <JWT do app com o claim tenant_id>
//   { "action": "create", "terminal_id": "<uuid>", "idempotency_key": "...", "order_id": "<uuid>",
//     "amount_cents": 2450, "method": "CREDIT" | "DEBIT", "staff_id": "<uuid>" }
//       (exige a RESERVA aberta da mesma chave: tchefood_claim_payment com adquirente STONE; ver db/schema_stone_connect.sql)
//   { "action": "status", "idempotency_key": "..." }
//   { "action": "cancel", "idempotency_key": "...", "order_id", "amount_cents", "method", "reason": "timeout" | "operator",
//     "staff_id": "<uuid>" }       ("timeout": o banco confere 2 min pela hora gravada; "operator": operador ativo da loja)
//   { "action": "reconcile", "idempotency_key": "...", "staff_id": "<uuid>", "manager_pin": "1234", "reason_text": "..." }
//       (conferência no Pagar.me da cobrança em revisão manual; só grava o fim que a Stone prova, com PIN de gerente)
//   O encerramento não estorna nada: cobrança paga continua paga.
//
// Resposta: { status: "PENDING" | "APPROVED" | "DECLINED" | "MANUAL_REVIEW", ... } (ver charge.ts).
// A Secret Key do Pagar.me da loja fica em payment_provider_secrets (provider stone_connect) e só a service role lê.
// Variáveis: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (injetadas pelo Supabase) e
// STONE_CONNECT_SERVICE_REFERER (opcional: nome do Partner Hub no cabeçalho ServiceRefererName).
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import { StoneConnectProvider } from '../../../server/payments/stoneConnect.ts';
import { handleStoneCharge } from './handler.ts';

const url = Deno.env.get('SUPABASE_URL')!;

Deno.serve((req: Request) =>
  handleStoneCharge(req, {
    callerDb: (authHeader) =>
      createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } }),
    adminDb: () => createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }),
    provider: (secretKey) => new StoneConnectProvider({ secretKey, serviceRefererName: Deno.env.get('STONE_CONNECT_SERVICE_REFERER') ?? '', fetchImpl: (input, init) => fetch(input, init) }),
  }),
);
