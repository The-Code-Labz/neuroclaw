# NeuroClaw Docker CLI

A command-line tool that connects to your NeuroClaw agents to generate Docker Compose deployments from templates.

## Features

- **Interactive template selection** - Browse and search available application templates
- **AI-powered generation** - Agents generate customized Docker Compose files based on your requirements
- **Guided configuration** - Step-by-step prompts for all deployment variables (excluding secrets)
- **Traefik integration** - Optionally include Traefik reverse proxy labels
- **Agent selection** - Choose which NeuroClaw agent handles your deployments
- **Smart secret handling** - Secrets are left as placeholders, never generated
- **Complete output** - Generates docker-compose.yml, .env.example, and README with deployment instructions

## Installation

```bash
cd nclaw-docker
npm install
npm run build
npm link  # Makes 'nclaw-docker' command available globally
```

## Quick Start

```bash
# 1. Configure (includes agent selection)
nclaw-docker config init

# 2. Verify connection
nclaw-docker status

# 3. Deploy an app
nclaw-docker deploy portainer --guided
```

## Configuration

### Initialize

```bash
nclaw-docker config init
```

This will prompt for:
- NeuroClaw server URL
- Dashboard token
- Default agent selection

### Select/Change Agent

```bash
# Interactive agent selection
nclaw-docker config agent

# Or set directly
nclaw-docker config set defaultAgent <agent-id>
```

### View Current Config

```bash
nclaw-docker config show
```

### Environment Variables

```bash
export NCLAW_SERVER="http://localhost:3141"
export NCLAW_TOKEN="your-dashboard-token"
export NCLAW_AGENT="agent-id"
```

## Commands

### `nclaw-docker deploy [app]`

Generate Docker Compose deployment files.

```bash
# Interactive - select template, then guided config
nclaw-docker deploy

# Guided mode - prompt for all variables
nclaw-docker deploy portainer --guided

# Quick mode - use defaults, minimal prompts
nclaw-docker deploy portainer --quick

# With Traefik labels
nclaw-docker deploy grafana --traefik

# Custom output directory
nclaw-docker deploy nextcloud -o ./my-stack

# Combine flags
nclaw-docker deploy portainer -g -t -o ./portainer
```

**Options:**

| Flag | Short | Description |
|------|-------|-------------|
| `--guided` | `-g` | Prompt for all configuration variables |
| `--quick` | `-q` | Skip prompts, use sensible defaults |
| `--traefik` | `-t` | Include Traefik reverse proxy labels |
| `--interactive` | `-i` | Force template selection menu |
| `--output <dir>` | `-o` | Custom output directory |

### `nclaw-docker list`

List available application templates.

```bash
nclaw-docker list
```

### `nclaw-docker status`

Check connection to NeuroClaw server and list agents.

```bash
nclaw-docker status
```

### `nclaw-docker chat [message]`

Chat with NeuroClaw agent.

```bash
# Interactive chat
nclaw-docker chat

# Single message
nclaw-docker chat "How do I configure Traefik with Let's Encrypt?"
```

### `nclaw-docker config`

Manage CLI configuration.

```bash
nclaw-docker config init          # Initialize interactively
nclaw-docker config show          # Show current config
nclaw-docker config agent         # Select default agent
nclaw-docker config set <k> <v>   # Set a value
```

## Guided Mode

When using `--guided`, you'll be prompted for deployment variables:

**General Settings:**
- Service name
- Timezone
- Restart policy (unless-stopped, always, on-failure, no)
- Image tag/version
- Pull policy (always, missing, never)

**Network Settings:**
- Expose ports to host
- Host port mapping
- Custom Docker network name

**Traefik Settings** (when `--traefik` is used):
- Traefik network name
- Domain (e.g., example.com)
- Subdomain
- TLS/HTTPS enabled
- Certificate resolver
- Entrypoint (web, websecure, both)

**Storage Settings:**
- Volume mode (named, bind, local)
- Host path for bind mounts

**Resource Limits** (optional):
- Memory limit (e.g., 512m, 1g)
- CPU limit (e.g., 0.5, 1)

## Secret Handling

The CLI **never prompts for or generates secrets**. These are automatically detected and left as placeholders:

- Passwords
- API keys
- Tokens
- Private keys
- Credentials
- Authentication secrets

Generated `.env.example` will contain:

```env
# Service configuration (from your guided input)
SERVICE_NAME=portainer
TZ=UTC
RESTART_POLICY=unless-stopped

# Database password (REQUIRED - change this!)
DB_PASSWORD=YOUR_PASSWORD_HERE

# API key (REQUIRED - change this!)
API_KEY=YOUR_API_KEY_HERE
```

## Generated Output

```
<app>/
├── docker-compose.yml    # Main compose file with your settings
├── .env.example          # Environment template with:
│                         #   - Your configured values
│                         #   - Secret placeholders
│                         #   - Comments for each variable
└── README.md             # Deployment guide:
                          #   - Prerequisites
                          #   - Quick start steps
                          #   - Required secrets to change
                          #   - Common operations
```

## Templates

Available templates from [The-Code-Labz/templates](https://github.com/The-Code-Labz/templates):

| Category | Applications |
|----------|-------------|
| **Proxy** | traefik, nginx |
| **Management** | portainer, dockge, komodo |
| **Monitoring** | grafana, prometheus, loki, uptimekuma, influxdb, checkmk |
| **Databases** | postgres, mariadb |
| **Git/DevOps** | gitea, gitlab, semaphoreui |
| **Storage** | nextcloud |
| **DNS** | pihole, adguardhome |
| **Auth** | authentik, passbolt |
| **Automation** | n8n, homeassistant |
| **AI** | openwebui |
| **Dashboards** | homepage, homer |
| **Infrastructure** | netbox |

## Examples

### Full Guided Deployment with Traefik

```bash
nclaw-docker deploy portainer --guided --traefik

# Prompts for all settings, then generates:
# ./portainer/
#   docker-compose.yml
#   .env.example
#   README.md
```

### Quick Deployment

```bash
nclaw-docker deploy grafana --quick -o ./monitoring

cd monitoring
cp .env.example .env
vim .env  # Update YOUR_PASSWORD_HERE values
docker compose up -d
```

### Custom Stack via Chat

```bash
nclaw-docker chat "Create a monitoring stack with Prometheus, Grafana, and Loki. Use persistent volumes and include Traefik labels for grafana.example.com"
```

## Troubleshooting

### Connection Failed

```bash
nclaw-docker config show                              # Check settings
curl http://your-server:3141/api/status               # Test server directly
```

### Change Agent

```bash
nclaw-docker config agent                             # Interactive
nclaw-docker config set defaultAgent <agent-id>      # Direct
```

### Reset Session

```bash
nclaw-docker config set sessionId ""
```

### No Files Generated

If the agent returns instructions instead of files, try being explicit:

```bash
nclaw-docker chat "Generate docker-compose.yml for portainer. Output with ===FILE: markers."
```

## Development

```bash
npm install
npm run build
npm run dev -- deploy portainer --guided
```

## License

MIT
