/**
 * Lançamento do financeiro que ficou sem resposta da nuvem (a internet caiu depois de o aparelho enviar):
 * o aparelho guarda a intenção (o identificador do lançamento e os dados, sem o PIN) para não lançar de novo
 * com outro identificador. Enquanto ela existir, "Novo lançamento" fica travado: primeiro se confere na nuvem.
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

const key = (tenantId: string) => `tchefood.fin.pending.${tenantId}`;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Grava a intenção ANTES de enviar. false: o navegador não guardou (a tela avisa que não dá para garantir). */
export function savePending(intent: FinPendingIntent): boolean {
  try {
    const st = storage();
    if (!st) return false;
    const cur = loadPending(intent.tenant_id);
    if (cur && cur.group_id !== intent.group_id) return false; // outra aba já deixou um lançamento em dúvida: não sobrescreve
    st.setItem(key(intent.tenant_id), JSON.stringify(intent));
    return st.getItem(key(intent.tenant_id)) !== null;
  } catch {
    return false;
  }
}

export function loadPending(tenantId: string): FinPendingIntent | null {
  try {
    const raw = storage()?.getItem(key(tenantId));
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

/** Remove só a intenção daquele lançamento (outra aba pode ter guardado outra: ela não se apaga por engano). */
export function clearPending(tenantId: string, groupId: string): void {
  try {
    const cur = loadPending(tenantId);
    if (cur && cur.group_id !== groupId) return;
    storage()?.removeItem(key(tenantId));
  } catch {
    // sem armazenamento: nada a limpar
  }
}
