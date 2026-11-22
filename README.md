# Journal API

## Run locally

```bash
bun install
docker compose -f compose.dev.yml up -d --wait
export DATABASE_URL=postgres://journal:journal@localhost:5432/journal
bun run dev
```

Both `bun run dev` and `bun run start` run migrations before the HTTP server starts. If a migration fails, the application exits with an error.

Get the task list with `curl http://localhost:3000/tasks`.

## Run the integration tests

Start the local PostgreSQL service and set `DATABASE_URL` as shown above. Apply the migrations with `bun run db:migrate`.

Run `bun test` with an empty `tasks` table. Each test rolls back its transaction.
