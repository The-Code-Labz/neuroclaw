/**
 * scripts/fetch-minio-broker-creds.ts — read-only helper for standalone (non-Node-app)
 * tooling that needs the live NeuroArchive MinIO connection details.
 *
 * The app itself resolves SHARED_MINIO_* broker secrets into process.env at boot
 * (src/broker/bootstrap.ts). Standalone scripts like backup-minio-archive.sh run
 * outside that process (systemd oneshot), so they can't read that env directly —
 * this fetches the same 4 values straight from Infisical (read-only, never writes)
 * and prints them as `export KEY='value'` lines for `eval`/`source`.
 *
 * Usage:
 *   eval "$(npx tsx scripts/fetch-minio-broker-creds.ts)"
 *   # now MINIO_ENDPOINT / MINIO_ACCESS_KEY / MINIO_SECRET_KEY / MINIO_BUCKET_NAME are set
 */
import 'dotenv/config';
import { InfisicalSDK } from '@infisical/sdk';

const SITE  = process.env.NC_BROKER_INFISICAL_SITE_URL ?? '';
const CID   = process.env.NC_BROKER_INFISICAL_CLIENT_ID ?? '';
const CSEC  = process.env.NC_BROKER_INFISICAL_CLIENT_SECRET ?? '';
const PROJ  = process.env.NC_BROKER_INFISICAL_PROJECT_ID ?? '';
const ENV_  = process.env.NC_BROKER_INFISICAL_ENVIRONMENT ?? 'prod';
const PATH_ = process.env.NC_BROKER_INFISICAL_PATH ?? '/';

// broker secret name -> local shell var name
const WANTED: Array<[string, string]> = [
  ['SHARED_MINIO_ENDPOINT', 'MINIO_ENDPOINT'],
  ['SHARED_MINIO_ACCESS_KEY', 'MINIO_ACCESS_KEY'],
  ['SHARED_MINIO_SECRET_KEY', 'MINIO_SECRET_KEY'],
  ['SHARED_MINIO_BUCKET_NAME', 'MINIO_BUCKET_NAME'],
];

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

(async () => {
  if (!SITE || !CID || !CSEC || !PROJ) {
    console.error('✗ missing NC_BROKER_INFISICAL_* env vars — cannot authenticate to broker');
    process.exit(1);
  }

  const sdk = new InfisicalSDK({ siteUrl: SITE });
  await sdk.auth().universalAuth.login({ clientId: CID, clientSecret: CSEC });

  const lines: string[] = [];
  for (const [brokerName, shellVar] of WANTED) {
    const sec = await sdk.secrets().getSecret({
      projectId: PROJ, environment: ENV_, secretPath: PATH_,
      secretName: brokerName, viewSecretValue: true,
    });
    const value = sec?.secretValue ?? '';
    if (!value) {
      console.error(`✗ ${brokerName}: not found or empty in broker`);
      process.exit(1);
    }
    if (shellVar === 'MINIO_ENDPOINT' && /127\.0\.0\.1|localhost/i.test(value)) {
      // Guard rail: NeuroArchive MinIO is remote-only. If this ever fires, the
      // broker secret itself has regressed — fix it there, not here.
      console.error(`✗ ${brokerName} resolved to a loopback address (${value}) — refusing to use it. Fix the broker secret value, not this script.`);
      process.exit(1);
    }
    lines.push(`export ${shellVar}=${shQuote(value)}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
})().catch((err) => {
  console.error('✗ fetch-minio-broker-creds failed:', (err as Error).message);
  process.exit(1);
});
