# Aether LMS

Library PC-usage management for a school library: students log into a kiosk on
each library PC, librarians manage students, sessions, PCs and analytics from
an admin dashboard.

## Contents

| Path | What it is |
| --- | --- |
| `artifacts/api-server` | Express + Postgres API (also serves the built SPA in production) |
| `artifacts/library-system` | React admin dashboard **and** the student kiosk UI (Vite) |
| `artifacts/kiosk-electron` | Electron shell that locks a student PC into the kiosk |
| `lib/db` | Drizzle schema, migrations and seed script |
| `lib/api-spec` | OpenAPI spec + Orval config for generated clients |
| `lib/api-client-react`, `lib/api-zod` | Generated React Query hooks and Zod schemas |
| `scripts` | Build/env/install helpers and PowerShell setup scripts |

## Quick start

```bash
# 1. Install (pnpm only)
corepack enable
pnpm install

# 2. Configure
cp .env.example .env          # then fill in DATABASE_URL + JWT_SECRET

# 3. Create the schema and (optionally) sample data
pnpm db:apply                 # applied tracked migrations (safe to re-run)
# pnpm db:push                # alternative: push schema directly (EMPTY db only)
pnpm db:seed                  # imports scripts/fixtures/students-sample.sql

# 4. Run API (:3000) and web (:5173, proxying /api → :3000)
pnpm dev
```

Open <http://localhost:5173>. On an empty database the API prints the seeded
super-admin credentials to the console on first boot (see *Environment* below).

`.env` is loaded automatically by the API's `start` script
(`node --env-file-if-exists=../../.env`, Node 22+). Real environment variables
still take precedence, so the same command works on a server that sets them
through Windows or systemd. If the database is unreachable the API now says so
explicitly — it used to log "master admin seeded" regardless.

`pnpm dev` pins the web process to port 5173. Without that, Vite inherited
`PORT` from the API and the two fought over port 3000 (`EADDRINUSE`).

### Production build

```bash
pnpm build:production   # web build → copied into api-server/public → server bundle
pnpm --dir artifacts/api-server start
```

## Environment

See `.env.example` for the full list. The important ones:

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `JWT_SECRET` | **production** | 32+ chars. `openssl rand -hex 32`. Server refuses to start in production without it |
| `MASTER_ADMIN_USERNAME` / `MASTER_ADMIN_PASSWORD` | production | Initial super-admin, created once on an empty DB |
| `SETUP_CODE` | no | Enables `POST /api/admin/auth/first-setup`; disabled when unset |
| `CORS_ORIGINS` | no | Comma-separated allowlist; blank mirrors any origin |
| `ANTHROPIC_API_KEY` | no | Enables the AI insights card on Analytics. Needs outbound internet access from the server |
| `ANTHROPIC_MODEL` | no | Model for AI insights. Defaults to `claude-haiku-4-5-20251001` — the date suffix is required |

Node 22 or newer is required (`engines.node`), because `.env` loading uses
Node's built-in `--env-file-if-exists` flag rather than a `dotenv` dependency.

## Database

`lib/db/src/schema/*` is the source of truth.

```bash
pnpm db:generate   # write a new SQL migration from schema changes
pnpm db:apply      # apply pending migrations (tracked, idempotent, safe)
pnpm db:check      # show what would be applied, change nothing
```

Commit the generated files in `lib/db/drizzle/`.

### `db:apply` vs `db:migrate` vs `db:push`

| Command | Safe on live data | Use when |
| --- | --- | --- |
| `pnpm db:apply` | **yes** | Always, for an existing database |
| `pnpm db:migrate` | mostly | A database whose Drizzle history is intact |
| `pnpm db:push` | **no** | A brand-new empty database only |

