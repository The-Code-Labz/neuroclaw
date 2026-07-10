/**
 * scripts/push-minio-secrets.ts — one-shot: push NeuroArchive MinIO creds to the broker.
 *
 * Reads the 4 values from infra/minio/.env, creates (or updates if present) the
 * corresponding SHARED_MINIO_* secrets in Infisical. Idempotent.
 *
 *   npx tsx scripts/push-minio-secrets.ts
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { InfisicalSDK } from '@infisical/sdk';

const SITE = process.env.NC_BROKER_INFISICAL_SITE_URL ?? '';
const CID  = process.env.NC_BROKER_INFISICAL_CLIENT_ID ?? '';
const CSEC = process.env.NC_BROKER_INFISICAL_CLIENT_SECRET ?? '';
const PROJ = process.env.NC_BROKER_INFISICAL_PROJECT_ID ?? '';
const ENV  = process.env.NC_BROKER_INFISICAL_ENVIRONMENT ?? 'prod';
const PATH_ = process.env.NC_BROKER_INFISICAL_PATH ?? '/';

function fromEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

(async () => {
  const cfg = fromEnvFile('/home/neuroclaw-v1/infra/minio/.env');
  const secrets: Record<string, string> = {
    SHARED_MINIO_ENDPOINT:    'http://127.0.0.1:9000',
    SHARED_MINIO_ACCESS_KEY:  cfg.ARCHIVE_ACCESS_KEY,
    SHARED_MINIO_SECRET_KEY:  cfg.ARCHIVE_SECRET_KEY,
    SHARED_MINIO_BUCKET_NAME: cfg.ARCHIVE_BUCKET,
  };

  const sdk = new InfisicalSDK({ siteUrl: SITE });
  await sdk.auth().universalAuth.login({ clientId: CID, clientSecret: CSEC });
  console.log('✓ auth ok →', SITE, ENV, PATH_);

  for (const [key, value] of Object.entries(secrets)) {
    if (!value) { console.error(`✗ ${key}: empty value, skipping`); process.exitCode = 1; continue; }
    try {
      await sdk.secrets().createSecret(key, {
        projectId: PROJ, environment: ENV, secretPath: PATH_,
        secretValue: value,
        secretComment: 'NeuroArchive MinIO — scoped to neuroclaw-archive bucket. Provisioned by Oracle 2026-07-09.',
      });
      console.log(`✓ created ${key}`);
    } catch (e) {
      const msg = (e as Error).message ?? '';
      if (/exist|duplicate|conflict/i.test(msg)) {
        await sdk.secrets().updateSecret(key, {
          projectId: PROJ, environment: ENV, secretPath: PATH_, secretValue: value,
        });
        console.log(`↻ updated ${key} (already existed)`);
      } else {
        console.error(`✗ ${key}: ${msg}`); process.exitCode = 1;
      }
    }
  }
})();
