import { isConfigured, loadConfig, normalizeServerUrl, saveConfig, testServerConnection } from '../../shared/config.mjs';
import { lockIsHeld, resolveDataDir } from '../../shared/store.mjs';
import {
  clientView, getHistory, getHistoryDetail, syncNow, updateServerPricing, updateServerQuotaBudget,
} from '../../shared/sync_client.mjs';

export function createFamilyService({ env = process.env, dataDir = resolveDataDir(env) } = {}) {
  let timer;
  let interval;
  const sync = (options) => syncNow({ ...options, env, dataDir });
  const backgroundSync = (reason) => sync({ reason }).catch((err) => console.error('[family usage]', err.message));

  function armTimer(config = loadConfig(dataDir)) {
    const next = config.enabled && isConfigured(config) ? config.syncIntervalSec : null;
    if (next === interval) return;
    clearInterval(timer);
    interval = next;
    if (next) timer = setInterval(() => backgroundSync('interval'), next * 1000).unref();
  }

  return {
    start() {
      armTimer();
      return backgroundSync('startup');
    },
    stop() {
      clearInterval(timer);
      interval = undefined;
    },
    state() {
      armTimer();
      const view = clientView(dataDir);
      return { ...view, sync: { ...view.sync, inProgress: lockIsHeld(dataDir, 'sync.lock') } };
    },
    refresh: () => sync({ force: true, reason: 'manual' }),
    history: (data) => getHistory(dataDir, data),
    historyDetail: ({ cycleId }) => getHistoryDetail(dataDir, cycleId),
    async save(data) {
      const config = await saveConfig(dataDir, data);
      armTimer(config);
      const connection = data.test ? await testServerConnection(config.serverUrl, config.groupToken) : null;
      const result = data.sync && config.enabled && isConfigured(config) && (!connection || connection.authenticated)
        ? await sync({ force: true, reason: 'manual' }) : null;
      return { ...clientView(dataDir), connection, syncResult: result?.status || null };
    },
    test(data) {
      const current = loadConfig(dataDir);
      const serverUrl = data.serverUrl ?? current.serverUrl;
      // Reuse the stored token only when testing the server it belongs to.
      let groupToken = data.groupToken;
      if (groupToken === undefined) {
        try {
          if (normalizeServerUrl(serverUrl) === current.serverUrl) groupToken = current.groupToken;
        } catch {
          // The connection test reports malformed URLs in its structured result.
        }
      }
      return testServerConnection(serverUrl, groupToken);
    },
    pricing: (data) => updateServerPricing(dataDir, data),
    quotaBudget: (data) => updateServerQuotaBudget(dataDir, data),
  };
}
