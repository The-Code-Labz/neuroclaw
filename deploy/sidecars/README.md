# Sidecar inventory & migration notes

Audited 2026-11-23 (Oracle) against the live host during Perceptor Phase Two.
Every row was read from `docker ps` / `docker inspect` on the running host, not
from documentation.

## The sidecar fleet is NOT one compose file

Earlier scoping recorded "the entire pa-* fleet is one in-repo compose file."
That is wrong. The real surface is four sources:

| Source | Provides | In repo? |
|---|---|---|
| `pydantic-agents/docker-compose.yml` | 6 running pa-* agents | yes |
| `/home/pydantic-compose/*/docker-compose.yml` | `pa-browser-agent`, `nc-sonar-smart`, `nc-perplexity-mcp` | **no** |
| `docker-compose.orphans.yml` (this dir) | `omniroute`, `decision-balancer`, `nc-carbone-api` | now yes |
| *(none)* | — | — |

`/home/pydantic-compose/` holds 15 directories outside version control. It must
be copied to Perceptor as a tree; it cannot be recovered from git.

## Drift found in the in-repo compose

`pydantic-agents/docker-compose.yml` declares 8 services. Only 6 run:

- `deep-research` (:7100) — declared, **not running**
- `web-research` (:7101) — declared, **not running**

And `pa-browser-agent` runs but is **not declared** there (it comes from
`/home/pydantic-compose/browser-agent/`).

## Phantom localhost dependencies in `.env`

Probed on the live host. Three configured endpoints are already dead:

| `.env` key | Endpoint | Live status |
|---|---|---|
| `PYDANTIC_DEEP_RESEARCH_URL` | `localhost:7100/mcp` | **dead** |
| `PYDANTIC_WEB_RESEARCH_URL` | `localhost:7101/mcp` | **dead** |
| `REVIEWER_COUNCIL_URL` | `127.0.0.1:7102/mcp` | **dead** |
| `OMNIROUTE_BASE_URL` | `127.0.0.1:20128/v1` | alive (307) |
| crawl4ai | `127.0.0.1:7105` | alive (404) |
| decision-balancer | `127.0.0.1:8190` | alive (415) |

Do not faithfully reproduce the dead three on Perceptor. Either stand the
services up or remove the keys — carrying broken config across a migration just
relocates the problem.

Two previously-suspected collisions are **non-issues**, verified:

- `:8082` — `TTS_NORMALIZER_URL` is commented out in `.env`. No dependency, so
  Perceptor's llama-server on 8082 does not collide.
- `:11434` — `OLLAMA_BASE_URL` is commented out and nothing listens on 11434 on
  the live host.

## Port availability on Perceptor

All sidecar ports verified free on Perceptor 2026-11-23:
`7105 7106 7107 7110 7111 7112 7113 7205 7207 8020 8190 20128`

Known collision: `9001` (portainer agent runs on **both** hosts).

## Hard blocker this audit found

`haproxy-decision.cfg` on the live host hardcodes:

```
bind 100.89.144.36:8190      # <- the LIVE host's overlay IP
```

HAProxy **exits** when it cannot bind a non-local address, so copying this file
to Perceptor verbatim makes `decision-balancer` fail to start — which silently
disables the Kev-4B type classifier and the d1 vision gate, since both default
to `127.0.0.1:8190`.

Fixed here by parameterizing the bind to `${DECISION_BIND_IP}`.

**Important detail:** HAProxy expands an *unset* variable to the empty string,
so `bind "${DECISION_BIND_IP}:8190"` would become `bind ":8190"` — all
interfaces. That is precisely the public exposure the original config header
warns against. A `.if !defined(...)` / `.alert` guard was added so HAProxy
refuses to start instead. Verified both directions:

| Case | Result |
|---|---|
| `DECISION_BIND_IP=100.89.249.110` | `haproxy -c` exit 0 |
| unset | `haproxy -c` exit **1**, explicit ALERT |

Note that `haproxy -c` is a *syntax-only* check — it does not attempt the bind,
so it cannot catch a wrong-but-present IP. The guard catches absence only.

## Cutover sequence

1. Copy `/home/pydantic-compose/` to Perceptor (not in git).
2. Migrate the `omniroute-data` volume (16 MB of sqlite state — a real
   payload, not a cache).
3. `DECISION_BIND_IP=100.89.249.110 docker compose -f docker-compose.orphans.yml up -d`
4. Bring up `pydantic-agents/docker-compose.yml` (needs its own `.env`).
5. Set `DASHBOARD_HOST=100.89.249.110` in Perceptor's `.env`.
6. Install `../traefik/neuroclaw.yml.perceptor` as
   `/etc/dokploy/traefik/dynamic/neuroclaw.yml` on the `netbird` host.
   Back up the existing file first; Traefik hot-reloads the directory.

No DNS change is required at any point. `neuroclaw.neurolearninglabs.com`
resolves to the Traefik host, and routing is by Host header inside that one
file.
