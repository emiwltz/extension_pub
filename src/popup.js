const elements = {
  enabled: document.querySelector("#enabledInput"),
  armed: document.querySelector("#armedInput"),
  auto: document.querySelector("#autoInput"),
  statusPill: document.querySelector("#statusPill"),
  tabLabel: document.querySelector("#tabLabel"),
  autoLabel: document.querySelector("#autoLabel"),
  delayRange: document.querySelector("#delayRange"),
  delayInput: document.querySelector("#delayInput"),
  autoIntervalInput: document.querySelector("#autoIntervalInput"),
  maxAutoClicksInput: document.querySelector("#maxAutoClicksInput"),
  mode: document.querySelector("#modeInput"),
  launchButton: document.querySelector("#launchButton"),
  closedCount: document.querySelector("#closedCount"),
  autoCount: document.querySelector("#autoCount"),
  resetButton: document.querySelector("#resetButton"),
  eventsList: document.querySelector("#eventsList"),
  message: document.querySelector("#message")
};

let activeTab = null;
let hydrated = false;

document.addEventListener("DOMContentLoaded", hydrate);

elements.enabled.addEventListener("change", async () => {
  await saveSettings({ enabled: elements.enabled.checked });
});

elements.armed.addEventListener("change", async () => {
  if (!activeTab) {
    return;
  }

  await sendMessage({
    type: "SET_ARMED",
    tabId: activeTab.id,
    enabled: elements.armed.checked,
    enableGlobal: elements.armed.checked
  });
  await hydrate();
});

elements.auto.addEventListener("change", async () => {
  if (!activeTab) {
    return;
  }

  await sendMessage({
    type: "SET_AUTO_CONTINUE",
    tabId: activeTab.id,
    enabled: elements.auto.checked
  });
  await hydrate();
});

elements.launchButton.addEventListener("click", async () => {
  if (!activeTab) {
    return;
  }

  elements.launchButton.disabled = true;
  setMessage("Lancement en cours...");

  try {
    await sendMessage({
      type: "RUN_EXECUTION",
      tabId: activeTab.id
    });
    setMessage("Execution lancee sur cet onglet.");
    await hydrate();
  } catch (error) {
    setMessage(error.message);
  } finally {
    elements.launchButton.disabled = false;
  }
});

elements.delayRange.addEventListener("input", () => {
  elements.delayInput.value = elements.delayRange.value;
});

elements.delayRange.addEventListener("change", async () => {
  await saveSettings({ delayMs: Number(elements.delayRange.value) });
});

elements.delayInput.addEventListener("change", async () => {
  await saveSettings({ delayMs: Number(elements.delayInput.value) });
});

elements.autoIntervalInput.addEventListener("change", async () => {
  await saveSettings({ autoIntervalMs: Number(elements.autoIntervalInput.value) });
});

elements.maxAutoClicksInput.addEventListener("change", async () => {
  await saveSettings({ maxAutoClicks: Number(elements.maxAutoClicksInput.value) });
});

elements.mode.addEventListener("change", async () => {
  await saveSettings({ mode: elements.mode.value });
});

elements.resetButton.addEventListener("click", async () => {
  const response = await sendMessage({ type: "RESET_STATS" });
  renderStats(response.stats, response.events);
  setMessage("Compteur remis a zero.");
});

async function hydrate() {
  try {
    activeTab = await getActiveTab();
    const status = await sendMessage({
      type: "GET_STATUS",
      tabId: activeTab?.id
    });

    renderStatus(status);
    hydrated = true;
  } catch (error) {
    setMessage(error.message);
  }
}

async function saveSettings(settings) {
  if (!hydrated) {
    return;
  }

  try {
    const response = await sendMessage({
      type: "SET_SETTINGS",
      settings
    });
    renderSettings(response.settings);
    await hydrate();
  } catch (error) {
    setMessage(error.message);
  }
}

function renderStatus(status) {
  renderSettings(status.settings);
  renderTab(status.activeTab, status.session, status.settings);
  renderStats(status.stats, status.events);
  setMessage(status.session?.autoEnabled
    ? "Auto-continuer tourne sur cet onglet."
    : status.settings.enabled
      ? "Pret a surveiller les onglets armes."
    : "Active l'automatisation puis arme l'onglet source.");
}

function renderSettings(settings) {
  elements.enabled.checked = Boolean(settings.enabled);
  elements.delayRange.value = settings.delayMs;
  elements.delayInput.value = settings.delayMs;
  elements.autoIntervalInput.value = settings.autoIntervalMs;
  elements.maxAutoClicksInput.value = settings.maxAutoClicks;
  elements.mode.value = settings.mode;
}

function renderTab(tab, session, settings) {
  const active = Boolean(session?.enabled && elements.enabled.checked);
  const autoActive = Boolean(active && session?.autoEnabled);

  elements.armed.checked = Boolean(session?.enabled);
  elements.armed.disabled = !tab;
  elements.auto.checked = Boolean(active && session?.autoEnabled);
  elements.auto.disabled = !tab;
  elements.launchButton.disabled = !tab;
  elements.statusPill.textContent = autoActive ? "Auto" : active ? "Actif" : "Inactif";
  elements.statusPill.classList.toggle("is-active", active);
  elements.tabLabel.textContent = tab
    ? compactTitle(tab.title || tab.url || "Onglet sans titre")
    : "Aucun onglet actif detecte.";
  elements.autoLabel.textContent = autoActive
    ? `${session.autoClicks || 0}/${settings.maxAutoClicks} ouverture(s)`
    : "Ouvre Continuer en boucle controlee.";
  elements.autoCount.textContent = `${session?.autoClicks || 0} cycle(s) auto`;
}

function renderStats(stats, events = []) {
  elements.closedCount.textContent = String(stats?.closedCount || 0);
  elements.eventsList.replaceChildren(...events.map(renderEvent));

  if (!events.length) {
    const empty = document.createElement("li");
    empty.className = "event-meta";
    empty.textContent = "Aucune fermeture pour le moment.";
    elements.eventsList.append(empty);
  }
}

function renderEvent(event) {
  const item = document.createElement("li");
  const title = document.createElement("span");
  const meta = document.createElement("span");
  const time = event.at ? new Date(event.at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  }) : "";

  title.className = "event-title";
  title.textContent = compactTitle(event.closedTitle || event.closedUrl || "Onglet ferme");
  meta.className = "event-meta";
  meta.textContent = `${time} - ${event.reason || "fermeture automatique"}`;

  item.append(title, meta);
  return item;
}

function compactTitle(value) {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

function setMessage(message) {
  elements.message.textContent = message || "";
}

function getActiveTab() {
  return new Promise((resolve, reject) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      resolve(tabs[0] || null);
    });
  });
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }

      if (!response?.ok) {
        reject(new Error(response?.error || "Extension error"));
        return;
      }

      resolve(response);
    });
  });
}
