# Journal API

## Run locally

```bash
git submodule update --init
bun install
docker compose -f compose.dev.yml up -d --wait
export DATABASE_URL=postgres://journal:journal@localhost:5432/journal
bun run --silent hash-password >> .env
bun run dev
```

The server refuses to start without `MASTER_PASSWORD_HASH`, the argon2id hash of the master password. `bun run hash-password` asks for the password without echoing it and prints the line for `.env`, with each `$` escaped as `\$`, because Bun expands `$` in `.env` values, even inside quotes. In Docker Compose, escape each `$` as `$$` instead.

Both `bun run dev` and `bun run start` run migrations before the HTTP server starts. If a migration fails, the application exits with an error.

Log in to get a device token, then send it in the `Authorization` header:

```bash
curl -X POST http://localhost:3000/devices -H "content-type: application/json" -d '{"password": "<master password>", "name": "Terminal"}'
```

Get the task list with `curl -H "authorization: Bearer <token>" http://localhost:3000/tasks` and the notebooks with `curl -H "authorization: Bearer <token>" http://localhost:3000/notebooks`. Get the note timeline of one notebook with `curl -i -H "authorization: Bearer <token>" "http://localhost:3000/notes?notebook=<notebook UUID>"`.

## Authentication

Every endpoint except `POST /devices` requires the token of a device. Native clients send it as `Authorization: Bearer <token>`. Browser clients log in with `"token_delivery": "cookie"` and get the token in the `__Host-journal_token` cookie (`HttpOnly; Secure; SameSite=Strict`), which the browser then sends. A request with an `Authorization` header is authenticated by that header, and the cookie is ignored. A missing, unknown or revoked token returns 401 with a `WWW-Authenticate` header, also on unknown paths.

| Method   | Path               | Result                                                                                                                                         |
| -------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/devices`         | Logs a device in with `password`, `name` and optional `token_delivery` (`body` or `cookie`). Returns 201, `Location` and the token, only here. |
| `GET`    | `/devices`         | Lists the logged-in devices in login order. `current` marks the calling device.                                                                |
| `GET`    | `/devices/current` | Returns the calling device. With the cookie, sets it again with a full `Max-Age`.                                                              |
| `DELETE` | `/devices/current` | Logs the calling device out and expires the cookie. Returns 204.                                                                               |
| `DELETE` | `/devices/:id`     | Revokes the device. Its token stops working at once. Returns 204, and expires the cookie when it is the calling device.                        |

The `name` is 1 to 50 characters after trimming, and duplicates are allowed. Tokens do not expire. The server stores only their SHA-256 hash, and `last_used_at` has a resolution of one minute. After 5 wrong passwords in 15 minutes, the client IP gets 429 with `Retry-After`, even with the right password. The client IP is the `CF-Connecting-IP` header when present, which Cloudflare sets, and otherwise the last `X-Forwarded-For` entry, which the reverse proxy (Traefik) sets. Publish the API port only to Traefik, and let Traefik admit only Cloudflare (`cf-only@file`): a client that reaches the API another way can forge either header and bypass the limit. Without Cloudflare in front, the proxy must remove `CF-Connecting-IP`. The limit lives in memory, so it assumes a single API instance and resets on restart. Changing the master password does not revoke the devices.

### Browser clients

A `POST`, `PUT`, `PATCH` or `DELETE` authenticated by the cookie, and a login with `"token_delivery": "cookie"`, must come from a trusted origin: `Sec-Fetch-Site` must be `same-origin`, or `same-site` with an `Origin` in `TRUSTED_ORIGINS`. Anything else gets 403. Bearer requests skip this check. `TRUSTED_ORIGINS` is a comma-separated list of exact origins, such as `https://journal.example.com,https://app.example.com`. The same list decides which origins get CORS responses with credentials. Without it, only same-origin browser clients work. The server refuses to start when an entry is not an origin: no path, no trailing slash.

The cookie needs HTTPS and a web client on the same registrable domain as the API: the same host or a sibling subdomain. The reverse proxy must terminate TLS and pass the `Origin` and `Sec-Fetch-Site` headers through unchanged.

## Endpoints

| Method   | Path            | Result                                                                        |
| -------- | --------------- | ----------------------------------------------------------------------------- |
| `GET`    | `/projects`     | Lists projects that are not deleted, the Inbox included.                      |
| `POST`   | `/projects`     | Creates a project with a server-generated UUIDv7. Returns 201 and `Location`. |
| `GET`    | `/projects/:id` | Returns the project.                                                          |
| `PUT`    | `/projects/:id` | Creates the project with the client UUID (201) or renames it (200).           |
| `PATCH`  | `/projects/:id` | Changes only the fields in the body.                                          |
| `DELETE` | `/projects/:id` | Soft-deletes the project, even when it has tasks. Returns 204.                |