`db:apply` runs `scripts/apply-migrations.ps1`, which executes each
`lib/db/drizzle/*.sql` once, in filename order, inside a transaction, and records
it in an `aether_migrations` table. Re-running is a no-op. Unlike
`drizzle-kit migrate` it does not require the database to already have Drizzle's
own history table, which is what makes it usable on a database restored from a
`pg_dump`.

`db:push` makes the database match the schema - **including dropping columns it
does not recognise.** Never point it at a database that holds real data, and
never at a database name that might belong to another project.


> `.gitignore` blocks `*.sql` to keep database dumps out of the repo, with an
> explicit exception for `lib/db/drizzle/*.sql`. If you add migrations and they
> do not show up in `git status`, that exception is what to check — CI also
> fails when a journal entry has no matching `.sql` file.

### Creating `.env`

```powershell
pnpm env:setup
# or: .\scripts\setup-env.ps1
```

Writes `.env` with a cryptographically random `JWT_SECRET`, backs up any
existing file, prompts for the admin password without echoing it, and validates
the four required lines before exiting.

Use this instead of editing `.env` by hand. Hand-editing repeatedly produced
`DATABASE\_URL` (escaped underscore) and blank `JWT_SECRET=`, neither of which
the server accepts.

### Checking a database before starting the server

```powershell
pnpm db:verify
# or: .\scripts\verify-database.ps1
```

Read-only. Confirms the four tables exist, prints row counts, checks that
`admins.secret_code` and the session unique indexes are present, and warns when
the database contains tables that do not belong to Aether LMS.

That last check matters because admin login selects **every** column of
`admins`. A database missing `secret_code` accepts the TCP connection and then
fails at login with a 500, which is easy to misread as a password problem.

### Backups

```powershell
powershell -ExecutionPolicy Bypass -File scripts\backup-db.ps1
```

Writes a timestamped `pg_dump` to `$HOME\aether-lms-backups` (outside the
repo, on purpose) and keeps the most recent 14.

### AI insights (optional)

The Analytics page has a **Generate Insights** card that asks Claude for a short
written analysis of the period's usage. It is entirely optional; without a key
the card says so and nothing else breaks.

1. Get an API key from <https://console.anthropic.com>.
2. Put it in `.env` as `ANTHROPIC_API_KEY=sk-ant-...`, then restart the API.
3. The server needs outbound HTTPS to reach the API. On an isolated library LAN
   this will fail, and no amount of configuration will fix it.

Results are cached per period for 10 minutes, so repeated clicks are free. Each
missed HTTP call costs a fraction of a cent at Haiku prices.

Common errors and what they mean:

| Message | Cause |
| --- | --- |
| "AI insights are not enabled on this server" | `ANTHROPIC_API_KEY` is unset |
| "rejected the API key" | Key is wrong, revoked, or has no credit |
| "configured AI model was not found" | `ANTHROPIC_MODEL` is wrong — check the date suffix |
| "rate limited" | Too many calls; wait and retry |

### Database naming

Use a name that belongs to this project and nothing else. `aether_lms` is the
historical default but is **not** reserved: on a shared school machine it may
already hold a different system. Two things assume a dedicated name:

- `scripts/setup-database.ps1` refuses to touch a database whose tables it does
  not recognise, and otherwise only applies migrations.
- `scripts/start-server.ps1` has no fallback `DATABASE_URL`; it reads `.env`
  and exits if the value is missing.

Prefer something unambiguous such as `aether_lms_db` for a new install.

### Copying the database to another server

To stand up a second library with the existing data, or to move a database
between machines:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\restore-data.ps1 `
  -DumpFile "$HOME\aether_lms_backup.sql"
```

It creates the target database if needed, restores the dump, then applies the
schema changes made after that dump was taken (`admins.secret_code`, the session
unique indexes). Every step is idempotent, so a re-run is safe, and it refuses
to overwrite a database that already holds students unless you pass `-Force`.
Use `-TargetDb` to restore alongside an existing database instead of replacing
it. It also rejects a UTF-16 dump — the encoding PowerShell 5.1 produces with
`>`, which `psql` cannot read.

