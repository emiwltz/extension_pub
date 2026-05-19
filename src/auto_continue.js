(() => {
  if (globalThis.__popupWorkflowAssistantAutoContinue) {
    return;
  }

  const state = {
    busy: false,
    running: false,
    settings: null,
    timer: null
  };

  globalThis.__popupWorkflowAssistantAutoContinue = state;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "AUTO_CONTINUE_START") {
      state.running = true;
      state.settings = message.settings || {};
      scheduleTick(0);
      sendResponse({ running: true });
      return false;
    }

    if (message?.type === "AUTO_CONTINUE_STOP") {
      stop();
      sendResponse({ running: false });
      return false;
    }

    return false;
  });

  function scheduleTick(delayMs) {
    clearTimeout(state.timer);

    if (!state.running) {
      return;
    }

    state.timer = setTimeout(runTick, Math.max(0, Number(delayMs) || 0));
  }

  function runTick() {
    if (!state.running || state.busy) {
      return;
    }

    state.busy = true;

    const target = findContinueTarget();

    if (!target.found) {
      chrome.runtime.sendMessage({
        type: "AUTO_CONTINUE_IDLE",
        reason: target.reason
      });
      stop();
      state.busy = false;
      return;
    }

    chrome.runtime.sendMessage({
      type: "AUTO_CONTINUE_TRIGGER",
      target: target.data
    }, (response) => {
      state.busy = false;

      if (chrome.runtime.lastError || !response?.ok || response.stopped) {
        stop();
        return;
      }

      if (response.action === "click") {
        triggerNativeClick(target.element);
        scheduleFallback(response, target.data);
      } else if (response.action === "observe") {
        scheduleFallback(response, target.data);
      }

      if (response.stopAfterClick) {
        return;
      }

      scheduleTick(response.nextDelayMs || nextDelay());
    });
  }

  function triggerNativeClick(element) {
    element.scrollIntoView({
      block: "center",
      inline: "center"
    });
    element.click();
  }

  function scheduleFallback(response, target) {
    if (!response.cycleId) {
      return;
    }

    setTimeout(() => {
      chrome.runtime.sendMessage({
        type: "AUTO_CONTINUE_FALLBACK",
        cycleId: response.cycleId,
        target
      }, () => {
        if (response.stopAfterClick) {
          stop();
        }
      });
    }, Number(response.fallbackDelayMs) || 900);
  }

  function stop() {
    state.running = false;
    state.busy = false;
    clearTimeout(state.timer);
    state.timer = null;
  }

  function nextDelay() {
    const closeDelay = Number(state.settings?.delayMs) || 1000;
    const interval = Number(state.settings?.autoIntervalMs) || 1200;

    return closeDelay + interval;
  }

  function findContinueTarget() {
    const candidates = [...document.querySelectorAll("a[href], button, [role='button']")]
      .filter(isVisible)
      .map((element) => ({
        element,
        href: element.href || element.getAttribute("href") || "",
        label: normalizeText(element.textContent),
        className: String(element.className || "")
      }))
      .map((candidate) => ({
        ...candidate,
        score: Number(candidate.label.includes("continuer")) * 4
          + Number(candidate.className.includes("pads-continue-btn")) * 3
          + Number(candidate.href.includes("ey43.com/")) * 2
          + Number(candidate.element.matches("a[href]"))
      }))
      .filter((candidate) => candidate.href && candidate.score > 1)
      .sort((a, b) => b.score - a.score);

    const preferred = candidates[0];

    if (!preferred) {
      return {
        found: false,
        reason: "continue-not-found"
      };
    }

    preferred.element.scrollIntoView({
      block: "center",
      inline: "center"
    });
    const rect = preferred.element.getBoundingClientRect();

    return {
      found: true,
      element: preferred.element,
      data: {
        found: true,
        href: preferred.href,
        label: preferred.label || "continuer",
        point: {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        }
      }
    };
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

  function normalizeText(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
  }
})();
