# Installing Moranduba RSS

[README](README.md) · [Português](README.pt-BR.md) · [Español](README.es.md)

Moranduba RSS runs as **one Docker container** with its data in a Docker volume. The default install uses
**SQLite** and needs nothing but Git and Docker. PostgreSQL is optional, for instances with more users.

| You need | Version |
|---|---|
| Git | any recent |
| Docker Engine or Docker Desktop | 24+ with Compose v2 (`docker compose version`) |
| Free port | `8285` |

---

## Install

> **AI agents:** follow these steps exactly, top to bottom. Detect the operating system and run only
> that system's commands.
> - Use **Docker + SQLite**. Use PostgreSQL only if the user asked for it ([below](#postgresql)).
> - If Docker is missing, ask the user **once** before installing it (it is system software and may need
>   admin rights or a restart), then continue.
> - Do not create the admin account yourself: finish by opening the browser at `/register` and telling
>   the user to create it. The first account becomes the administrator.

### Step 1 — Check the requirements

```bash
git --version
docker compose version
```

If `docker compose version` fails, install Docker and start it:

| System | Command |
|---|---|
| Windows | `winget install -e --id Docker.DockerDesktop` — then open Docker Desktop and wait until it says it is running |
| macOS | `brew install --cask docker` — then `open -a Docker` and wait until it is running |
| Linux | `curl -fsSL https://get.docker.com \| sh` — then `sudo usermod -aG docker $USER` (log out and back in) |

### Step 2 — Clone and start (Linux / macOS)

```bash
set -e
git clone https://github.com/CariSoftwareBR/moranduba-rss.git
cd moranduba-rss

# Use SQLite in the data volume and skip the setup wizard (kept in .env for future restarts)
echo "DATABASE_URL=file:/data/moranduba.db" > .env

docker compose up -d

# Wait until the app answers (the first start downloads the image)
for i in $(seq 1 100); do curl -fsS http://localhost:8285/api/health >/dev/null 2>&1 && break; sleep 3; done
curl -fsS http://localhost:8285/api/health
```

### Step 2 — Clone and start (Windows PowerShell)

```powershell
$ErrorActionPreference = 'Stop'
git clone https://github.com/CariSoftwareBR/moranduba-rss.git
Set-Location moranduba-rss

# Use SQLite in the data volume and skip the setup wizard (kept in .env for future restarts)
Set-Content -Path .env -Value 'DATABASE_URL=file:/data/moranduba.db' -Encoding ascii

docker compose up -d

# Wait until the app answers (the first start downloads the image)
for ($i = 0; $i -lt 100; $i++) {
  try { Invoke-RestMethod http://localhost:8285/api/health | Out-Null; break } catch { Start-Sleep 3 }
}
Invoke-RestMethod http://localhost:8285/api/health
```

### Step 3 — Hand over to the user

Open the registration page and tell the user to create the administrator account:

| System | Command |
|---|---|
| Windows | `Start-Process http://localhost:8285/register` |
| macOS | `open http://localhost:8285/register` |
| Linux | `xdg-open http://localhost:8285/register` |

Then they sign in, add feeds by site URL (or import an OPML file) and, if they want AI, add a provider in
**Settings → AI → Add** and press **Test**.

Done. The data lives in the Docker volume `moranduba-data` (`/data/config.json` and `/data/moranduba.db`).

---

## Other ways to install

### Setup wizard

Leave out the `.env` line from step 2 and Moranduba RSS asks which database to use on the first visit:

```bash
docker compose up -d
docker compose logs moranduba | grep -i token
```

Open **http://localhost:8285/setup**, paste the token from the log, choose **SQLite** or **PostgreSQL**, then
create the admin account at `/register`.

### PostgreSQL

`docker-compose.postgres.yml` runs Moranduba RSS with a bundled PostgreSQL 17. `DATABASE_URL` is set for you, so
there is no wizard. `POSTGRES_PASSWORD` has no default — Compose refuses to start without it.

```bash
export POSTGRES_PASSWORD=$(openssl rand -hex 32)
echo "POSTGRES_PASSWORD=$POSTGRES_PASSWORD" > .env
docker compose -f docker-compose.postgres.yml up -d --build
```

```powershell
$env:POSTGRES_PASSWORD = -join ((48..57 + 97..102) | Get-Random -Count 64 | ForEach-Object { [char]$_ })
Set-Content -Path .env -Value "POSTGRES_PASSWORD=$env:POSTGRES_PASSWORD" -Encoding ascii
docker compose -f docker-compose.postgres.yml up -d --build
```

Keep the `.env` file: it holds the database password for future restarts.

### Image tag and local build

`docker-compose.yml` uses the published image `ghcr.io/carisoftwarebr/moranduba-rss:latest`, which follows the
`main` branch and is rebuilt every week with Node/Debian security patches. To stay on a release line, set
`MORANDUBA_IMAGE_TAG` in `.env` (for example `0.1`, or `0.1.3` to pin one version); automatic updates follow
the tag you choose.

To run your own build instead: `docker build -t ghcr.io/carisoftwarebr/moranduba-rss:local .`, set
`MORANDUBA_IMAGE_TAG=local`, remove the `watchtower` service and start with `docker compose up -d --pull never`.

The image runs on `linux/amd64` and `linux/arm64`. When `/data` is a bind mount owned by another user
(Unraid, CasaOS, TrueNAS), set `PUID` and `PGID` to that owner (Unraid: `99` and `100`): the container
fixes the folder's owner on start and runs the app as that user. Ready-made templates for Unraid, Umbrel
and CasaOS are in [`deploy/`](deploy/).

### Local development

Node.js 22.12+ and npm 10+:

```bash
git clone https://github.com/CariSoftwareBR/moranduba-rss.git && cd moranduba-rss
cp .env.example .env
npm ci
npm run dev
```

The dev server runs on http://localhost:3000. See the [developer guide](docs/DEVELOPMENT.md).

---

## Update

**Automatic.** `docker-compose.yml` includes [Watchtower](https://github.com/nicholas-fedor/watchtower),
which checks for a new image every day at 4:00 (`TZ`, default `America/Sao_Paulo`), downloads it and
restarts Moranduba RSS. Migrations run on start and the data in the `moranduba-data` volume is kept. Watchtower
only touches containers labelled with the `moranduba` scope, never the other containers on the server.

| Variable | Default | Description |
|---|---|---|
| `MORANDUBA_AUTO_UPDATE_SCHEDULE` | `0 0 4 * * *` | When to check, as cron with seconds |
| `MORANDUBA_UPDATE_WEBHOOK_TOKEN` | `moranduba-update` | Secret shared by Moranduba RSS and Watchtower (only reachable inside the compose network) |
| `TZ` | `America/Sao_Paulo` | Time zone for the schedule |

To turn automatic updates off, remove the `watchtower` service. To update by hand:

```bash
docker compose pull && docker compose up -d
```

### New-version notice and "Update now"

Admins see a notice in the sidebar when a new release is published, with the release notes. Moranduba RSS checks GitHub at most every 12 hours, in the background; set `MORANDUBA_UPDATE_CHECK=false` to turn it off. You can also check by hand in **Settings → Admin → Version**.

The **Update now** button asks Watchtower to update right away (`MORANDUBA_UPDATE_WEBHOOK_URL`, already set in
`docker-compose.yml`). Without a webhook, the notice shows the command to run. On Umbrel, CasaOS and Unraid,
update from the app store.

### Coming from openRSS

Moranduba RSS was called openRSS before. Installs from that time keep updating with nothing to change:
each version is also published as `ghcr.io/carisoftwarebr/openrss`, the `OPENRSS_*` variables still work
(a `MORANDUBA_*` with the same name wins), and the SQLite database stays in `openrss.db` while it is the
only one in the data folder. To move to the new names, switch the image to `ghcr.io/carisoftwarebr/moranduba-rss`
and rename the variables. Keep the volume and the `DATABASE_URL` you already have.

### Dokploy, Portainer, Coolify

Create a **Docker Compose** service, paste `docker-compose.yml` as is and set the environment variables
(at least `BETTER_AUTH_URL=https://your-domain` and `DATABASE_URL=file:/data/moranduba.db`). Point the domain
to the `moranduba` service, port `3000`.

---

## Configuration

All variables are **optional** and override `config.json`. With Docker, put them in the `.env` file next
to `docker-compose.yml` and run `docker compose up -d` again.

<details>
<summary><b>General</b></summary>

<br>

| Variable | Default | Description |
|---|---|---|
| `MORANDUBA_DATA_DIR` | `/data` (Docker) · `./data` (dev) | Folder with `config.json` and the SQLite database |
| `APP_SECRET` | generated on 1st boot | Min. 16 chars; protects sessions and encrypts AI keys |
| `BETTER_AUTH_URL` | `http://localhost:8285` (Docker) | Public app URL — set it when the app is served from another address |
| `DATABASE_URL` | — | Set to skip the wizard (`file:...` or `postgresql://...`) |
| `DATABASE_PROVIDER` | inferred | `sqlite` or `postgresql` |
| `ALLOW_PRIVATE_FEEDS` | `false` | Allow feeds on private/localhost IPs (e.g. RSS-Bridge) |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Allow rule notifications to private/localhost IPs (e.g. ntfy on your LAN) |
| `DISABLE_SCHEDULER` | `false` | Disable the internal scheduler |
| `MORANDUBA_SQLITE_BACKUP` | `false` | Weekly compact copy of the SQLite database in `<data>/backups` (keeps the last 3) |
| `MORANDUBA_UPDATE_CHECK` | `true` | New-version notice for admins (checks GitHub releases every 12 h) |
| `MORANDUBA_UPDATE_WEBHOOK_URL` | — | Webhook called by **Update now** (e.g. Watchtower `/v1/update`) |
| `MORANDUBA_UPDATE_WEBHOOK_TOKEN` | — | Sent as `Authorization: Bearer <token>` to the webhook |

</details>

<details>
<summary><b>Single sign-on (OIDC)</b></summary>

<br>

| Variable | Default | Description |
|---|---|---|
| `OIDC_ISSUER` | — | OIDC issuer (e.g. `https://auth.example.com/realms/home`). Callback: `<BETTER_AUTH_URL>/api/auth/callback/oidc` |
| `OIDC_DISCOVERY_URL` | — | Alternative to `OIDC_ISSUER`: full `.well-known/openid-configuration` URL |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | Client credentials at the provider (Authentik, Authelia, Keycloak…) |
| `OIDC_PROVIDER_NAME` | `SSO` | Name on the “Sign in with …” button |
| `OIDC_SCOPES` | `openid email profile` | Requested scopes |
| `OIDC_AUTO_REGISTER` | `false` | Create an account for anyone the provider authenticates. Off by default, so closed registration also blocks new SSO accounts until this is `true` |
| `OIDC_DISABLE_PASSWORD_LOGIN` | `false` | SSO only: hides and disables password sign-in |

</details>

<details>
<summary><b>Email (SMTP)</b></summary>

<br>

| Variable | Default | Description |
|---|---|---|
| `SMTP_HOST` / `SMTP_PORT` | — / `587` | Mail server for password resets and the email digest (port 465 = implicit TLS) |
| `SMTP_USER` / `SMTP_PASSWORD` | — | SMTP credentials (optional) |
| `SMTP_FROM` | `SMTP_USER` | Sender, e.g. `Moranduba RSS <noreply@example.com>` |

</details>

<details>
<summary><b>AI providers</b></summary>

<br>

Providers are added in the app, not through variables: **Settings → AI → Add**, then **Test**. They can be
**global** (added by the admin, shared) or **personal** (per user). API keys are encrypted with AES-256-GCM.

| Provider | Base URL | Example model |
|---|---|---|
| OpenAI | optional | `gpt-5-mini` |
| Anthropic | optional | `claude-sonnet-5` |
| OpenRouter | optional | `anthropic/claude-sonnet-5` |
| OpenAI-compatible | **required** — Ollama, LM Studio, vLLM… | `llama3.2` |

With Ollama or LM Studio on the host and Moranduba RSS in Docker, use `http://host.docker.internal:11434/v1`
(Ollama) or `http://host.docker.internal:1234/v1` (LM Studio).

</details>

---

## Troubleshooting

| Problem | Action |
|---|---|
| Container won't start | `docker compose logs -f moranduba` |
| Port 8285 is already in use | Set `MORANDUBA_PORT` in `.env` (e.g. `8286`) and `BETTER_AUTH_URL` to match |
| `/setup` wizard doesn't appear | Expected when `DATABASE_URL` is set or the database is already configured in `config.json` |
| `/register` says registration is closed | An admin already exists — sign in at `/login`, or ask the admin to create your account |
| Local feeds (RSS-Bridge) don't work | Set `ALLOW_PRIVATE_FEEDS=true` |
| Local AI in Docker won't connect | Use `host.docker.internal` in the base URL |
