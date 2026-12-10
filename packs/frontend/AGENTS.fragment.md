## Frontend rules (React, HTML, CSS, accessibility)

These apply to every React UI change. When a rule conflicts with an existing pattern in the codebase, follow the codebase and say so in the plan.

### React components
- Follow the Rules of Hooks: call hooks only at the top level of components and custom hooks, never in conditions, loops or after an early return. Keep the hooks lint rules enabled (`eslint-plugin-react-hooks`, or `react/rules-of-hooks` in oxlint) and do not silence `exhaustive-deps`; fix the dependencies.
- Derive values during render instead of copying props into state and syncing with an effect. Use effects only to synchronize with something outside React (network, subscriptions, the DOM). Fetching belongs in a data library, a router loader or a framework feature when the project has one.
- Give list items a stable, unique `key` from the data (an id). An array index is acceptable only for static lists that are never reordered, filtered or inserted into.
- Keep components small and typed: explicit props types, no `any`, no spreading unknown props onto DOM elements.
- Do not mutate props or state. Create new objects and arrays.
- Prefer composition and `children` over prop-drilling flags; reach for context sparingly.

### HTML semantics
- Use the element that matches the meaning: `<button>` for actions, `<a href>` for navigation, `<nav>`, `<main>`, `<header>`, `<footer>`, `<section>` with a heading, `<ul>`/`<ol>` for lists, `<table>` for tabular data. Never `onClick` on a `<div>` or `<span>`.
- One `<h1>` per page and headings in order (do not skip levels for styling).
- Every form control has a visible `<label>` associated with it (`htmlFor`/`id`, or wrapping). Placeholder text is not a label. Use the right `type`, `autocomplete` and `inputmode`.
- Set `lang` on the document and a unique `<title>` per page or route.

### CSS
- Follow the project's styling approach (utility classes, CSS modules, or plain CSS) and do not introduce a second one.
- Use design tokens (CSS custom properties or the framework theme) for color, spacing, type and radius. No new hard-coded hex values or magic pixel numbers when a token exists.
- Avoid `!important` and deep selector nesting. Fix specificity at the source instead. Never remove focus outlines without a replacement.
- Use relative units (`rem`, `em`, `%`, `clamp()`) for type and spacing so browser zoom and text-size settings work. Build layout with flexbox, grid and `gap`, and make it responsive mobile first.
- Respect `prefers-reduced-motion` for non-essential animation.

### Accessibility (WCAG 2.2 level AA)
- Everything operable with a mouse is operable with the keyboard, in a logical tab order, with no keyboard traps. Never use a positive `tabIndex`.
- Keep a visible focus indicator (`:focus-visible`). Focused elements must not be hidden behind sticky headers or banners (2.4.11).
- Text contrast is at least 4.5:1 (3:1 for large text), and UI component boundaries and focus rings at least 3:1 against adjacent colors. Do not convey information by color alone.
- Pointer targets are at least 24x24 CSS px, or have enough spacing (2.5.8). Any drag interaction needs a single-pointer alternative (2.5.7).
- Every informative `<img>` has meaningful `alt`; decorative images use `alt=""`. Icon-only buttons and links have an accessible name (`aria-label` or visually hidden text).
- Use ARIA only when native HTML cannot express it: no ARIA is better than bad ARIA, and a native element beats `role` on a `div`. Do not add `role`/`aria-*` that repeats the native semantics.
- Move focus on route changes and when opening or closing dialogs and menus (prefer `<dialog>`). Announce async status and form errors (`role="status"`, `aria-live`) and tie error text to its field (`aria-describedby`, `aria-invalid`).
- Authentication must not depend on solving a puzzle or recalling a secret with no alternative: allow password managers and paste (3.3.8).
- Keep the accessibility lint rules enabled: `eslint-plugin-jsx-a11y` for ESLint, or the `jsx-a11y` plugin for oxlint (`plugins` in `.oxlintrc.json`). If the project has neither, suggest adding one in the plan; do not install it unasked. Linting catches only a fraction of issues, so check keyboard and focus behavior by reasoning about it or testing it.

### Security
- Do not use `dangerouslySetInnerHTML` (or `innerHTML`) with data that is not fully trusted. If you must render HTML, sanitize it with a maintained sanitizer (DOMPurify) at the point of use and say why in the plan. Prefer rendering structured data as React elements.
- Never put secrets in client-side code or in variables with a public prefix (`VITE_`, `REACT_APP_`, `NEXT_PUBLIC_`, `PUBLIC_`): everything with those prefixes ships to the browser.
- Do not build `href`/`src` from user input without validating the scheme (`javascript:` URLs). Add `rel="noopener noreferrer"` to `target="_blank"` links to untrusted sites.
- Do not store tokens in `localStorage` when an `HttpOnly` cookie is available.

Sources: React docs, Rules of Hooks (https://react.dev/reference/rules/rules-of-hooks), You Might Not Need an Effect (https://react.dev/learn/you-might-not-need-an-effect), rules of keys (https://react.dev/learn/rendering-lists#rules-of-keys), `dangerouslySetInnerHTML` (https://react.dev/reference/react-dom/components/common#dangerously-setting-the-inner-html); WCAG 2.2 (https://www.w3.org/TR/WCAG22/); first rule of ARIA (https://www.w3.org/TR/using-aria/#rule1); Vite env variables (https://vite.dev/guide/env-and-mode).
