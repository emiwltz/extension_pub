export const MODES = Object.freeze({
  SMART: "smart",
  OPENER: "opener"
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  delayMs: 1000,
  autoIntervalMs: 1200,
  maxAutoClicks: 20,
  mode: MODES.SMART
});

const MIN_DELAY_MS = 250;
const MAX_DELAY_MS = 10000;
const MIN_AUTO_INTERVAL_MS = 500;
const MAX_AUTO_INTERVAL_MS = 30000;
const MIN_AUTO_CLICKS = 1;
const MAX_AUTO_CLICKS = 100;

export function normalizeBoundedNumber(value, fallback, min, max) {
  const numericValue = Number(value);

  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.round(numericValue)));
}

export function normalizeDelayMs(value, fallback = DEFAULT_SETTINGS.delayMs) {
  return normalizeBoundedNumber(value, fallback, MIN_DELAY_MS, MAX_DELAY_MS);
}

export function normalizeAutoIntervalMs(value, fallback = DEFAULT_SETTINGS.autoIntervalMs) {
  return normalizeBoundedNumber(
    value,
    fallback,
    MIN_AUTO_INTERVAL_MS,
    MAX_AUTO_INTERVAL_MS
  );
}

export function normalizeMaxAutoClicks(value, fallback = DEFAULT_SETTINGS.maxAutoClicks) {
  return normalizeBoundedNumber(
    value,
    fallback,
    MIN_AUTO_CLICKS,
    MAX_AUTO_CLICKS
  );
}

export function normalizeSettings(settings = {}) {
  const mode = Object.values(MODES).includes(settings.mode)
    ? settings.mode
    : DEFAULT_SETTINGS.mode;

  return {
    ...DEFAULT_SETTINGS,
    ...settings,
    enabled: Boolean(settings.enabled),
    delayMs: normalizeDelayMs(settings.delayMs),
    autoIntervalMs: normalizeAutoIntervalMs(settings.autoIntervalMs),
    maxAutoClicks: normalizeMaxAutoClicks(settings.maxAutoClicks),
    mode
  };
}

export function tabUrl(tab) {
  return tab?.pendingUrl || tab?.url || "";
}

export function safeHostname(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return "";
  }

  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isTransientUrl(rawUrl) {
  if (!rawUrl) {
    return true;
  }

  return [
    "about:blank",
    "about:newtab",
    "chrome://newtab/",
    "edge://newtab/",
    "brave://newtab/",
    "vivaldi://newtab/"
  ].includes(rawUrl);
}

export function hostsRelated(sourceHost, candidateHost) {
  if (!sourceHost || !candidateHost) {
    return false;
  }

  return (
    sourceHost === candidateHost
    || sourceHost.endsWith(`.${candidateHost}`)
    || candidateHost.endsWith(`.${sourceHost}`)
  );
}

export function classifyCandidate({ candidateTab, sourceTab, settings = DEFAULT_SETTINGS }) {
  const normalizedSettings = normalizeSettings(settings);
  const reasons = [];

  if (!candidateTab || !sourceTab) {
    return {
      shouldClose: false,
      confidence: 0,
      reasons: ["missing-tab"]
    };
  }

  const openerMatches = candidateTab.openerTabId === sourceTab.id;

  if (!openerMatches) {
    return {
      shouldClose: false,
      confidence: 0,
      reasons: ["opener-mismatch"]
    };
  }

  reasons.push("opener-match");

  const candidateUrl = tabUrl(candidateTab);
  const sourceUrl = tabUrl(sourceTab);
  const candidateHost = safeHostname(candidateUrl);
  const sourceHost = safeHostname(sourceUrl);
  const transientUrl = isTransientUrl(candidateUrl);
  const sameSite = hostsRelated(sourceHost, candidateHost);
  const newWindow = candidateTab.windowId !== sourceTab.windowId;

  if (transientUrl) {
    reasons.push("transient-url");
  } else if (!candidateHost || !sourceHost) {
    reasons.push("unknown-host");
  } else if (sameSite) {
    reasons.push("same-site");
  } else {
    reasons.push("cross-site");
  }

  if (newWindow) {
    reasons.push("new-window");
  }

  const shouldClose = normalizedSettings.mode === MODES.OPENER
    || transientUrl
    || newWindow
    || (Boolean(candidateHost) && Boolean(sourceHost) && !sameSite);

  const confidence = confidenceFromReasons(reasons, shouldClose);

  return {
    shouldClose,
    confidence,
    reasons,
    candidateHost,
    sourceHost
  };
}

function confidenceFromReasons(reasons, shouldClose) {
  if (!shouldClose) {
    return 0.35;
  }

  let confidence = 0.65;

  if (reasons.includes("cross-site")) {
    confidence += 0.2;
  }

  if (reasons.includes("transient-url")) {
    confidence += 0.15;
  }

  if (reasons.includes("new-window")) {
    confidence += 0.1;
  }

  return Math.min(0.99, Number(confidence.toFixed(2)));
}

export function describeDecision(decision) {
  if (!decision?.reasons?.length) {
    return "No signal";
  }

  return decision.reasons.join(", ");
}
