import { readFile, appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const account = 'c12bce427a48c6bab79e16bfddbcaa2f';
const worker = 'jolly-mountain-570d';
const panel = 'https://rowan.rowanwebber.dpdns.org';
const apiBase = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}`;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error('Cloudflare deployment secret is missing');

async function api(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(180000),
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    const codes = (result.errors || []).map(error => error.code).join(', ');
    throw new Error(`Cloudflare API ${response.status}, error codes ${codes}`);
  }
  return result.result;
}

async function verifyPanel(expectedVersion, admin) {
  const login = await fetch(`${panel}/login`, {
    method: 'POST',
    body: new URLSearchParams({ password: admin }),
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  if (!cookie) throw new Error('Panel login did not establish a session');
  const configResponse = await fetch(`${panel}/admin/config.json`, {
    headers: { Cookie: cookie }, signal: AbortSignal.timeout(30000),
  });
  if (!configResponse.ok) throw new Error('Panel configuration check failed');
  const config = await configResponse.json();
  const uuid = config.UUID || config.uuid;
  if (!uuid) throw new Error('Panel configuration did not contain a UUID');
  const response = await fetch(`${panel}/version?uuid=${encodeURIComponent(uuid)}&_t=${Date.now()}`, {
    headers: { Cookie: cookie }, signal: AbortSignal.timeout(30000),
  });
  const version = await response.json();
  if (String(version.Version).replace(/^v?2\.1\./, '') !== expectedVersion) {
    throw new Error('Live panel version does not match the upstream changelog');
  }
}

const source = await readFile('_worker.js');
const changelog = await readFile('CHANGELOG', 'utf8');
const expectedVersion = changelog.match(/^##\s+\[2\.1\.(\d+)\]/m)?.[1];
if (!expectedVersion) throw new Error('Cannot identify upstream version');
const sourceHash = createHash('sha256').update(source).digest('hex');
const message = `Auto-update edgetunnel v2.1.${expectedVersion} sha256:${sourceHash}`;
const deployments = await api('/deployments');
const previous = deployments.deployments[0];
if (!previous?.versions?.length) throw new Error('No rollback deployment is available');
const settings = await api('/settings');
const admin = settings.bindings.find(binding => binding.name === 'ADMIN')?.text;
if (!admin) throw new Error('Existing administrator binding is unavailable');

if (previous.annotations?.['workers/message'] === message) {
  await verifyPanel(expectedVersion, admin);
  console.log(`Already deployed and verified v2.1.${expectedVersion}`);
} else {
  const metadata = {
    main_module: 'worker.mjs',
    bindings: settings.bindings,
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags || [],
    usage_model: settings.usage_model,
    tags: settings.tags || [],
    tail_consumers: settings.tail_consumers || [],
    logpush: settings.logpush,
    annotations: { 'workers/message': message },
  };
  if (settings.placement) metadata.placement = settings.placement;
  if (settings.observability) metadata.observability = settings.observability;
  if (settings.limits) metadata.limits = settings.limits;
  const upload = new FormData();
  upload.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  upload.set('worker.mjs', new Blob([source], { type: 'application/javascript+module' }), 'worker.mjs');
  await api('', { method: 'PUT', body: upload });
  let verified = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    await delay(5000);
    try {
      await verifyPanel(expectedVersion, admin);
      verified = true;
      break;
    } catch {
      console.log(`Waiting for panel verification (${attempt + 1}/6)`);
    }
  }
  if (!verified) {
    await api('/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategy: 'percentage', versions: previous.versions,
        annotations: { 'workers/message': 'Automatic rollback after panel verification failed' },
      }),
    });
    throw new Error('Panel verification failed. Previous deployment restored');
  }
  console.log(`Deployed and verified v2.1.${expectedVersion}`);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY,
    `Updated panel to **v2.1.${expectedVersion}** and verified its authenticated version endpoint.\n\n[Open panel](${panel}/admin)\n`);
}