A project has one writable field: `name` (1 to 30 characters after trimming), unique among projects that are not deleted, ignoring case. The Inbox always exists with the ID `00000000-0000-7000-8000-000000000001` and the name `Inbox`: renaming or deleting it returns 409. Deleting a project keeps its tasks reachable through `/tasks/:id` and the unfiltered `GET /tasks`.

| Method   | Path         | Result                                                                                                     |
| -------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `GET`    | `/tasks`     | Lists tasks that are not deleted, ordered by priority, newest first. Accepts filters (below).              |
| `POST`   | `/tasks`     | Creates a task with a server-generated UUIDv7. Returns 201 and `Location`.                                 |
| `GET`    | `/tasks/:id` | Returns the task.                                                                                          |
| `PUT`    | `/tasks/:id` | Creates the task with the client UUID (201) or replaces it (200). Omitted fields return to their defaults. |
| `PATCH`  | `/tasks/:id` | Changes only the fields in the body.                                                                       |
| `DELETE` | `/tasks/:id` | Soft-deletes the task and its Subtasks. Returns 204.                                                       |

Request bodies must use `Content-Type: application/json`. The writable task fields are `title`, `description`, `status` (`todo`, `doing`, `done`), and `priority` (1 to 5), plus `parent_id` to nest a Subtask under another Task, up to four levels deep, `project_id`, and `date`. A parent that does not exist, would create a cycle, or would pass four levels returns 422. Every Task belongs to a project, and a whole tree shares the project of its top-level Task: without `project_id`, a top-level Task goes to the Inbox and a Subtask takes the project of its parent. Changing the project of a top-level Task, or moving a Task under a parent in another project, moves all its Subtasks with it. A project that does not exist or was deleted, or a Subtask project that differs from its parent's, returns 422. The `date` is a Partial Date in the same format as a note date, but it may be in the past or in the future. `null` means "no value": it clears `description` and `date`, moves the Task to the top level as `parent_id`, and is rejected with 400 in any other field. An empty `description` also clears it. Errors use RFC 9457 problem details (`application/problem+json`).

`GET /tasks` accepts the query filters `project` (a project that is not deleted; an unknown or deleted one returns 404), `status` (repeat it for more than one status), and `from` and `to` (Partial Dates). Different filters combine with AND. Filters return whole trees: `from`, `to` and `status` apply only to top-level Tasks, and a top-level Task that matches comes with all its Subtasks, whatever their own `date` and `status`. A top-level Task matches the date range when the period of its `date` overlaps it, and one without a date never matches `from` or `to`. A repeated `project`, `from` or `to` returns 400.

| Method   | Path             | Result                                                                         |
| -------- | ---------------- | ------------------------------------------------------------------------------ |
| `GET`    | `/notebooks`     | Lists notebooks that are not deleted, in creation order.                       |
| `POST`   | `/notebooks`     | Creates a notebook with a server-generated UUIDv7. Returns 201 and `Location`. |
| `GET`    | `/notebooks/:id` | Returns the notebook.                                                          |
| `PUT`    | `/notebooks/:id` | Creates the notebook with the client UUID (201) or renames it (200).           |
| `PATCH`  | `/notebooks/:id` | Changes only the fields in the body.                                           |
| `DELETE` | `/notebooks/:id` | Soft-deletes the notebook, even when it has notes. Returns 204.                |

A notebook has one writable field: `name` (1 to 20 characters after trimming). The name is unique among notebooks that are not deleted, ignoring case, so a duplicate returns 409. Deleting a notebook keeps its notes reachable through `/notes/:id`.

