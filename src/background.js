import {
  DEFAULT_SETTINGS,
  classifyCandidate,
  describeDecision,
  normalizeSettings
} from "./rules.js";

const STORE_DEFAULTS = Object.freeze({
  settings: DEFAULT_SETTINGS,
  sessions: {},
  stats: {
    closedCount: 0,
    lastClosedAt: null,
    lastReason: ""
  },
  events: []
});

const pendingClosures = new Map();
const autoCycles = new Map();
const autoTimers = new Map();

chrome.runtime.onInstalled.addListener(() => {
  refreshBadges().catch(console.warn);
});

chrome.runtime.onStartup.addListener(() => {
  refreshBadges().catch(console.warn);
});

chrome.tabs.onCreated.addListener((tab) => {
  handleCreatedTab(tab).catch(console.warn);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingClosures.delete(tabId);
  stopExecutionLoop(tabId);
  removeSession(tabId).catch(console.warn);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
    updateSessionFromTab(tabId, tab).catch(console.warn);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  updateBadgeForTab(tabId).catch(console.warn);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse({ ok: true, ...response }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});

async function handleCreatedTab(initialTab) {
  const store = await loadStore();
  const settings = normalizeSettings(store.settings);

  if (!settings.enabled || typeof initialTab.openerTabId !== "number") {
    return;
  }

  const session = store.sessions[String(initialTab.openerTabId)];

  if (!session?.enabled) {
    return;
  }

  markAutoCycleOpened(initialTab.openerTabId, initialTab);
  await scheduleCandidateClosure(initialTab, initialTab.openerTabId, settings, session);
}

async function handleMessage(message) {
  switch (message?.type) {
    case "GET_STATUS":
      return getStatus(message.tabId);

    case "SET_SETTINGS":
      return setSettings(message.settings);

    case "SET_ARMED":
      return setArmed(message.tabId, Boolean(message.enabled), Boolean(message.enableGlobal));

    case "SET_AUTO_CONTINUE":
      return setAutoContinue(message.tabId, Boolean(message.enabled));

    case "RUN_EXECUTION":
      return runExecution(message.tabId);

    case "AUTO_CONTINUE_TRIGGER":
      return handleAutoContinueTrigger(message, sender);

    case "AUTO_CONTINUE_FALLBACK":
      return handleAutoContinueFallback(message, sender);

    case "AUTO_CONTINUE_IDLE":
      return handleAutoContinueIdle(message, sender);

    case "RESET_STATS":
      return resetStats();

    default:
      throw new Error("Unknown message");
  }
}

async function getStatus(tabId) {
  const store = await loadStore();
  const activeTab = typeof tabId === "number" ? await safeGetTab(tabId) : null;

  return {
    settings: normalizeSettings(store.settings),
    session: activeTab ? store.sessions[String(activeTab.id)] || null : null,
    stats: store.stats,
    events: store.events,
    activeTab: activeTab ? summarizeTab(activeTab) : null
  };
}

async function setSettings(settingsPatch = {}) {
  const store = await loadStore();
  const settings = normalizeSettings({
    ...store.settings,
    ...settingsPatch
  });
  let sessions = store.sessions;

  if (!settings.enabled) {
    const stoppedAt = new Date().toISOString();
    sessions = Object.fromEntries(
      Object.entries(store.sessions).map(([tabId, session]) => [
        tabId,
        {
          ...session,
          autoEnabled: false,
          autoStoppedAt: stoppedAt,
          autoLastReason: "global-disabled"
        }
      ])
    );
    await Promise.all(
      Object.keys(sessions).map((tabId) => stopAutoContinue(Number(tabId), "global-disabled"))
    );
  }

  await storageSet({ settings, sessions });
  await refreshBadges();

  return { settings };
}

async function setArmed(tabId, enabled, enableGlobal) {
  if (typeof tabId !== "number") {
    throw new Error("Missing active tab");
  }

  const tab = await safeGetTab(tabId);

  if (!tab) {
    throw new Error("Active tab not found");
  }

  const store = await loadStore();
  const sessions = { ...store.sessions };
  let settings = normalizeSettings(store.settings);

  if (enabled) {
    sessions[String(tab.id)] = {
      enabled: true,
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || "",
      title: tab.title || "",
      armedAt: new Date().toISOString(),
      closedCount: sessions[String(tab.id)]?.closedCount || 0
    };

    if (enableGlobal) {
      settings = normalizeSettings({ ...settings, enabled: true });
    }
  } else {
    await stopAutoContinue(tab.id);
    delete sessions[String(tab.id)];
  }

  await storageSet({ sessions, settings });
  await updateBadgeForTab(tab.id);

  return {
    settings,
    session: sessions[String(tab.id)] || null
  };
}

async function setAutoContinue(tabId, enabled) {
  if (typeof tabId !== "number") {
    throw new Error("Missing active tab");
  }

  const tab = await safeGetTab(tabId);

  if (!tab) {
    throw new Error("Active tab not found");
  }

  const store = await loadStore();
  const settings = normalizeSettings({
    ...store.settings,
    enabled: enabled ? true : store.settings.enabled
  });
  const existingSession = store.sessions[String(tab.id)] || {};
  const sessions = {
    ...store.sessions,
    [String(tab.id)]: {
      ...existingSession,
      enabled: true,
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || existingSession.url || "",
      title: tab.title || existingSession.title || "",
      armedAt: existingSession.armedAt || new Date().toISOString(),
      closedCount: existingSession.closedCount || 0,
      autoEnabled: enabled,
      autoClicks: enabled ? 0 : existingSession.autoClicks || 0,
      autoStartedAt: enabled ? new Date().toISOString() : existingSession.autoStartedAt || null,
      autoStoppedAt: enabled ? null : new Date().toISOString(),
      autoLastReason: enabled ? "" : "stopped-by-user"
    }
  };

  await storageSet({ settings, sessions });

  if (enabled) {
    await startExecutionLoop(tab.id, { immediate: true });
  } else {
    await stopAutoContinue(tab.id);
    stopExecutionLoop(tab.id);
  }

  await updateBadgeForTab(tab.id);

  return {
    settings,
    session: sessions[String(tab.id)]
  };
}

async function runExecution(tabId) {
  if (typeof tabId !== "number") {
    throw new Error("Missing active tab");
  }

  const tab = await safeGetTab(tabId);

  if (!tab) {
    throw new Error("Active tab not found");
  }

  const store = await loadStore();
  const settings = normalizeSettings({
    ...store.settings,
    enabled: true
  });
  const existingSession = store.sessions[String(tab.id)] || {};
  const sessions = {
    ...store.sessions,
    [String(tab.id)]: {
      ...existingSession,
      enabled: true,
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || existingSession.url || "",
      title: tab.title || existingSession.title || "",
      armedAt: existingSession.armedAt || new Date().toISOString(),
      closedCount: existingSession.closedCount || 0,
      autoEnabled: true,
      autoClicks: 0,
      autoStartedAt: new Date().toISOString(),
      autoStoppedAt: null,
      autoLastReason: "started-by-button"
    }
  };

  await storageSet({ settings, sessions });
  await updateBadgeForTab(tab.id);
  const result = await startExecutionLoop(tab.id, { immediate: true });

  return {
    settings,
    session: sessions[String(tab.id)],
    result
  };
}

async function stopAutoContinue(tabId, reason = "stopped") {
  await safeSendTabMessage(tabId, {
    type: "AUTO_CONTINUE_STOP",
    reason
  });
}

async function handleAutoContinueTrigger(message, sender) {
  const sourceTab = sender?.tab;

  if (!sourceTab?.id) {
    throw new Error("Missing source tab");
  }

  const store = await loadStore();
  const settings = normalizeSettings(store.settings);
  const session = store.sessions[String(sourceTab.id)];

  if (!settings.enabled || !session?.enabled || !session.autoEnabled) {
    return { stopped: true, reason: "auto-disabled" };
  }

  if ((session.autoClicks || 0) >= settings.maxAutoClicks) {
    await markAutoStopped(sourceTab.id, "max-reached");
    return { stopped: true, reason: "max-reached" };
  }

  const target = normalizeAutoTarget(message.target);

  if (!target.href) {
    await markAutoStopped(sourceTab.id, target.reason || "missing-target");
    return { stopped: true, reason: target.reason || "missing-target" };
  }

  return triggerAutoCycle({
    sourceTab,
    target,
    settings,
    session
  });
}

async function triggerAutoCycle({ sourceTab, target, settings, session }) {
  const nextClickCount = (session.autoClicks || 0) + 1;
  const autoReachedLimit = nextClickCount >= settings.maxAutoClicks;
  const cycleId = `${sourceTab.id}:${Date.now()}:${nextClickCount}`;

  autoCycles.set(sourceTab.id, {
    cycleId,
    href: target.href,
    opened: false,
    sourceTabId: sourceTab.id,
    startedAt: Date.now()
  });
  await updateAutoSession(sourceTab.id, {
    autoClicks: nextClickCount,
    autoLastReason: `clicked ${target.label || target.href}`,
    autoLastTarget: target.href,
    autoStoppedAt: autoReachedLimit ? new Date().toISOString() : null,
    autoEnabled: autoReachedLimit ? false : session.autoEnabled
  });
  const trustedClick = await dispatchTrustedClick(sourceTab.id, target.point);

  return {
    action: trustedClick.ok ? "observe" : "click",
    cycleId,
    fallbackDelayMs: 900,
    nextDelayMs: settings.delayMs + settings.autoIntervalMs,
    stopAfterClick: autoReachedLimit,
    stopped: false,
    reason: trustedClick.ok ? "" : trustedClick.reason,
    target
  };
}

async function handleAutoContinueFallback(message, sender) {
  const sourceTab = sender?.tab;

  if (!sourceTab?.id) {
    throw new Error("Missing source tab");
  }

  const store = await loadStore();
  const settings = normalizeSettings(store.settings);
  const session = store.sessions[String(sourceTab.id)];
  const cycle = autoCycles.get(sourceTab.id);

  if (!settings.enabled || !session?.enabled || !cycle) {
    return { skipped: true, reason: "cycle-not-active" };
  }

  if (cycle.cycleId !== message.cycleId || cycle.opened) {
    return { skipped: true, reason: cycle.opened ? "already-opened" : "cycle-mismatch" };
  }

  const target = normalizeAutoTarget(message.target);

  if (!target.href) {
    await markAutoStopped(sourceTab.id, target.reason || "missing-target");
    return { stopped: true, reason: target.reason || "missing-target" };
  }

  let childTab = null;

  try {
    childTab = await tabsCreate({
      active: true,
      openerTabId: sourceTab.id,
      url: target.href,
      windowId: sourceTab.windowId
    });
  } catch (error) {
    await markAutoStopped(sourceTab.id, "tab-open-failed");
    throw error;
  }

  cycle.opened = true;
  autoCycles.set(sourceTab.id, cycle);
  await updateAutoSession(sourceTab.id, {
    autoLastReason: `fallback-opened ${target.label || target.href}`,
    autoLastTarget: target.href
  });

  if (!pendingClosures.has(childTab.id)) {
    scheduleCandidateClosure(childTab, sourceTab.id, settings, session).catch(console.warn);
  }

  return { openedTabId: childTab.id };
}

async function handleAutoContinueIdle(message, sender) {
  const tabId = sender?.tab?.id;

  if (!tabId) {
    return {};
  }

  await markAutoStopped(tabId, message.reason || "continue-not-found");
  return {};
}

async function startExecutionLoop(tabId, { immediate = false } = {}) {
  stopExecutionLoop(tabId);

  if (immediate) {
    return executeAutoCycle(tabId);
  }

  scheduleNextAutoCycle(tabId, DEFAULT_SETTINGS.autoIntervalMs);
  return { scheduled: true };
}

function stopExecutionLoop(tabId) {
  const timer = autoTimers.get(tabId);

  if (timer) {
    clearTimeout(timer);
    autoTimers.delete(tabId);
  }
}

function scheduleNextAutoCycle(tabId, delayMs) {
  stopExecutionLoop(tabId);
  const timer = setTimeout(() => {
    autoTimers.delete(tabId);
    executeAutoCycle(tabId).catch(console.warn);
  }, Math.max(0, Number(delayMs) || 0));

  autoTimers.set(tabId, timer);
}

async function executeAutoCycle(tabId) {
  const store = await loadStore();
  const settings = normalizeSettings(store.settings);
  const session = store.sessions[String(tabId)];

  if (!settings.enabled || !session?.enabled || !session.autoEnabled) {
    return { stopped: true, reason: "auto-disabled" };
  }

  if ((session.autoClicks || 0) >= settings.maxAutoClicks) {
    await markAutoStopped(tabId, "max-reached");
    return { stopped: true, reason: "max-reached" };
  }

  const sourceTab = await safeGetTab(tabId);

  if (!sourceTab) {
    await markAutoStopped(tabId, "source-tab-missing");
    return { stopped: true, reason: "source-tab-missing" };
  }

  const target = await findContinueTargetInTab(tabId);

  if (!target.href) {
    await markAutoStopped(tabId, target.reason || "continue-not-found");
    return { stopped: true, reason: target.reason || "continue-not-found" };
  }

  const result = await triggerAutoCycle({
    sourceTab,
    target,
    settings,
    session
  });

  scheduleFallbackOpen({
    cycleId: result.cycleId,
    sourceTabId: tabId,
    target,
    settings,
    session,
    delayMs: result.fallbackDelayMs
  });

  if (result.stopAfterClick) {
    await markAutoStopped(tabId, "max-reached");
    return result;
  }

  scheduleNextAutoCycle(tabId, result.nextDelayMs);
  return result;
}

function scheduleFallbackOpen({ cycleId, sourceTabId, target, settings, session, delayMs }) {
  setTimeout(() => {
    openFallbackIfNeeded({
      cycleId,
      sourceTabId,
      target,
      settings,
      session
    }).catch(console.warn);
  }, Math.max(250, Number(delayMs) || 900));
}

async function openFallbackIfNeeded({ cycleId, sourceTabId, target, settings, session }) {
  const cycle = autoCycles.get(sourceTabId);

  if (!cycle || cycle.cycleId !== cycleId || cycle.opened) {
    return { skipped: true };
  }

  const sourceTab = await safeGetTab(sourceTabId);

  if (!sourceTab) {
    await markAutoStopped(sourceTabId, "source-tab-missing");
    return { stopped: true };
  }

  const childTab = await tabsCreate({
    active: true,
    openerTabId: sourceTabId,
    url: target.href,
    windowId: sourceTab.windowId
  });

  cycle.opened = true;
  autoCycles.set(sourceTabId, cycle);
  await updateAutoSession(sourceTabId, {
    autoLastReason: `fallback-opened ${target.label || target.href}`,
    autoLastTarget: target.href
  });

  if (!pendingClosures.has(childTab.id)) {
    scheduleCandidateClosure(childTab, sourceTabId, settings, session).catch(console.warn);
  }

  return { openedTabId: childTab.id };
}

async function markAutoStopped(tabId, reason) {
  await updateAutoSession(tabId, {
    autoEnabled: false,
    autoStoppedAt: new Date().toISOString(),
    autoLastReason: reason
  });
  await stopAutoContinue(tabId, reason);
}

async function updateAutoSession(tabId, patch) {
  const store = await loadStore();
  const session = store.sessions[String(tabId)];

  if (!session) {
    return;
  }

  const sessions = {
    ...store.sessions,
    [String(tabId)]: {
      ...session,
      ...patch
    }
  };

  await storageSet({ sessions });
}

async function resetStats() {
  const stats = {
    closedCount: 0,
    lastClosedAt: null,
    lastReason: ""
  };

  await storageSet({ stats, events: [] });

  return { stats, events: [] };
}

async function updateSessionFromTab(tabId, tab) {
  const store = await loadStore();
  const session = store.sessions[String(tabId)];

  if (!session) {
    return;
  }

  const sessions = {
    ...store.sessions,
    [String(tabId)]: {
      ...session,
      windowId: tab.windowId,
      url: tab.url || session.url || "",
      title: tab.title || session.title || ""
    }
  };

  await storageSet({ sessions });
  await updateBadgeForTab(tabId);
}

async function removeSession(tabId) {
  const store = await loadStore();

  if (!store.sessions[String(tabId)]) {
    return;
  }

  const sessions = { ...store.sessions };
  delete sessions[String(tabId)];
  await storageSet({ sessions });
}

async function recordClosedTab({ candidateTab, sourceTab, decision }) {
  const store = await loadStore();
  const sourceKey = String(sourceTab.id);
  const session = store.sessions[sourceKey];
  const reason = describeDecision(decision);
  const now = new Date().toISOString();
  const sessions = { ...store.sessions };

  if (session) {
    sessions[sourceKey] = {
      ...session,
      closedCount: (session.closedCount || 0) + 1
    };
  }

  const stats = {
    closedCount: (store.stats.closedCount || 0) + 1,
    lastClosedAt: now,
    lastReason: reason
  };
  const events = [
    {
      at: now,
      sourceTitle: sourceTab.title || sourceTab.url || "Source tab",
      sourceUrl: sourceTab.url || "",
      closedTitle: candidateTab.title || candidateTab.url || "Child tab",
      closedUrl: candidateTab.url || candidateTab.pendingUrl || "",
      reason,
      confidence: decision.confidence
    },
    ...store.events
  ].slice(0, 12);

  await storageSet({ sessions, stats, events });
}

async function scheduleCandidateClosure(initialTab, sourceTabId, knownSettings, knownSession) {
  const store = knownSettings && knownSession ? null : await loadStore();
  const settings = knownSettings || normalizeSettings(store.settings);
  const sourceKey = String(sourceTabId);
  const session = knownSession || store.sessions[sourceKey];

  if (!settings.enabled || !session?.enabled) {
    return;
  }

  if (pendingClosures.has(initialTab.id)) {
    return;
  }

  const pendingId = `${initialTab.id}:${Date.now()}`;
  pendingClosures.set(initialTab.id, pendingId);

  await delay(settings.delayMs);

  if (pendingClosures.get(initialTab.id) !== pendingId) {
    return;
  }

  const [candidateTab, sourceTab] = await Promise.all([
    safeGetTab(initialTab.id),
    safeGetTab(sourceTabId)
  ]);

  if (!candidateTab || !sourceTab) {
    pendingClosures.delete(initialTab.id);
    return;
  }

  const sourceSnapshot = {
    ...sourceTab,
    url: session.url || sourceTab.url,
    title: session.title || sourceTab.title
  };
  const candidateSnapshot = {
    ...candidateTab,
    openerTabId: typeof candidateTab.openerTabId === "number"
      ? candidateTab.openerTabId
      : sourceTabId
  };
  const decision = classifyCandidate({
    candidateTab: candidateSnapshot,
    sourceTab: sourceSnapshot,
    settings
  });

  if (!decision.shouldClose) {
    pendingClosures.delete(initialTab.id);
    return;
  }

  await safeRemoveTab(candidateTab.id);
  await focusSourceTab(sourceTab);
  pendingClosures.delete(initialTab.id);
  await recordClosedTab({
    candidateTab,
    sourceTab,
    decision
  });
  clearAutoCycleIfMatched(sourceTabId, candidateTab);
}

async function updateBadgeForTab(tabId) {
  const store = await loadStore();
  const settings = normalizeSettings(store.settings);
  const session = store.sessions[String(tabId)];
  const text = settings.enabled && session?.enabled
    ? session.autoEnabled ? "AUTO" : "ON"
    : "";

  await safeSetBadge(tabId, text);
}

async function refreshBadges() {
  const tabs = await tabsQuery({});

  await Promise.all(tabs.map((tab) => updateBadgeForTab(tab.id)));
}

async function focusSourceTab(tab) {
  await safeUpdateWindow(tab.windowId, { focused: true });
  await safeUpdateTab(tab.id, { active: true });
}

function summarizeTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: tab.url || ""
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markAutoCycleOpened(sourceTabId, tab) {
  const cycle = autoCycles.get(sourceTabId);

  if (!cycle) {
    return;
  }

  const tabUrl = tab.pendingUrl || tab.url || "";

  if (tabUrl && cycle.href && tabUrl !== cycle.href) {
    const cycleHost = safeUrlHost(cycle.href);
    const tabHost = safeUrlHost(tabUrl);

    if (cycleHost && tabHost && cycleHost !== tabHost) {
      return;
    }
  }

  cycle.opened = true;
  autoCycles.set(sourceTabId, cycle);
}

function clearAutoCycleIfMatched(sourceTabId, tab) {
  const cycle = autoCycles.get(sourceTabId);

  if (!cycle) {
    return;
  }

  const tabUrl = tab.pendingUrl || tab.url || "";

  if (!tabUrl || !cycle.href || tabUrl === cycle.href || safeUrlHost(tabUrl) === safeUrlHost(cycle.href)) {
    autoCycles.delete(sourceTabId);
  }
}

function safeUrlHost(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "";
  }
}

