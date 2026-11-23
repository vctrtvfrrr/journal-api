# Journal API

## Run locally

```bash
bun install
docker compose -f compose.dev.yml up -d --wait
export DATABASE_URL=postgres://journal:journal@localhost:5432/journal
bun run dev
```

Both `bun run dev` and `bun run start` run migrations before the HTTP server starts. If a migration fails, the application exits with an error.

Get the task list with `curl http://localhost:3000/tasks` and the notebooks with `curl http://localhost:3000/notebooks`. Get the note timeline of one notebook with `curl -i "http://localhost:3000/notes?notebook=<notebook UUID>"`.

## Endpoints

| Method   | Path         | Result                                                                                                     |
| -------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET`    | `/tasks`     | Lists the active tasks by priority, newest first.                                                          |
| `POST`   | `/tasks`     | Creates a task with a server-generated UUIDv7. Returns 201 and `Location`.                                 |
| `GET`    | `/tasks/:id` | Returns the task.                                                                                          |
| `PUT`    | `/tasks/:id` | Creates the task with the client UUID (201) or replaces it (200). Omitted fields return to their defaults. |
| `PATCH`  | `/tasks/:id` | Changes only the fields in the body.                                                                       |
| `DELETE` | `/tasks/:id` | Soft-deletes the task. Returns 204.                                                                        |

Request bodies must use `Content-Type: application/json`. The writable task fields are `title`, `description`, `status` (`todo`, `doing`, `done`), and `priority` (1 to 5). A `null` field is ignored. An empty `description` clears it. Errors use RFC 9457 problem details (`application/problem+json`).

| Method   | Path             | Result                                                                         |
| -------- | ---------------- | ------------------------------------------------------------------------------ |
| `GET`    | `/notebooks`     | Lists the active notebooks in creation order.                                  |
| `POST`   | `/notebooks`     | Creates a notebook with a server-generated UUIDv7. Returns 201 and `Location`. |
| `GET`    | `/notebooks/:id` | Returns the notebook.                                                          |
| `PUT`    | `/notebooks/:id` | Creates the notebook with the client UUID (201) or renames it (200).           |
| `PATCH`  | `/notebooks/:id` | Changes only the fields in the body.                                           |
| `DELETE` | `/notebooks/:id` | Archives the notebook, even when it has notes. Returns 204.                    |

A notebook has one writable field: `name` (1 to 20 characters after trimming). The name is unique among active notebooks, ignoring case, so a duplicate returns 409. Archiving keeps the notebook's notes unchanged and reachable through `/notes/:id`.

| Method   | Path         | Result                                                                                                           |
| -------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/notes`     | Lists the notes of one notebook as a timeline, newest first, 50 per page. The next page is in the `Link` header. |
| `POST`   | `/notes`     | Creates a note with a server-generated UUIDv7. Returns 201 and `Location`.                                       |
| `GET`    | `/notes/:id` | Returns the note.                                                                                                |
| `PUT`    | `/notes/:id` | Creates the note with the client UUID (201) or replaces it (200).                                                |
| `PATCH`  | `/notes/:id` | Changes only the fields in the body.                                                                             |
| `DELETE` | `/notes/:id` | Soft-deletes the note. Returns 204.                                                                              |

A note has three writable fields, and all are required on `POST` and `PUT`: `notebook_id` (an active notebook), `content` (Markdown, 1 to 10,000 characters after trimming) and `date`. The `date` is a local wall-clock moment without a time zone, written as a reduced-precision ISO 8601 string: `2025`, `2025-07`, `2025-07-18`, `2025-07-18T15` (approximate hour), or `2025-07-18T15:35` (exact minute). The format sets the precision. A date must not start after the current time in the server time zone (`TZ`).

`GET /notes` requires the `notebook` query parameter. A missing or malformed value returns 400, and an unknown or archived notebook returns 404. The timeline orders notes by the start of their period, so a coarse note comes at the start of its period: `2026-08-04`, `2026-08`, `2026-05-10T10:30`, `2026-05`, `2026`.

The OpenAPI 3.1 description of these endpoints is in [`openapi.yaml`](openapi.yaml).

## Run the integration tests

Start the local PostgreSQL service and set `DATABASE_URL` as shown above. Then run `bun test`.

Before the tests start, the preload script recreates the `journal_test` database on the same server and applies the migrations. Each test rolls back its transaction.
