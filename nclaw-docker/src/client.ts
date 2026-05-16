import { getConfig, NClawConfig } from './config.js';

export interface Agent {
  id: string;
  name: string;
  description: string | null;
  role: string;
  status: string;
  provider: string;
}

export interface StatusResponse {
  status: string;
  version?: string;
}

export interface Template {
  name: string;
  description: string;
  kind: string;
  version?: string;
  tags: string[];
  hasTraefik: boolean;
}

export interface SSEEvent {
  type: string;
  content?: string;
  sessionId?: string;
  name?: string;
  agentId?: string;
  tool?: string;
  message?: string;
}

export class NClawClient {
  private baseUrl: string;
  private token: string;
  private sessionId?: string;
  private agentId?: string;

  constructor(config?: Partial<NClawConfig>) {
    const cfg = config || getConfig();
    this.baseUrl = cfg.serverUrl?.replace(/\/$/, '') || 'http://localhost:3141';
    this.token = cfg.token || '';
    this.sessionId = cfg.sessionId;
    this.agentId = cfg.defaultAgent;
  }

  setSession(sessionId: string): void {
    this.sessionId = sessionId;
  }

  setAgent(agentId: string): void {
    this.agentId = agentId;
  }

  getSession(): string | undefined {
    return this.sessionId;
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'x-dashboard-token': this.token,
      ...options.headers as Record<string, string>,
    };

    if (options.body) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(url, {
      ...options,
      headers,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Server returned ${response.status}: ${text}`);
    }

    return response.json() as Promise<T>;
  }

  async getStatus(): Promise<StatusResponse> {
    return this.request<StatusResponse>('/api/status');
  }

  async listAgents(): Promise<Agent[]> {
    return this.request<Agent[]>('/api/agents');
  }

  async listTemplates(): Promise<Template[]> {
    // Return a curated list of common templates
    // The agent will fetch details from the boilerplates repo as needed
    return [
      { name: 'traefik', description: 'Modern HTTP reverse proxy and load balancer', kind: 'compose', tags: ['proxy', 'tls'], hasTraefik: false },
      { name: 'portainer', description: 'Docker management UI', kind: 'compose', tags: ['management'], hasTraefik: true },
      { name: 'nginx', description: 'Web server and reverse proxy', kind: 'compose', tags: ['webserver'], hasTraefik: true },
      { name: 'postgres', description: 'PostgreSQL database', kind: 'compose', tags: ['database'], hasTraefik: false },
      { name: 'mariadb', description: 'MariaDB database', kind: 'compose', tags: ['database'], hasTraefik: false },
      { name: 'grafana', description: 'Observability and monitoring dashboards', kind: 'compose', tags: ['monitoring'], hasTraefik: true },
      { name: 'prometheus', description: 'Metrics collection and alerting', kind: 'compose', tags: ['monitoring'], hasTraefik: true },
      { name: 'loki', description: 'Log aggregation system', kind: 'compose', tags: ['logging'], hasTraefik: false },
      { name: 'influxdb', description: 'Time series database', kind: 'compose', tags: ['database', 'monitoring'], hasTraefik: true },
      { name: 'n8n', description: 'Workflow automation platform', kind: 'compose', tags: ['automation'], hasTraefik: true },
      { name: 'gitea', description: 'Self-hosted Git service', kind: 'compose', tags: ['git', 'devops'], hasTraefik: true },
      { name: 'nextcloud', description: 'Self-hosted cloud storage', kind: 'compose', tags: ['storage', 'collaboration'], hasTraefik: true },
      { name: 'homeassistant', description: 'Home automation platform', kind: 'compose', tags: ['iot', 'automation'], hasTraefik: true },
      { name: 'pihole', description: 'Network-wide ad blocking', kind: 'compose', tags: ['dns', 'adblock'], hasTraefik: true },
      { name: 'adguardhome', description: 'Network-wide ad and tracker blocking', kind: 'compose', tags: ['dns', 'adblock'], hasTraefik: true },
      { name: 'uptimekuma', description: 'Self-hosted monitoring tool', kind: 'compose', tags: ['monitoring'], hasTraefik: true },
      { name: 'authentik', description: 'Identity provider and SSO', kind: 'compose', tags: ['auth', 'sso'], hasTraefik: true },
      { name: 'homepage', description: 'Application dashboard', kind: 'compose', tags: ['dashboard'], hasTraefik: true },
      { name: 'openwebui', description: 'Web UI for LLMs', kind: 'compose', tags: ['ai', 'llm'], hasTraefik: true },
      { name: 'netbox', description: 'Infrastructure resource modeling', kind: 'compose', tags: ['infrastructure'], hasTraefik: true },
      { name: 'gitlab', description: 'Complete DevOps platform', kind: 'compose', tags: ['git', 'devops', 'ci'], hasTraefik: true },
      { name: 'checkmk', description: 'IT monitoring solution', kind: 'compose', tags: ['monitoring'], hasTraefik: true },
      { name: 'semaphoreui', description: 'Modern UI for Ansible', kind: 'compose', tags: ['automation', 'ansible'], hasTraefik: true },
      { name: 'passbolt', description: 'Team password manager', kind: 'compose', tags: ['security', 'passwords'], hasTraefik: true },
      { name: 'komodo', description: 'Container management', kind: 'compose', tags: ['management'], hasTraefik: true },
    ];
  }

  async sendMessage(
    message: string,
    onChunk: (chunk: string) => void
  ): Promise<void> {
    const url = `${this.baseUrl}/api/chat`;
    
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dashboard-token': this.token,
      },
      body: JSON.stringify({
        message,
        sessionId: this.sessionId,
        agentId: this.agentId,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Server returned ${response.status}: ${text}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body');
    }

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const data = trimmed.slice(6);
        if (data === '[DONE]') return;

        try {
          const event: SSEEvent = JSON.parse(data);

          switch (event.type) {
            case 'session':
              if (event.sessionId) {
                this.sessionId = event.sessionId;
              }
              break;
            case 'chunk':
              if (event.content) {
                onChunk(event.content);
              }
              break;
            case 'error':
              throw new Error(event.message || 'Unknown agent error');
            case 'done':
              return;
          }
        } catch (e) {
          // Skip malformed events
          if (e instanceof SyntaxError) continue;
          throw e;
        }
      }
    }
  }

  async sendMessageFull(message: string): Promise<string> {
    let response = '';
    await this.sendMessage(message, (chunk) => {
      response += chunk;
    });
    return response;
  }
}
