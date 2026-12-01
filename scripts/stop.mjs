import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Service lifecycle only; no user transactions or wallet keys.
const file = path.join(root, 'runtime/control-token');
if (!fs.existsSync(file)) { console.log('No active service control token.'); process.exit(0); }
const token = fs.readFileSync(file, 'utf8').trim();
try {
  const response = await fetch('http://127.0.0.1:8680/api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  if (!response.ok) throw new Error(`Stop rejected: HTTP ${response.status}`);
} catch (error) {
  if (error.cause?.code === 'ECONNREFUSED') { console.log('Service is not running.'); process.exit(0); }
  throw error;
}
for (let attempt = 0; attempt < 250; attempt++) {
  await new Promise(resolve => setTimeout(resolve, 100));
  if (!fs.existsSync(file)) { console.log('Watcher and both local chains stopped; state saved.'); process.exit(0); }
}
throw new Error('Shutdown is taking longer than 25 seconds. Inspect runtime logs before restarting.');
