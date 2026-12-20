import { readFileSync } from 'node:fs';
import type { AppIdentity } from './appattest';
import { createIntegrityServer } from './server';

function loadIdentity(env: NodeJS.ProcessEnv): AppIdentity | null {
  const teamId = env.APPLE_TEAM_ID;
  const bundleId = env.APPLE_BUNDLE_ID;
  const rootFile = env.APPLE_APP_ATTEST_ROOT_CA_FILE;
  if (!teamId || !bundleId || !rootFile) {
    console.warn(
      'integrity: APPLE_TEAM_ID, APPLE_BUNDLE_ID or APPLE_APP_ATTEST_ROOT_CA_FILE not set; ' +
        'attestation endpoints will answer 503',
    );
    return null;
  }
  return {
    appId: `${teamId}.${bundleId}`,
    rootCaPem: readFileSync(rootFile, 'utf8'),
    allowDevelopment: env.ALLOW_DEVELOPMENT_ATTESTATION === 'true',
  };
}

const token = process.env.INTEGRITY_TOKEN;
if (!token) {
  console.error('integrity: INTEGRITY_TOKEN is required');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8081);
const server = createIntegrityServer({ token, identity: loadIdentity(process.env) });
server.listen(port, () => console.log(`integrity: listening on :${port}`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
