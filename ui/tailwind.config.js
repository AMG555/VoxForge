/** @type {import('tailwindcss').Config} */
import animate from 'tailwindcss-animate';

export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // Structural tokens — resolve to CSS vars in index.css.
        // `rgb(var(--x-rgb) / <alpha-value>)` so /opacity modifiers work.
        app: 'rgb(var(--vf-app-rgb) / <alpha-value>)',
        surface: 'rgb(var(--vf-surface-rgb) / <alpha-value>)',
        'surface-2': 'rgb(var(--vf-surface-2-rgb) / <alpha-value>)',
        well: 'rgb(var(--vf-well-rgb) / <alpha-value>)',
        elevated: 'rgb(var(--vf-elevated-rgb) / <alpha-value>)',
        raised: 'rgb(var(--vf-raised-rgb) / <alpha-value>)',
        line: {
          DEFAULT: 'rgb(var(--vf-line-rgb) / <alpha-value>)',
          strong: 'rgb(var(--vf-line-strong-rgb) / <alpha-value>)',
        },
        ink: {
          1000: 'rgb(var(--vf-ink-1000-rgb) / <alpha-value>)',
          900: 'rgb(var(--vf-ink-900-rgb) / <alpha-value>)',
        },
        content: {
          DEFAULT: 'rgb(var(--vf-text-rgb) / <alpha-value>)',
          secondary: 'rgb(var(--vf-text-secondary-rgb) / <alpha-value>)',
          muted: 'rgb(var(--vf-text-muted-rgb) / <alpha-value>)',
        },
        // Brand + functional (do not collide with Tailwind's default scales)
        brand: {
          DEFAULT: 'rgb(var(--vf-amber-rgb) / <alpha-value>)',
          strong: 'rgb(var(--vf-amber-strong-rgb) / <alpha-value>)',
        },
        info: 'rgb(var(--vf-cyan-rgb) / <alpha-value>)',
        success: 'rgb(var(--vf-emerald-rgb) / <alpha-value>)',
        danger: 'rgb(var(--vf-rose-rgb) / <alpha-value>)',
        caution: 'rgb(var(--vf-warn-rgb) / <alpha-value>)',
      },
      fontFamily: {
        sans: ['Inter Variable', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono Variable', 'JetBrains Mono', 'ui-monospace', 'monospace'],
      },
      fontSize: {
        '2xs': ['11px', '16px'],
        xs: ['12.5px', '18px'],
        sm: ['13.5px', '20px'],
        base: ['15px', '22px'],
        lg: ['17px', '24px'],
        xl: ['20px', '28px'],
        '2xl': ['24px', '32px'],
        '3xl': ['30px', '36px'],
      },
      boxShadow: {
        elev1: '0 1px 2px rgba(0,0,0,0.4), 0 1px 1px rgba(0,0,0,0.3)',
        elev2: '0 12px 32px -8px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4)',
      },
    },
  },
  plugins: [animate],
};
