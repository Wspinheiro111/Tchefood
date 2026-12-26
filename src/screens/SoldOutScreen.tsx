import { useState } from 'react';
import { selectCan, useTcheStore } from '../store/useTcheStore';
import type { ProductionSector } from '../types';
import { Badge, Btn, toast } from '../components/ui';

/** Produtos da produção com o botão de esgotar ou voltar (janela do KDS e tela da cozinha sem KDS). */
export function SoldOutList({ sector = () => true }: { sector?: (s: ProductionSector) => boolean }) {
  const products = useTcheStore((s) => s.products);
  const setAvailable = useTcheStore((s) => s.setProductAvailable);
  const [q, setQ] = useState('');
  const term = q.trim().toLowerCase();
  const list = products
    .filter((p) => p.active && p.sector !== 'NONE' && sector(p.sector))
    .filter((p) => !term || p.name.toLowerCase().includes(term) || p.code.toLowerCase().includes(term))
    .sort((a, b) => Number(a.available) - Number(b.available) || a.name.localeCompare(b.name, 'pt-BR'));
  return (
    <>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar produto" aria-label="Buscar produto" className="mb-3 min-h-[36px] touch:min-h-touch w-full rounded-xl border border-slate-300 bg-base px-3 text-[1rem] text-slate-900 outline-none focus:border-ouro" />
      <div className="divide-y divide-slate-200 rounded-xl bg-base">
        {list.map((p) => (
          <div key={p.id} className="flex items-center gap-3 p-3">
            <div className="flex-1 font-bold">{p.name}{!p.available && <Badge className="ml-2 bg-brasa text-white">esgotado</Badge>}</div>
            <Btn
              variant={p.available ? 'secondary' : 'success'}
              onClick={() => {
                const r = setAvailable(p.id, !p.available);
                if (!r.ok) toast.error(r.error);
              }}
            >
              {p.available ? 'Esgotar' : 'Voltou'}
            </Btn>
          </div>
        ))}
        {list.length === 0 && <p className="p-4 text-center text-[0.65rem] text-slate-500">Nenhum produto neste setor.</p>}
      </div>
    </>
  );
}

/** Cozinha de uma loja sem a tela da cozinha (KDS) no plano: o pedido sai na impressora e aqui ela marca o que acabou. */
export function SoldOutScreen() {
  const can = useTcheStore((s) => selectCan(s, 'MENU_AVAILABILITY'));
  return (
    <div className="mx-auto max-w-2xl px-3 pb-10 pt-3">
      <h1 className="text-xl font-black">Esgotados</h1>
      <p className="mb-3 text-sm text-slate-500">Marque o que acabou: o produto sai de venda no salão, no balcão e no cardápio do cliente.</p>
      {can ? <SoldOutList /> : <p className="border border-slate-300 bg-surface p-4 text-sm text-slate-700">Seu perfil não pode marcar produto como esgotado. Peça ao proprietário para liberar.</p>}
    </div>
  );
}
