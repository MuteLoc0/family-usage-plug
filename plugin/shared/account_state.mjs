import {
  accountProfile, emailMemberId, hashConversationId, readAccounts, safeLabel, writeAccounts,
} from './identity.mjs';
import { parseStatusLineQuota, updateWeeklySnapshots } from './quota_parser.mjs';
import { withStateLock } from './store.mjs';

export function bindAccount(dataDir, email, name) {
  const id = emailMemberId(email);
  if (!id) throw new Error('Enter the email address of your Antigravity account.');
  return withStateLock(dataDir, () => {
    const accounts = readAccounts(dataDir);
    accounts.binding = id;
    accounts.profiles[id] = accountProfile(dataDir, id, accounts.profiles[id], name);
    writeAccounts(dataDir, accounts);
  });
}

export function observeStatusLine(dataDir, input, nowMs = Date.now()) {
  const id = emailMemberId(input?.email);
  if (!id || input.agent_state === 'authenticating') return;
  const conversation = /^[a-z\d_-]{1,120}$/i.test(input.conversation_id || '')
    ? hashConversationId(input.conversation_id) : null;
  const buckets = parseStatusLineQuota(input.quota);
  return withStateLock(dataDir, () => {
    const accounts = readAccounts(dataDir);
    const current = accounts.profiles[id];
    const profile = current?.name
      ? { ...current, tierName: safeLabel(input.plan_tier) || current.tierName || '' }
      : accountProfile(dataDir, id, current, undefined, input.plan_tier);
    // Identical status line updates can fire several times per second.
    const observed = profile.quotaObservedAt;
    const quotaKey = JSON.stringify(buckets);
    if (Object.keys(buckets).length && (!observed || (nowMs >= observed
      && (quotaKey !== profile.quotaKey || nowMs - observed >= 60_000)))) {
      profile.snapshots = updateWeeklySnapshots(profile.snapshots, buckets, nowMs);
      profile.quotaKey = quotaKey;
      profile.quotaObservedAt = nowMs;
    }
    let conversationChanged = false;
    if (conversation) {
      const previous = Object.hasOwn(accounts.conversations, conversation)
        ? accounts.conversations[conversation] : undefined;
      const owner = previous === undefined || previous === id ? id : null;
      if (previous !== owner) {
        accounts.conversations[conversation] = owner;
        conversationChanged = true;
      }
    }
    accounts.profiles[id] = profile;
    if (JSON.stringify(profile) !== JSON.stringify(current) || conversationChanged) {
      const priorSnapshots = current?.snapshots || {};
      const nextSnapshots = profile.snapshots || {};
      const firstPoolSnapshot = Object.keys(nextSnapshots).some((pool) => !priorSnapshots[pool]);
      const resetTransition = Object.entries(nextSnapshots).some(([pool, snapshot]) =>
        snapshot?.reset_confidence === 3 && Boolean(snapshot.last_reset_at)
        && snapshot.last_reset_at !== priorSnapshots[pool]?.last_reset_at);
      const bypassCooldown = !current || firstPoolSnapshot || resetTransition;
      writeAccounts(dataDir, accounts);
      return { changed: true, bypassCooldown };
    }
  }, 100);
}