### Seeding

`pnpm db:seed` reads a `pg_dump`-style SQL file. It defaults to the fictional
`scripts/fixtures/students-sample.sql`; point it at your own export with
`SEED_SQL_FILE=/path/to/students.sql`. Imported students get a bcrypt hash of
their student ID as the default password and are forced to change it on first
login.

> **Never commit a real database dump.** Student names, IDs and credentials are
> personal data. `.gitignore` blocks `*.sql` by default.

## Kiosk installer and PC roles

`pnpm build:kiosk` produces one installer, `artifacts/kiosk-electron/release/`.
**The same file is used on every PC** in every library — there is no per-site
build. On first launch the app asks what that computer is for:

| Role | Student login | Admin dashboard | Locks | Server address |
| --- | --- | --- | --- | --- |
| **Server (this PC)** | no | yes | never | always `localhost` |
| **Server + student login** | yes | yes (shield icon on the login screen) | only while a student session runs | always `localhost` |
| **Student kiosk** | yes | no | yes, and starts with Windows | the server's LAN address |
| **Librarian only** | no | yes | never | the server's LAN address |

The two server roles host the API and database and broadcast themselves on the
LAN so client PCs find them.

**Server + student login** is the one to pick when the server PC also sits in
the library. It locks *only* while a student is signed in, and releases the lock
when the session ends — so it protects the station without ever stranding the
librarian. A config written before this option existed (a server with
`serveStudents: true`) is read as the older, fully locked behaviour rather than
silently loosened on upgrade.

The choice is stored in `%APPDATA%\Aether LMS Kiosk\config.json` and can be
redone by deleting that folder and relaunching the app, or by pressing
`Ctrl+M` to quit and re-running setup.

**Finding the server.** Choosing *Student kiosk* or *Librarian only* shows an
address field with a **Find server** button. The app broadcasts a UDP probe on
port `41234`; the server-role PC answers with its address. This is why a second
library on a different LAN needs no rebuild — its server announces itself and
its client PCs find it. The address is verified against `/api/healthz` before
it is saved, so a typo cannot leave a student PC that can never log in.

**Bulk rollout.** Put a `server-ip.txt` (first line = `http://192.168.1.50:3000`)
next to the installer and the address field is pre-filled; staff only pick the
role. The installer never writes a role itself, and never overwrites a PC that
has already been set up.

**Disabling hardware acceleration.** Add `"disableGpu": true` to a
`config.default.json` on a machine with a problematic graphics driver.

### Several servers (failover)

A client PC can be given backup addresses, tried in order when its main server
stops answering. Set them in the app's setup screen under **Backup servers**.

> **A backup server must use the same database as the primary.** Two servers
> running two separate Postgres instances is *not* redundancy — each accumulates
> its own students and sessions, and the two silently diverge. The software has
> no replication, so a second server either points at the primary's database
> (over the LAN) or it is a different, independent library.
>
> What the backup-address feature actually buys you: a second machine that can
> serve the *same* database when the first one's process, network card or power
> fails — not an independent copy of the data.

For resilience without sharing a database, keep `pg_dump` backups
(`scripts\backup-db.ps1`) and restore into a standby with
`scripts\restore-data.ps1`; that gives you a recent copy, not automatic failover.

## Testing

```bash
pnpm test                                  # everything
pnpm --dir artifacts/api-server test       # API unit tests (vitest)
```

## Security notes

- Admin JWTs are verified server-side; roles come from the signed token, never
  from a request header.
- Student and admin passwords are bcrypt-hashed. Legacy plaintext rows are
  re-hashed automatically on the next successful login.
- Credential endpoints (`login`, `register`, `change-password`, account
  recovery) are rate limited per client IP.
- Kiosk windows run with `contextIsolation`, no Node integration and the
  Electron sandbox enabled.

## License

MIT
