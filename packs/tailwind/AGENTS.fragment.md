## Tailwind CSS conventions

This project uses Tailwind CSS. Check the installed major version (`tailwindcss` in `package.json`) before writing config or using a utility you are unsure about; v3 and v4 differ (see the version-specific section below if present).

- Style with utility classes from the project's theme. Use the configured colors, spacing, fonts and breakpoints; extend the theme to add a token instead of writing a one-off value.
- Avoid arbitrary values (`w-[413px]`, `text-[#1a2b3c]`, `mt-[13px]`) when a theme value exists or the value should become one. A rare one-off is fine; repeated ones belong in the theme.
- Write complete class names in the source. Tailwind finds classes by scanning files as plain text, so `` `text-${color}-500` `` generates nothing. Map props to full class strings (`{ red: 'text-red-500' }`) or use data attributes and variants.
- Merge conditional classes with the helper the project already uses (`clsx`, `cn`, `tailwind-merge`) rather than string concatenation.
- Extract repetition into a component, not into `@apply`. Do not build a layer of semantic CSS classes on top of Tailwind.
- Mobile first: unprefixed utilities are the base, `sm:`/`md:`/`lg:` add on larger screens. Use `dark:`, `motion-reduce:` and `focus-visible:` variants rather than separate CSS.
- Keep accessibility utilities in place: do not remove focus indicators (`outline-none`/`outline-hidden`) without adding a visible `focus-visible:` replacement, and check text contrast for any color pair you introduce.
- If `prettier-plugin-tailwindcss` is configured, let Prettier order the classes; do not hand-sort them. Do not add the plugin unasked.
- Do not hand-edit generated CSS. Edit the source CSS entry file or the theme.

Sources: Tailwind docs on detecting classes in source files (https://tailwindcss.com/docs/detecting-classes-in-source-files), functions and directives (https://tailwindcss.com/docs/functions-and-directives), `prettier-plugin-tailwindcss` (https://github.com/tailwindlabs/prettier-plugin-tailwindcss).