| Method   | Path         | Result                                                                                                           |
| -------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/notes`     | Lists the notes of one notebook as a timeline, newest first, 50 per page. The next page is in the `Link` header. |
| `POST`   | `/notes`     | Creates a note with a server-generated UUIDv7. Returns 201 and `Location`.                                       |
| `GET`    | `/notes/:id` | Returns the note.                                                                                                |
| `PUT`    | `/notes/:id` | Creates the note with the client UUID (201) or replaces it (200).                                                |
| `PATCH`  | `/notes/:id` | Changes only the fields in the body.                                                                             |
| `DELETE` | `/notes/:id` | Soft-deletes the note. Returns 204.                                                                              |

A note has three writable fields, and all are required on `POST` and `PUT`: `notebook_id` (a notebook that is not deleted), `content` (Markdown, 1 to 10,000 characters after trimming) and `date`. The `date` is a local wall-clock moment without a time zone, written as a reduced-precision ISO 8601 string: `2025`, `2025-07`, `2025-07-18`, `2025-07-18T15` (approximate hour), or `2025-07-18T15:35` (exact minute). The format sets the precision. A date must not start after the current time in the server time zone (`TZ`). An unknown or deleted `notebook_id` returns 422.

`GET /notes` requires the `notebook` query parameter. A missing or malformed value returns 400, and an unknown or deleted notebook returns 404. The Notes Timeline orders notes by the start of their period, so a coarse note comes at the start of its period: `2026-08-04`, `2026-08`, `2026-05-10T10:30`, `2026-05`, `2026`.

| Method | Path                   | Result                                                                  |
| ------ | ---------------------- | ----------------------------------------------------------------------- |
| `GET`  | `/weather/cities`      | Searches cities by name with the Open-Meteo Geocoding API (`q`).        |
| `GET`  | `/weather/stays`       | Lists the Stays of the City Timeline that overlap `from` and `to`.      |
| `POST` | `/weather/city-change` | Changes the current city from the next full hour.                       |
| `GET`  | `/weather/days/:date`  | Returns the weather of every hour of a `YYYY-MM-DD` date or of `today`. |

A Weather Day runs from local midnight to the next local midnight in the time zone of the city whose Stay covers that midnight, or in UTC when no Stay covers it, so a daylight saving Weather Day has 23 or 25 hours. Weather is stored per UTC hour, and a Weather Day holds the UTC hours that start within it: in a time zone with a fractional offset, such as `Asia/Kolkata`, the first hour starts 30 minutes after local midnight, and every hour belongs to exactly one Weather Day.

The server runs a weather cycle at startup and one minute past every full hour. A cycle consolidates every hour with a city that ended at least 12 hours ago as Observed Weather from the Open-Meteo Historical Weather API (`ecmwf_ifs` model, at most two weeks per request), then writes the Forecast of the rest of today and of any earlier hour still without weather. Consolidation happens once, and a Forecast never replaces Observed Weather. All Open-Meteo calls use `timezone=GMT`, and precipitation stamped at `H+1` belongs to hour `H`. Every write is an idempotent upsert that only applies while the hour still has the city it was fetched for, so a failed fetch is retried by the next cycle and overlapping cycles converge.

Weather data by [Open-Meteo.com](https://open-meteo.com/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The free Open-Meteo API is for non-commercial use only, so the deploy must keep this attribution visible.

The OpenAPI 3.1 contract for these endpoints lives in the `journal-spec` repository, checked out as the `spec` submodule: [`spec/openapi.yaml`](spec/openapi.yaml).

### Record Rhythms from scripts

To get a Device token, send `POST /devices` with `token_delivery` set to `body`.
Send the token in `Authorization: Bearer <token>` on each recording request.
Set `Contract-Version` to the version your script uses. The examples use `0.12.0`.

Set `API_URL` to the API base URL and `DEVICE_TOKEN` to the Device token.
Set `RHYTHM_ID` to a Counter Rhythm ID from `GET /rhythms`.
Set `DATE` to a Civil Date in `YYYY-MM-DD` form.

```bash
curl --fail-with-body -X PUT "$API_URL/rhythms/$RHYTHM_ID/entries/$DATE" \
  -H "Authorization: Bearer $DEVICE_TOKEN" \
  -H "Contract-Version: 0.12.0" \
  -H "Content-Type: application/json" \
  -d '{"type":"counter","amount":3}'

curl --fail-with-body -X DELETE "$API_URL/rhythms/$RHYTHM_ID/entries/$DATE" \
  -H "Authorization: Bearer $DEVICE_TOKEN" \
  -H "Contract-Version: 0.12.0"
