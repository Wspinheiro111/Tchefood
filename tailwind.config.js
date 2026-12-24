/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    // Visual "quadrado e profissional" (30/11/2026): estes tokens valem para o app todo.
    // Raios pequenos (2 a 4 px); círculos de verdade continuam em rounded-full.
    borderRadius: {
      none: '0',
      sm: '2px',
      DEFAULT: '2px',
      md: '3px',
      lg: '4px',
      xl: '4px',
      '2xl': '4px',
      '3xl': '4px',
      full: '9999px',
    },
    // Sem brilho nem sombra suave: só uma linha fina de separação onde precisa flutuar (modal, aviso).
    boxShadow: {
      sm: 'none',
      DEFAULT: 'none',
      md: 'none',
      lg: '0 1px 2px rgba(15,23,42,0.25)',
      xl: '0 1px 2px rgba(15,23,42,0.25)',
      '2xl': '0 1px 3px rgba(15,23,42,0.3)',
      inner: 'none',
      none: 'none',
    },
    backdropBlur: { none: '0', DEFAULT: '0', sm: '0', md: '0', lg: '0', xl: '0' },
    dropShadow: { DEFAULT: 'none', md: 'none', lg: 'none', xl: 'none', '2xl': 'none', none: 'none' },
    // Escala tipográfica 20% menor que a padrão do Tailwind (1rem = 16px vira 0,8rem).
    fontSize: {
      xs: ['0.6rem', { lineHeight: '0.8rem' }],
      sm: ['0.7rem', { lineHeight: '1rem' }],
      base: ['0.8rem', { lineHeight: '1.2rem' }],
      lg: ['0.9rem', { lineHeight: '1.4rem' }],
      xl: ['1rem', { lineHeight: '1.4rem' }],
      '2xl': ['1.2rem', { lineHeight: '1.6rem' }],
      '3xl': ['1.5rem', { lineHeight: '1.8rem' }],
      '4xl': ['1.8rem', { lineHeight: '2rem' }],
      '5xl': ['2.4rem', { lineHeight: '1' }],
      '6xl': ['3rem', { lineHeight: '1' }],
      '7xl': ['3.6rem', { lineHeight: '1' }],
      '8xl': ['4.8rem', { lineHeight: '1' }],
      '9xl': ['6.4rem', { lineHeight: '1' }],
    },
    // `text-base` é só o tamanho da letra. A cor `base` (branco) fica para fundo e borda: sem isto, a classe também
    // pintava o texto de branco, e campos sem cor própria (o "Motivo" do gerente) ficavam invisíveis.
    textColor: ({ theme }) => Object.fromEntries(Object.entries(theme('colors')).filter(([nome]) => nome !== 'base')),
    // Hierarquia sóbria: o mais pesado passa a ser o negrito, sem "black".
    fontWeight: { thin: '100', extralight: '200', light: '300', normal: '400', medium: '500', semibold: '600', bold: '700', extrabold: '700', black: '700' },
    extend: {
      colors: {
        base: '#ffffff', // fundo branco do sistema (tema claro)
        surface: '#f8fafc', // cartões e barras sobre o fundo branco
        brasa: '#D2232A', // vermelho oficial da marca
        verde: '#0B7A3B', // verde oficial da marca
        amarelo: '#FFCB05', // amarelo oficial da marca
        ouro: '#FFCB05', // destaque = amarelo da marca (fundo; texto de destaque usa brasa)
        stone: '#0B7A3B', // sucesso = verde da marca
        pagbank: '#eab308',
      },
      minHeight: { touch: '48px', 'touch-lg': '56px' },
      keyframes: {
        'pulse-ring': {
          '0%': { boxShadow: '0 0 0 0 rgba(210,35,42,0.6)' },
          '100%': { boxShadow: '0 0 0 6px rgba(210,35,42,0)' },
        },
        'slide-up': {
          '0%': { transform: 'translateY(100%)' },
          '100%': { transform: 'translateY(0)' },
        },
      },
      animation: {
        'pulse-ring': 'pulse-ring 1.2s ease-out infinite',
        'slide-up': 'slide-up 180ms ease-out',
      },
    },
  },
  plugins: [
    // Variante `touch:` = aparelho de toque (ponteiro grosso). Telas compactas com mouse, alvos de 48/56 px no toque.
    ({ addVariant }) => addVariant('touch', '@media (any-pointer: coarse)'),
  ],
};