async function dispatchTrustedClick(tabId, point) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { ok: false, reason: "missing-click-point" };
  }

  const target = { tabId };

  try {
    await debuggerAttach(target);
    await debuggerSendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      button: "none"
    });
    await debuggerSendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1
    });
    await debuggerSendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1
    });

    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.message || "debug-click-failed" };
  } finally {
    await debuggerDetach(target);
  }
}

async function findContinueTargetInTab(tabId) {
  const results = await scriptingExecute({
    target: { tabId },
    func: () => {
      function normalizeText(value) {
        return String(value || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .trim()
          .replace(/\s+/g, " ")
          .toLowerCase();
      }

      function isVisible(element) {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();

        return (
          style.visibility !== "hidden"
          && style.display !== "none"
          && rect.width > 0
          && rect.height > 0
          && !element.hasAttribute("disabled")
          && element.getAttribute("aria-disabled") !== "true"
        );
      }

      const candidates = [...document.querySelectorAll("a[href], button, [role='button']")]
        .filter(isVisible)
        .map((element) => {
          const href = element.href || element.getAttribute("href") || "";
          const label = normalizeText(element.textContent);
          const className = String(element.className || "");

          return {
            element,
            href,
            label,
            className,
            score: Number(label.includes("continuer")) * 4
              + Number(className.includes("pads-continue-btn")) * 3
              + Number(href.includes("ey43.com/")) * 2
              + Number(element.matches("a[href]"))
          };
        })
        .filter((candidate) => candidate.href && candidate.score > 1)
        .sort((a, b) => b.score - a.score);

      const preferred = candidates[0];

      if (!preferred) {
        return {
          href: "",
          reason: "continue-not-found"
        };
      }

      preferred.element.scrollIntoView({
        block: "center",
        inline: "center"
      });
      const rect = preferred.element.getBoundingClientRect();

      return {
        href: preferred.href,
        label: preferred.label || "continuer",
        point: {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        }
      };
    }
  });
  const target = results?.[0]?.result || {};

  return normalizeAutoTarget(target);
}

function normalizeAutoTarget(target = {}) {
  if (!target.href || typeof target.href !== "string") {
    return { href: "", reason: "missing-href" };
  }

  try {
    const url = new URL(target.href);

    if (!["http:", "https:"].includes(url.protocol)) {
      return { href: "", reason: "unsupported-url" };
    }

    return {
      href: url.href,
      label: typeof target.label === "string" ? target.label.slice(0, 80) : "",
      point: normalizePoint(target.point)
    };
  } catch {
    return { href: "", reason: "invalid-url" };
  }
}

function normalizePoint(point = {}) {
  const x = Number(point.x);
  const y = Number(point.y);

  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }

  return {
    x: Math.max(0, Math.round(x)),
    y: Math.max(0, Math.round(y))
  };
}

