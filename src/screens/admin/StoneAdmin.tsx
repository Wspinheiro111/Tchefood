/**
 * Cadastro das maquininhas Stone que cobram pela nuvem (Stone Connect via Pagar.me). Só cadastro: número de série da
 * etiqueta, nome no caixa e ativar/desativar. A cobrança em si vem em outro PR (driver); nada aqui mexe com dinheiro.
 */
import { useState } from 'react';
import { CloudOff, CreditCard } from 'lucide-react';
import { Btn, toast } from '../../components/ui';
import { selectCan, useTcheStore } from '../../store/useTcheStore';
import { STONE_ACTIVATION_BLOCKED, STONE_CLOUD_DRIVER_READY } from '../../lib/payments/stoneTerminals';
import type { PosTerminal } from '../../types';
import { Field, FormError, Panel, TextInput, Toggle } from './fields';

export function StoneAdmin() {
  const cloud = useTcheStore((s) => s.cloud);
  const terminals = useTcheStore((s) => s.terminals);
  const canEdit = useTcheStore((s) => selectCan(s, 'STORE_SETTINGS'));
  const stones = terminals.filter((t) => t.acquirer === 'STONE');

  if (!cloud) {
    return (
      <Panel title={<span className="flex items-center gap-2"><CloudOff className="h-4 w-4" /> Stone pela nuvem</span>}>
        <p className="text-sm text-slate-600">A Stone pela nuvem cobra pelo servidor. Conecte este aparelho à nuvem da loja na aba <b>Nuvem</b> e volte aqui para cadastrar a maquininha.</p>
      </Panel>
    );
  }

  return (
    <div className="space-y-3">
      <Panel title={<span className="flex items-center gap-2"><CreditCard className="h-4 w-4" /> Stone pela nuvem</span>}>
        <p className="mb-3 text-sm text-slate-600">Cadastre o número de série que vem na etiqueta da maquininha Stone. Maquininha desativada não aparece no caixa.</p>
        {!STONE_CLOUD_DRIVER_READY && <p role="note" className="mb-3 rounded-xl border border-ouro bg-ouro/10 p-3 text-sm font-semibold text-brasa">{STONE_ACTIVATION_BLOCKED}</p>}
        {stones.length === 0 ? (
          <p className="text-sm text-slate-500">Nenhuma maquininha Stone cadastrada nesta loja.</p>
        ) : (
          <ul className="space-y-2">{stones.map((t) => <StoneRow key={t.id} terminal={t} canEdit={canEdit} />)}</ul>
        )}
      </Panel>
      {canEdit ? <NewStoneForm /> : <p className="text-sm text-slate-500">Só quem tem acesso a Loja cadastra a maquininha.</p>}
    </div>
  );
}

function StoneRow({ terminal, canEdit }: { terminal: PosTerminal; canEdit: boolean }) {
  const save = useTcheStore((s) => s.saveStoneTerminal);
  // Edição em andamento: null = o campo mostra sempre o nome atual do cadastro (acompanha o que outro aparelho mudou).
  // `base` é o nome que estava no cadastro quando a pessoa começou a digitar (para avisar de alteração concorrente).
  const [edit, setEdit] = useState<{ text: string; base: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = edit?.text ?? terminal.name;
  const concurrent = edit !== null && edit.base !== terminal.name;
  const apply = (draft: { name: string; active: boolean }) => {
    const r = save({ id: terminal.id, name: draft.name, serial_number: terminal.serial_number, active: draft.active });
    if (!r.ok) return setError(r.error);
    setError(null);
    setEdit(null);
    toast.success(draft.active ? `${r.data.name}: salva.` : `${r.data.name}: desativada no caixa.`);
  };
  return (
    <li className={`rounded-xl border-2 p-3 ${terminal.online ? 'border-verde bg-verde/10' : 'border-slate-300 bg-base'}`} data-testid={`stone-${terminal.serial_number}`}>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <span className="font-bold text-slate-900">{terminal.name}</span>
        <span className="text-xs font-black uppercase">{terminal.online ? 'Ativa' : 'Desativada'}</span>
      </div>
      <div className="mb-1 break-all font-mono text-xs text-slate-600">{terminal.serial_number}</div>
      {canEdit && (
        <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Nome no caixa"><TextInput value={name} maxLength={50} onChange={(e) => setEdit({ text: e.target.value, base: edit?.base ?? terminal.name })} /></Field>
          <Btn variant="secondary" disabled={edit === null || name.trim() === terminal.name} onClick={() => apply({ name, active: terminal.online })}>Salvar nome</Btn>
          {concurrent && <p role="alert" className="text-sm font-semibold text-brasa sm:col-span-2" data-testid="stone-name-conflict">O nome foi alterado em outro aparelho para "{terminal.name}". Salvar troca esse nome pelo que você digitou.</p>}
          <div className="sm:col-span-2"><Toggle checked={terminal.online} label="Ativa no caixa" disabled={!terminal.online && !STONE_CLOUD_DRIVER_READY} onChange={(v) => apply({ name: terminal.name, active: v })} /></div>
        </div>
      )}
      <FormError error={error} />
    </li>
  );
}

function NewStoneForm() {
  const save = useTcheStore((s) => s.saveStoneTerminal);
  const [name, setName] = useState('Stone Caixa');
  const [serial, setSerial] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    // Entra desativada: a pessoa liga depois de conferir. Cadastro não cobra nada.
    const r = save({ name, serial_number: serial, active: false });
    if (!r.ok) return setError(r.error);
    setError(null);
    setSerial('');
    toast.success(`${r.data.name} cadastrada, ainda desativada. Ative quando for usar no caixa.`);
  };
  return (
    <Panel title="Cadastrar maquininha Stone">
      <FormError error={error} />
      <div className="grid gap-x-3 sm:grid-cols-2">
        <Field label="Nome no caixa" hint="Ex.: Stone Caixa, Stone Salão"><TextInput value={name} maxLength={50} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Número de série" hint="Está na etiqueta da maquininha">
          <TextInput value={serial} placeholder="Ex.: 1234567890" maxLength={60} autoCapitalize="characters" onChange={(e) => setSerial(e.target.value)} />
        </Field>
      </div>
      <Btn block onClick={submit}>Cadastrar maquininha</Btn>
    </Panel>
  );
}
