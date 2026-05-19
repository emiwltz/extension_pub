import test from "node:test";
import assert from "node:assert/strict";
import {
  MODES,
  classifyCandidate,
  hostsRelated,
  normalizeDelayMs,
  normalizeSettings
} from "../src/rules.js";

const sourceTab = {
  id: 10,
  windowId: 1,
  url: "https://example.com/watch"
};

test("normalizes unsafe settings", () => {
  assert.deepEqual(normalizeSettings({ enabled: 1, delayMs: -50, mode: "unknown" }), {
    autoIntervalMs: 1200,
    enabled: true,
    delayMs: 250,
    maxAutoClicks: 20,
    mode: MODES.SMART
  });
  assert.equal(normalizeDelayMs(120000), 10000);
});

test("keeps tabs that were not opened by the armed source tab", () => {
  const decision = classifyCandidate({
    sourceTab,
    candidateTab: {
      id: 20,
      openerTabId: 99,
      windowId: 1,
      url: "https://ads.example"
    }
  });

  assert.equal(decision.shouldClose, false);
  assert.deepEqual(decision.reasons, ["opener-mismatch"]);
});

test("closes cross-site child tabs in smart mode", () => {
  const decision = classifyCandidate({
    sourceTab,
    candidateTab: {
      id: 20,
      openerTabId: 10,
      windowId: 1,
      url: "https://ads.example/campaign"
    }
  });

  assert.equal(decision.shouldClose, true);
  assert.match(decision.reasons.join(","), /cross-site/);
});

test("closes transient child tabs before their redirect settles", () => {
  const decision = classifyCandidate({
    sourceTab,
    candidateTab: {
      id: 20,
      openerTabId: 10,
      windowId: 1,
      url: "about:blank"
    }
  });

  assert.equal(decision.shouldClose, true);
  assert.match(decision.reasons.join(","), /transient-url/);
});

test("keeps same-site child tabs in smart mode", () => {
  const decision = classifyCandidate({
    sourceTab,
    candidateTab: {
      id: 20,
      openerTabId: 10,
      windowId: 1,
      url: "https://www.example.com/details"
    }
  });

  assert.equal(decision.shouldClose, false);
  assert.match(decision.reasons.join(","), /same-site/);
});

test("opener mode closes every child tab from the armed source", () => {
  const decision = classifyCandidate({
    sourceTab,
    settings: { mode: MODES.OPENER, enabled: true, delayMs: 1500 },
    candidateTab: {
      id: 20,
      openerTabId: 10,
      windowId: 1,
      url: "https://www.example.com/details"
    }
  });

  assert.equal(decision.shouldClose, true);
});

test("related host detection handles subdomains", () => {
  assert.equal(hostsRelated("example.com", "cdn.example.com"), true);
  assert.equal(hostsRelated("player.example.com", "example.com"), true);
  assert.equal(hostsRelated("example.com", "example.net"), false);
});
