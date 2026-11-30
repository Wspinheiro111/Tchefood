/**
 * Lançamento do financeiro que ficou sem resposta da nuvem (a internet caiu depois de o aparelho enviar):
 * o aparelho guarda a intenção (o identificador do lançamento e os dados, sem o PIN) para não lançar de novo
 * com outro identificador. Enquanto ela existir, "Novo lançamento" fica travado: primeiro se confere na nuvem.
 *
 * Uma chave do armazenamento por lançamento (`tchefood.fin.pending.<loja>.<identificador>`): gravar e apagar são
 * operações únicas sobre a chave daquele lançamento, então duas abas abertas ao mesmo tempo nunca sobrescrevem nem
 * apagam a pendência uma da outra (não existe "ler, comparar e gravar" em passos separados).
 */
import type { UUID } from '../types';
import { isValidDay, type FinCategory, type FinInstallment, type FinKind } from './financeiro';

export interface FinPendingIntent {
  v: 1;
  tenant_id: UUID;
  staff_id: UUID;
  group_id: UUID;
  kind: FinKind;
  description: string;
  category: FinCategory;
  party_name: string | null;
  supplier_id: UUID | null;
  installments: FinInstallment[];
  saved_at: string;
}

const PREFIX = 'tchefood.fin.pending.';
const keyOf = (tenantId: string, groupId: string) => `${PREFIX}${tenantId}.${groupId}`;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Grava a intenção ANTES de enviar (uma chave só dela). false: o navegador não guardou (a tela avisa que não dá para garantir). */
export function savePending(intent: FinPendingIntent): boolean {
  try {
    const st = storage();
    if (!st) return false;
    const key = keyOf(intent.tenant_id, intent.group_id);
    st.setItem(key, JSON.stringify(intent));
    return st.getItem(key) !== null;
  } catch {
    return false;
  }
}

function parse(raw: string | null, tenantId: string): FinPendingIntent | null {
  try {
    if (!raw) return null;
    const b = JSON.parse(raw) as Partial<FinPendingIntent> | null;
    if (!b || b.v !== 1 || b.tenant_id !== tenantId || typeof b.group_id !== 'string' || typeof b.staff_id !== 'string') return null;
    if ((b.kind !== 'PAYABLE' && b.kind !== 'RECEIVABLE') || typeof b.description !== 'string' || typeof b.category !== 'string') return null;
    if (!Array.isArray(b.installments) || b.installments.length < 1) return null;
    for (const p of b.installments) {
      if (!p || typeof p.amount !== 'number' || !Number.isFinite(p.amount) || !isValidDay(p.due_date)) return null;
    }
    return {
      v: 1, tenant_id: tenantId, staff_id: b.staff_id, group_id: b.group_id, kind: b.kind, description: b.description,
      category: b.category as FinCategory, party_name: typeof b.party_name === 'string' ? b.party_name : null,
      supplier_id: typeof b.supplier_id === 'string' ? b.supplier_id : null, installments: b.installments,
      saved_at: typeof b.saved_at === 'string' ? b.saved_at : '',
    };
  } catch {
    return null;
  }
}

/** Todas as intenções em dúvida desta loja, da mais antiga para a mais nova (reconciliação: nenhuma some sozinha). */
export function loadAllPending(tenantId: string): FinPendingIntent[] {
  try {
    const st = storage();
    if (!st) return [];
    const out: FinPendingIntent[] = [];
    for (let i = 0; i < st.length; i++) {
      const k = st.key(i);
      if (!k || !k.startsWith(`${PREFIX}${tenantId}.`)) continue;
      const one = parse(st.getItem(k), tenantId);
      if (one && keyOf(tenantId, one.group_id) === k) out.push(one);
    }
    return out.sort((a, b) => a.saved_at.localeCompare(b.saved_at) || a.group_id.localeCompare(b.group_id));
  } catch {
    return [];
  }
}

/** A intenção mais antiga ainda em dúvida (a tela resolve uma por vez). */
export function loadPending(tenantId: string): FinPendingIntent | null {
  return loadAllPending(tenantId)[0] ?? null;
}

/** Remove só a intenção daquele lançamento: a das outras abas fica. */
export function clearPending(tenantId: string, groupId: string): void {
  try {
    storage()?.removeItem(keyOf(tenantId, groupId));
  } catch {
    // sem armazenamento: nada a limpar
  }
}
