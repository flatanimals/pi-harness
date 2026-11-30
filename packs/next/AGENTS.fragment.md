
## Next.js / React conventions

### File organization
- App Router: `app/` for routes, layouts, pages
- Pages Router: `pages/` for routes (if used)
- Components: `components/` for reusable UI
- Utilities: `lib/` or `utils/` for shared logic

### Code style
- Use TypeScript strict mode
- Prefer Server Components by default; add `'use client'` only when needed
- Use `next/image` for images, `next/link` for navigation
- Run `npm run lint` before committing

### Testing
- Unit tests: `*.test.tsx` / `*.spec.tsx`
- E2E tests: Playwright in `e2e/` or `tests/`
- Never skip or weaken tests to make them pass

### State management
- Server state: React Query, SWR, or server actions
- Client state: React hooks or Zustand
- Avoid prop drilling; use context sparingly

### Protected files
- Do not modify `next.config.*` without approval
- Do not edit migration files directly (use ORM tools)