function loadStore() {
  return storageGet(STORE_DEFAULTS).then((store) => ({
    settings: normalizeSettings(store.settings),
    sessions: store.sessions || {},
    stats: {
      ...STORE_DEFAULTS.stats,
      ...(store.stats || {})
    },
    events: Array.isArray(store.events) ? store.events : []
  }));
}

function storageGet(defaults) {
  return new Promise((resolve) => {
    chrome.storage.local.get(defaults, resolve);
  });
}

function storageSet(values) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(values, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve();
    });
  });
}

function tabsQuery(queryInfo) {
  return new Promise((resolve, reject) => {
    chrome.tabs.query(queryInfo, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve(tabs);
    });
  });
}

function tabsCreate(createProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(createProperties, (tab) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve(tab);
    });
  });
}

function debuggerAttach(target) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target, "1.3", () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve();
    });
  });
}

function debuggerSendCommand(target, method, commandParams) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, commandParams, (result) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve(result);
    });
  });
}

function debuggerDetach(target) {
  return new Promise((resolve) => {
    chrome.debugger.detach(target, () => resolve());
  });
}

function scriptingExecute(details) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(details, (results) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve(results);
    });
  });
}

function injectAutoContinue(tabId) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      {
        files: ["src/auto_continue.js"],
        target: { tabId }
      },
      () => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }

        resolve();
      }
    );
  });
}

function safeSendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }

      resolve(response);
    });
  });
}

function safeGetTab(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }

      resolve(tab);
    });
  });
}

function safeUpdateTab(tabId, updateProperties) {
  return new Promise((resolve) => {
    chrome.tabs.update(tabId, updateProperties, () => resolve());
  });
}

function safeUpdateWindow(windowId, updateInfo) {
  return new Promise((resolve) => {
    chrome.windows.update(windowId, updateInfo, () => resolve());
  });
}

function safeRemoveTab(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.remove(tabId, () => resolve());
  });
}

function safeSetBadge(tabId, text) {
  return new Promise((resolve) => {
    chrome.action.setBadgeBackgroundColor({ color: "#146c43" }, () => {
      chrome.action.setBadgeText({ tabId, text }, () => resolve());
    });
  });
}