```

To set a Rhythm Note, use `PUT /rhythms/{id}/notes/{date}` with the same headers and a body such as
`{"text":"Walked with a sore knee"}`. To remove it, use `DELETE /rhythms/{id}/notes/{date}`.

Scripts and interactive clients share the same Entry and Note records. Each PUT replaces the whole record and
returns the stored value. Repeating a PUT after another client edits the record restores the value from the
repeated request. DELETE clears the specified record and returns 204. If the record is already absent, DELETE
returns 404.

You can record from the Rhythm's start date through today. The API uses the time zone of the city for the
current hour in the City Timeline. If that hour has no city, the API uses UTC.

## Run the integration tests

Start the local PostgreSQL service and set `DATABASE_URL` as shown above. Then run `bun test`.

Before the tests start, the preload script recreates the `journal_test` database on the same server, applies the migrations and sets `MASTER_PASSWORD_HASH` to a cheap hash of a test password. Each test logs a device in and rolls back its transaction.

## Health

`GET /health` needs neither a token nor `Contract-Version`. It returns 200 with `{"status":"ok"}` when the database answers, and 503 when it does not. The container healthcheck calls it.

## Deploy

Production runs at `https://journal.victor.etc.br/api` as the `journal-api` Application Stack on the CodeLab VPS, deployed with [`deploy-stack`](https://git.codelab.tec.br/codelab/deploy-stack). Traefik routes the `/api/` prefix of the host to the API and strips it, so the web client on the same host calls the API same-origin and `TRUSTED_ORIGINS` stays empty. The API uses the shared PostgreSQL database `journal`.

Every release that CI publishes also builds the image `git.codelab.tec.br/vctrtvfrrr/journal-api:vX.Y.Z`, pushes it, and deploys [`compose.yml`](compose.yml) with that tag. The repository secrets `DATABASE_URL` and `MASTER_PASSWORD_HASH` (with each `$` written as `$$`) become the stack's `.env`, and the user secret `REGISTRY_TOKEN` logs in to the registry. To roll back, re-run the `deploy` job of an earlier release.

A release before Subtasks (contract `0.7.0`) does not know `parent_id`, so deleting a Task there leaves its Subtasks alive. After upgrading again from such a rollback, delete those orphaned Subtasks:

```sql
WITH RECURSIVE orphans(id) AS (
  SELECT child.id FROM tasks child JOIN tasks parent ON parent.id = child.parent_id
  WHERE child.deleted_at IS NULL AND parent.deleted_at IS NOT NULL
  UNION ALL
  SELECT tasks.id FROM tasks JOIN orphans ON tasks.parent_id = orphans.id WHERE tasks.deleted_at IS NULL
)
UPDATE tasks SET deleted_at = now() WHERE id IN (SELECT id FROM orphans);
```

### Google Calendar

1. Enable the Google Calendar API in Google Cloud.
2. Create an OAuth client with the **Web application** type.
3. Register the redirect URI `https://journal.victor.etc.br/api/calendar/connection/callback` on the OAuth client.
4. Set the OAuth app publishing status to **In production**. Refresh tokens for the Calendar scopes expire after seven days in Testing.
5. Generate a 32-byte encryption key with `openssl rand -base64 32`.
6. Add these values to the repository secrets.

| Secret                 | Value                   |
| ---------------------- | ----------------------- |
| `GOOGLE_CLIENT_ID`     | OAuth client ID         |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret     |
| `GOOGLE_REDIRECT_URI`  | Registered redirect URI |
| `GOOGLE_TOKEN_KEY`     | Base64 encryption key   |

Set all four secrets to enable the Google Connection. Leave all four unset to disable it.

## Releases

Every push to `master` that passes CI can publish a tag `vX.Y.Z` and a Gitea Release. The version comes from the Conventional Commits since the last tag: a breaking change (`!` or a `BREAKING CHANGE:` footer) bumps the minor in 0.x and the major from 1.0.0 on, `feat` bumps the minor, and `fix` and `perf` bump the patch. Other types publish nothing, and commits that do not follow Conventional Commits are ignored with a warning. A `Release-As: X.Y.Z` footer sets the version explicitly; it is the only way to reach 1.0.0. The API version is independent of the contract version, which the release notes state.

A release before Projects (contract `0.7.0` or earlier) does not know `project_id`, so a Subtask it creates or moves goes to the Inbox even when its parent is in another project. After upgrading again from such a rollback, put every Subtask back in the project of its top-level Task:

```sql
WITH RECURSIVE trees(id, root_project_id) AS (
  SELECT id, project_id FROM tasks WHERE parent_id IS NULL
  UNION ALL
  SELECT tasks.id, trees.root_project_id FROM tasks JOIN trees ON tasks.parent_id = trees.id
)
UPDATE tasks SET project_id = trees.root_project_id
FROM trees WHERE tasks.id = trees.id AND tasks.project_id <> trees.root_project_id;
```
