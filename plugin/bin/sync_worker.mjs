import { syncNow } from '../shared/sync_client.mjs';

try {
  await syncNow({ reason: process.argv[2] || 'interval', reservation: process.argv[3] || null });
} catch (err) {
  process.stderr.write(err.message + '\n');
  process.exitCode = 1;
}
