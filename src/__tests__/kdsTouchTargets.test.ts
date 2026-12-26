// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import postcss from 'postcss';
import tailwind from 'tailwindcss';

/**
 * KDS compacto com mouse, mas com alvos de toque de 48/56 px em aparelho de toque
 * (ponteiro grosso). Auditoria PR #79 r2, P2-79-02.
 */
// A lista de esgotados do KDS também é a tela da cozinha nos planos sem KDS (SoldOutScreen).
const src = ['KdsScreen', 'SoldOutScreen'].map((f) => readFileSync(`src/screens/${f}.tsx`, 'utf8')).join('\n');
const require_ = createRequire(import.meta.url);

describe('KDS: alvos de toque', () => {
  it('todo controle compacto (min-h-[36px] ou [40px]) tem a versão de toque de 48/56 px', () => {
    const tokens = src.match(/min-h-\[(?:36|40)px\](?: touch:min-h-touch(?:-lg)?)?/g) ?? [];
    expect(tokens.length).toBe(5);
    for (const t of tokens) {
      if (t.startsWith('min-h-[36px]')) expect(t).toMatch(/ touch:min-h-touch$/);
      else expect(t).toMatch(/ touch:min-h-touch-lg$/);
    }
    // Nenhum controle volta ao tamanho antigo sem a variante.
    expect(src).not.toMatch(/min-h-\[(?:36|40)px\](?! touch:)/);
  });

  it('a variante touch: vira @media (any-pointer: coarse) e resolve para 48 px e 56 px', async () => {
    const config = require_('../../tailwind.config.js');
    const cfg = { ...(config.default ?? config), content: [{ raw: 'touch:min-h-touch touch:min-h-touch-lg min-h-[36px]', extension: 'html' }] };
    const out = await postcss([tailwind(cfg)]).process('@tailwind utilities;', { from: undefined });
    const css = out.css.replace(/\s+/g, ' ');
    const bloco = css.match(/@media \(any-pointer: coarse\) \{(.*)\}\s*$/)?.[1] ?? '';
    expect(bloco).toContain('.touch\\:min-h-touch { min-height: 48px }');
    expect(bloco).toContain('.touch\\:min-h-touch-lg { min-height: 56px }');
    expect(css).toContain('min-height: 36px');
  });
});
