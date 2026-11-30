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
  // Edição do nome que a pessoa digitou. Só conta como edição PENDENTE enquanto difere do nome que estava no cadastro
  // quando ela começou (`base`), com a mesma normalização do salvamento (trim). Edição desfeita (voltou ao nome de
  // partida) deixa de contar: se o cadastro mudar por fora, o campo acompanha, sem aviso e sem habilitar Salvar.
  const [typed, setTyped] = useState<{ text: string; base: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // P2-05: a edição ENCERRA quando o cadastro já se mexeu (base diferente do nome atual) e o texto digitado
  // convergiu com a base (desfeita) ou com o nome atual (alguém salvou o mesmo nome). Encerra de verdade (estado
  // zerado), senão ela reaparece num sync posterior e uma edição nova herda a base velha.
  const dead = (t: { text: string; base: string }) =>
    t.base !== terminal.name && (t.text.trim() === t.base || t.text.trim() === terminal.name);
  if (typed && dead(typed)) setTyped(null);
  const edit = typed && !dead(typed) ? typed : null;
  const name = edit?.text ?? terminal.name;
  const changed = edit !== null && name.trim() !== terminal.name;
  const concurrent = changed && edit.base !== terminal.name;
  const failed = (message: string) => setError(message);
  // Salvar o nome e ligar/desligar são operações separadas: só o salvamento do nome encerra a edição do nome.
  const saveName = () => {
    const r = save({ id: terminal.id, name, serial_number: terminal.serial_number, active: terminal.online });
    if (!r.ok) return failed(r.error);
    setError(null);
    setTyped(null);
    toast.success(`${r.data.name}: salva.`);
  };
  const setActive = (active: boolean) => {
    // Usa o nome do cadastro: a edição pendente continua no campo, para a pessoa salvar (ou não) depois.
    const r = save({ id: terminal.id, name: terminal.name, serial_number: terminal.serial_number, active });
    if (!r.ok) return failed(r.error);
    setError(null);
    toast.success(active ? `${r.data.name}: ativa no caixa.` : `${r.data.name}: desativada no caixa.`);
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
          <Field label="Nome no caixa"><TextInput value={name} maxLength={50} onChange={(e) => setTyped({ text: e.target.value, base: edit?.base ?? terminal.name })} /></Field>
          <Btn variant="secondary" disabled={!changed} onClick={saveName}>Salvar nome</Btn>
          {concurrent && <p role="alert" className="text-sm font-semibold text-brasa sm:col-span-2" data-testid="stone-name-conflict">O nome foi alterado em outro aparelho para "{terminal.name}". Salvar troca esse nome pelo que você digitou.</p>}
          <div className="sm:col-span-2"><Toggle checked={terminal.online} label="Ativa no caixa" disabled={!terminal.online && !STONE_CLOUD_DRIVER_READY} onChange={setActive} /></div>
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
