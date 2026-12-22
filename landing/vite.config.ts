import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { conferirAntesDoBuild } from './scripts/conferirLancamento.mjs';

export default defineConfig(({ command, isSsrBuild }) => {
  // Numa hospedagem, o build de publicação para aqui enquanto a página anunciar algo que não está pronto.
  if (command === 'build') {
    const aviso = conferirAntesDoBuild();
    if (aviso && !isSsrBuild) console.warn(`\nBuild só para teste, não publique.\n${aviso}\n`);
  }
  return {
    plugins: [react()],
    base: './',
    define: {
      __ANO_BUILD__: JSON.stringify(new Date().getFullYear()),
    },
  };
});
