### Tailwind CSS v4

- Tailwind is loaded with `@import "tailwindcss";` in the CSS entry file, not `@tailwind base/components/utilities`. It is wired in with the `@tailwindcss/vite` plugin (Vite) or `@tailwindcss/postcss` (PostCSS, including Next.js). Do not add `autoprefixer` or `postcss-import`; v4 handles both.
- Configuration is CSS-first: put design tokens in an `@theme { ... }` block (for example `--color-brand-500`, `--font-display`, `--breakpoint-3xl`), which generates both the utilities and CSS variables. A `tailwind.config.js` is only picked up when loaded with `@config`; do not create one for new tokens.
- Add custom utilities with `@utility name { ... }` and custom variants with `@custom-variant`, not `@layer utilities` or JavaScript plugins. Use `@reference` to use theme values inside CSS modules or component `<style>` blocks.
- Use the v4 names: `shadow-xs`/`shadow-sm` (not `shadow-sm`/`shadow`), `rounded-xs`/`rounded-sm`, `blur-xs`/`blur-sm`, `outline-hidden` (not `outline-none`, which now really removes the outline), `ring-3` (bare `ring` is 1px), `bg-black/50` (the `bg-opacity-*` family is removed), `shrink-*`/`grow-*`.
- The important modifier goes at the end: `bg-red-500!`, not `!bg-red-500`. Prefer fixing the cascade over `!`.
- Borders and rings default to `currentColor`, so name a color (`border border-gray-200`). Buttons keep the browser's default cursor; add `cursor-pointer` only where the design needs it.
- Prefer `flex`/`grid` with `gap-*` over `space-x-*`/`space-y-*` and `divide-*`, whose selectors changed in v4.

Source: Tailwind CSS v4 upgrade guide (https://tailwindcss.com/docs/upgrade-guide) and Vite installation (https://tailwindcss.com/docs/installation/using-vite).
