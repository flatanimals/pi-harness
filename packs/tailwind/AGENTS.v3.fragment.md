### Tailwind CSS v3

- Tailwind is loaded with `@tailwind base; @tailwind components; @tailwind utilities;` in the CSS entry file and runs as a PostCSS plugin (`tailwindcss` and `autoprefixer` in `postcss.config.*`). Do not switch to v4 syntax (`@import "tailwindcss"`, `@theme`, `@utility`) in a v3 project; it will not work.
- Configuration lives in `tailwind.config.*`. Add tokens under `theme.extend` (so the defaults stay), and keep the `content` globs covering every file that contains class names. A new directory with components must be added to `content` or its classes will not be generated.
- Add reusable styles with `@layer components { ... }` and custom utilities with `@layer utilities { ... }`, or with a plugin. Keep them rare.
- Use v3 names: `shadow`/`shadow-sm`, `rounded`, `outline-none`, `ring` (3px), and `bg-opacity-*` is deprecated in favor of `bg-black/50`. The important modifier is a leading `!` (`!bg-red-500`), and `important` in the config is a global switch to avoid.
- Dark mode follows the `darkMode` setting in the config (`media` or `class`/`selector`); check it before using `dark:`.
- When asked to upgrade to v4, use the official tool (`npx @tailwindcss/upgrade`) on a branch and review the diff; do not hand-convert.

Source: Tailwind CSS v3 docs (https://v3.tailwindcss.com/docs/configuration) and the v4 upgrade guide (https://tailwindcss.com/docs/upgrade-guide).
