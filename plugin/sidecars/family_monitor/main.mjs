import { readFileSync } from 'node:fs';
import { SidecarApp, Response } from 'sidecar_sdk';
import { createFamilyService } from './service.mjs';

const app = new SidecarApp();
const service = createFamilyService();
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
app.page('/', () => read('index.html'));
app.api('/styles.css', () => new Response(read('styles.css'), { contentType: 'text/css' }), 'GET');
app.api('/app.js', () => new Response(read('app.js'), { contentType: 'application/javascript' }), 'GET');

app.api('/api/state', service.state, 'GET');
app.api('/api/refresh', service.refresh, 'POST');
app.api('/api/history', service.history, 'GET');
app.api('/api/history/detail', service.historyDetail, 'GET');
app.api('/api/config', service.save, 'POST');
app.api('/api/config/test', service.test, 'POST');
app.api('/api/server/pricing', service.pricing, 'POST');
app.api('/api/server/quota-budget', service.quotaBudget, 'POST');

await app.run();
void service.start();
