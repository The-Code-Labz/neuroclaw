/**
 * scripts/fetch-broker-secret.ts — read-only helper for standalone (non-Node-app)
 * tooling that needs a single broker secret.
 *
 * Generalises the pattern established by fetch-minio-broker-creds.ts. The app
 * resolves SHARED_* broker secrets into process.env at boot (src/broker/bootstrap.ts),
 * but systemd oneshot scripts run outside that process, so they can't read it.
 *
 * Read-only: never writes to the broker, never persists the value to disk.
 *
 * Usage:
 *   eval "$(npx tsx scripts/fetch-broker-secret.ts SHARED_GITHUB_PAT GITHUB_PAT)"
 *   # now $GITHUB_PAT is set in the calling shell
 *
 * Args:
 *   1. broker secret name (e.g. SHARED_GITHUB_PAT)  — required
 *   2. local shell var name (e.g. GITHUB_PAT)       — optional, defaults to arg 1
 */
import 'dotenv/config';
import { InfisicalSDK } from '@infisical/sdk';

const SITE  = process.env.NC_BROKER_INFISICAL_SITE_URL ?? '';
const CID   = process.env.NC_BROKER_INFISICAL_CLIENT_ID ?? '';
const CSEC  = process.env.NC_BROKER_INFISICAL_CLIENT_SECRET ?? '';
const PROJ  = process.env.NC_BROKER_INFISICAL_PROJECT_ID ?? '';
const ENV_  = process.env.NC_BROKER_INFISICAL_ENVIRONMENT ?? 'prod';
const PATH_ = process.env.NC_BROKER_INFISICAL_PATH ?? '/';

const brokerName = process.argv[2] ?? '';
const shellVar   = process.argv[3] ?? brokerName;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

(async () => {
  if (!brokerName) {
    console.error('usage: fetch-broker-secret.ts <BROKER_SECRET_NAME> [SHELL_VAR_NAME]');
    process.exit(1);
  }
  if (!/^[A-Z0-9_]+$/.test(shellVar)) {
    console.error(`✗ refusing unsafe shell var name: ${shellVar}`);
    process.exit(1);
  }
  if (!SITE || !CID || !CSEC || !PROJ) {
    console.error('✗ missing NC_BROKER_INFISICAL_* env vars — cannot authenticate to broker');
    process.exit(1);
  }

  const sdk = new InfisicalSDK({ siteUrl: SITE });
  await sdk.auth().universalAuth.login({ clientId: CID, clientSecret: CSEC });

  const sec = await sdk.secrets().getSecret({
    projectId: PROJ, environment: ENV_, secretPath: PATH_,
    secretName: brokerName, viewSecretValue: true,
  });
  const value = sec?.secretValue ?? '';
  if (!value) {
    console.error(`✗ ${brokerName}: not found or empty in broker`);
    process.exit(1);
  }
  process.stdout.write(`export ${shellVar}=${shQuote(value)}\n`);
})().catch((err) => {
  console.error('✗ fetch-broker-secret failed:', (err as Error).message);
  process.exit(1);
});
