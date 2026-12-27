import { Check, Minus } from 'lucide-react';
import { MODULE_IDS, MODULES, isModuleId } from '../../../src/lib/plans/modules';
import type { PlanModulesMap } from '../lib/api';
import { Aviso, Erro } from './ui';

/** Nome da função como a loja vê; função nova no banco que este painel ainda não conhece aparece pelo código. */
export function moduleLabel(id: string): string {
  return isModuleId(id) ? MODULES[id].label : id;
}

/** Nomes na ordem do catálogo (do plano menor para o maior); os desconhecidos vão no fim. */
function inOrder(ids: Iterable<string>): string[] {
  const at = (id: string) => (isModuleId(id) ? MODULE_IDS.indexOf(id) : MODULE_IDS.length);
  return [...ids].sort((a, b) => at(a) - at(b) || a.localeCompare(b));
}

/**
 * O que a loja ganha e perde ao trocar de plano. Plano fora do mapa (nunca teve lista) = tudo liberado; por isso a comparação é
 * com todas as funções conhecidas.
 */
export function planChange(map: PlanModulesMap, from: string | null, to: string): { gains: string[]; loses: string[] } {
  const all = new Set<string>([...MODULE_IDS, ...Object.values(map).flat()]);
  const has = (plan: string | null) => new Set(plan !== null && map[plan] ? map[plan] : all);
  const before = has(from);
  const after = has(to);
  return { gains: inOrder([...after].filter((m) => !before.has(m))), loses: inOrder([...before].filter((m) => !after.has(m))) };
}

const names = (ids: string[]) => ids.map(moduleLabel).join(', ');

/** Aviso dentro do formulário da assinatura, antes de salvar a troca de plano. */
export function PlanChangeNotice({ map, from, to }: { map: PlanModulesMap | null; from: string | null; to: string }) {
  if (!map || from === to) return null;
  const { gains, loses } = planChange(map, from, to);
  if (gains.length === 0 && loses.length === 0) return null;
  return (
    <Aviso>
      {gains.length > 0 && <span className="block"><strong>A loja ganha:</strong> {names(gains)}.</span>}
      {loses.length > 0 && <span className="block"><strong>A loja perde:</strong> {names(loses)}. Nada é apagado, e o que está aberto termina.</span>}
      {loses.includes('nfce') && <span className="block">A venda feita até a troca ainda sai com NFC-e; a feita depois, não.</span>}
    </Aviso>
  );
}

/** As funções da loja, pelo plano da assinatura. Só leitura: trocar função é trocar o plano. */
export default function PlanModules({ map, error, planId, planName }: { map: PlanModulesMap | null; error: string | null; planId: string | null; planName: string | null }) {
  const list = planId !== null && map ? map[planId] ?? null : null;
  const has = new Set(list ?? []);
  const shown = inOrder(new Set<string>([...MODULE_IDS, ...has]));
  return (
    <section className="card space-y-3" aria-label="Funções da loja">
      <div>
        <h2 className="font-bold text-slate-900">Funções da loja</h2>
        {map && (
          <p className="text-sm text-slate-500">
            {planId === null
              ? 'Loja sem assinatura: o aparelho fica com tudo liberado.'
              : list === null
                ? `O plano ${planName ?? planId} não tem lista de funções: o aparelho fica com tudo liberado.`
                : `${has.size} de ${shown.length} funções, pelo plano ${planName ?? planId}. Comanda, caixa, cadastros, equipe e relatórios do turno vêm em todos.`}
          </p>
        )}
      </div>
      {error && <Erro>Não foi possível ler as funções dos planos: {error}</Erro>}
      {map && list !== null && (
        <ul className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((id) => (
            <li key={id} className={`flex items-center gap-2 ${has.has(id) ? 'text-slate-900' : 'text-slate-500'}`}>
              {has.has(id) ? <Check className="h-4 w-4 shrink-0 text-verde" aria-label="Tem" /> : <Minus className="h-4 w-4 shrink-0" aria-label="Não tem" />}
              {moduleLabel(id)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
