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

## Endpoints

| Method   | Path         | Result                                                                                                     |
| -------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET`    | `/tasks`     | Lists the active tasks by priority, newest first.                                                          |
| `POST`   | `/tasks`     | Creates a task with a server-generated UUIDv7. Returns 201 and `Location`.                                 |
| `GET`    | `/tasks/:id` | Returns the task.                                                                                          |
| `PUT`    | `/tasks/:id` | Creates the task with the client UUID (201) or replaces it (200). Omitted fields return to their defaults. |
| `PATCH`  | `/tasks/:id` | Changes only the fields in the body.                                                                       |
| `DELETE` | `/tasks/:id` | Soft-deletes the task. Returns 204.                                                                        |

Request bodies must use `Content-Type: application/json`. The writable fields are `title`, `description`, `status` (`todo`, `doing`, `done`), and `priority` (1 to 5). A `null` field is ignored. An empty `description` clears it. Errors use RFC 9457 problem details (`application/problem+json`).

The OpenAPI 3.1 description of these endpoints is in [`openapi.yaml`](openapi.yaml).

## Run the integration tests

Start the local PostgreSQL service and set `DATABASE_URL` as shown above. Then run `bun test`.

Before the tests start, the preload script recreates the `journal_test` database on the same server and applies the migrations. Each test rolls back its transaction.
