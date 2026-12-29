// @vitest-environment node
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import postcss from 'postcss';
import tailwind from 'tailwindcss';

const require_ = createRequire(import.meta.url);

/** A cor `base` (branco) tem o mesmo nome do tamanho `text-base`: campos sem cor própria saíam em branco no branco. */
it('text-base muda só o tamanho da letra; as outras cores e o fundo branco continuam', async () => {
  const config = require_('../../tailwind.config.js');
  const cfg = { ...(config.default ?? config), content: [{ raw: 'text-base bg-base text-brasa text-slate-700', extension: 'html' }] };
  const css = (await postcss([tailwind(cfg)]).process('@tailwind utilities;', { from: undefined })).css.replace(/\s+/g, ' ');
  expect(css.match(/\.text-base \{[^}]*\}/g)).toEqual(['.text-base { font-size: 0.8rem; line-height: 1.2rem }']);
  expect(css).toMatch(/\.bg-base \{[^}]*background-color: rgb\(255 255 255/);
  expect(css).toMatch(/\.text-brasa \{[^}]*color: rgb\(210 35 42/);
  expect(css).toMatch(/\.text-slate-700 \{[^}]*color: rgb\(51 65 85/);
});
