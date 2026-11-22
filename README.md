# Journal API

## Run locally

```bash
bun install
docker compose -f compose.dev.yml up -d --wait
export DATABASE_URL=postgres://journal:journal@localhost:5432/journal
bun run db:migrate
bun run dev
```

Get the task list with `curl http://localhost:3000/tasks`.

## Run the integration tests

Start the local PostgreSQL service and set `DATABASE_URL` as shown above. Apply the migrations with `bun run db:migrate`.

Run `bun test` with an empty `tasks` table. Each test rolls back its transaction.
