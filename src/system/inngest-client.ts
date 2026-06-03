// Inngest client singleton.
//
// Self-hosted Inngest server lives at a public URL (config.inngest.baseUrl). The
// event key / signing key are read from process.env (INNGEST_EVENT_KEY /
// INNGEST_SIGNING_KEY) by the SDK at send/serve time — those env vars are
// populated at boot from Infisical (INGEST_EVENT_KEY / INGEST_SIGNING_KEY) via the
// broker SECRET_REGISTRY, so we don't pass them at construction (they're not
// resolved yet when this module loads). isDev:false forces production mode against
// baseUrl (no localhost:8288 dev-server probing).

import { Inngest } from 'inngest';
import { config } from '../config';

export const inngest = new Inngest({
  id:      'neuroclaw',
  baseUrl: config.inngest.baseUrl,
  isDev:   false,
});
