# Contributing

Small, focused pull requests are welcome.

```sh
npm ci
npm run dev          # serves fixtures/demo-vault on http://localhost:8082
npm run lint         # shcallaway-lint check: format, lint, types, unused code
npx shcallaway-lint fix  # safe autofixes
npm run build        # lint plus the demo-vault smoke runs (the "tests")
```

- Lint rules, budgets and tsconfig strictness aren't yours to change. Fix the code. If a rule is wrong, say so in the PR body.
- There is no build step: the server runs TypeScript directly (`node --experimental-strip-types`), so
  use erasable syntax only (no enums, no namespaces, no parameter properties).
- This project has no unit tests. Behaviour is checked by `scripts/smoke.mjs` and `scripts/smoke-config.mjs`,
  which start the server on a copy of the demo vault (`fixtures/demo-vault`, made-up notes) and exercise
  rendering, links, search and live edits. Add a check there when you change behaviour.
- Never put real notes in the repository, in fixtures, in issues or in screenshots. Use the demo vault.
- Logs carry counts and timings only, never note paths, titles or text. Keep it that way.
- UI changes: no new frameworks or client bundles; the pages are server-rendered HTML with a small amount
  of plain JavaScript in `app/static/`.

By contributing you agree that your contribution is licensed under the MIT license of this project.
