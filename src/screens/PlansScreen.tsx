/** Retaguarda · "Conheça os outros planos": o que cada plano acima acrescenta. Sem preço: quem informa é a W9. */
import { MessageCircle } from 'lucide-react';
import { useTcheStore } from '../store/useTcheStore';
import { MODULES, PLANS } from '../lib/plans/modules';
import { offersFor } from '../lib/plans/backofficeTabs';

/** WhatsApp comercial da W9 (o mesmo da página de vendas). */
const SALES_WHATSAPP = '5555996538255';

export function PlansScreen() {
  const s = useTcheStore();
  const offers = offersFor(s);
  const current = s.storePlan?.tenant_id === s.tenant.id ? s.storePlan.plan_name : PLANS.find((p) => p.id === s.demoPlan)?.name ?? null;
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        {current ? <>Sua loja usa o plano <b>{current}</b>. </> : null}
        Mudar de plano não apaga nada: as funções novas aparecem sozinhas em todos os aparelhos.
      </p>
      {offers.map(({ plan, adds }, i) => (
        <section key={plan.id} className="rounded-xl border border-slate-200 bg-base p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-lg font-black">{plan.name}</h3>
            <a
              href={`https://wa.me/${SALES_WHATSAPP}?text=${encodeURIComponent(`Olá! Uso o Tchê Food e quero conhecer o plano ${plan.name}.`)}`}
              target="_blank"
              rel="noreferrer"
              className="flex min-h-touch items-center gap-2 rounded-xl bg-verde px-4 font-bold text-white"
            >
              <MessageCircle className="h-5 w-5" aria-hidden /> Falar com a W9
            </a>
          </div>
          {i > 0 && <p className="mb-2 text-sm text-slate-500">Tudo do {offers[i - 1]!.plan.name}, mais:</p>}
          <ul className="grid gap-3 md:grid-cols-2">
            {adds.map((m) => (
              <li key={m} className="border-l-2 border-slate-200 pl-3 text-sm">
                <div className="font-bold">{MODULES[m].label}</div>
                <div className="text-slate-600">{MODULES[m].about}</div>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {offers.length === 0 && <p className="rounded-xl border border-slate-200 p-6 text-center text-slate-500">Nenhum outro plano à venda no momento.</p>}
    </div>
  );
}
