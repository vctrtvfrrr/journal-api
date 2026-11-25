# AGENTS.md

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests. Run `bun run test` for the whole suite: it also fails when no test exercises a response (operation and status) that the contract declares.

Tests call the API through the typed client from `withServer` (`test/api.ts`), which validates every response against `spec/openapi.yaml`. When a test must send a request the client cannot express, use `fetch` and pass the response to `expectContractResponse` (`test/contract.ts`). `bun run typecheck` regenerates the contract types in `src/http/contract.gen.ts`.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Agent skills

### Issue tracker

Implementation issues live in Gitea (`vctrtvfrrr/journal-api`), accessed with `curl` and `$GITEA_TOKEN`; PRD and contract issues live in `vctrtvfrrr/journal-spec`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context, split across repos: glossary, contract and cross-repo ADRs in the `spec/` submodule (`journal-spec`); API-only ADRs in `docs/adr/`. See `docs/agents/domain.md`.
