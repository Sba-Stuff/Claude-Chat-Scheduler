const timeInput = document.getElementById("time");
const urlInput = document.getElementById("url");
const messageInput = document.getElementById("message");
const dryRunInput = document.getElementById("dryrun");
const statusEl = document.getElementById("status");
const lastRunEl = document.getElementById("lastRun");
const logEl = document.getElementById("log");

function toLocalInputValue(timestamp) {
  const date = new Date(timestamp);
  const local = new Date(
    timestamp - date.getTimezoneOffset() * 60000
  );
  return local.toISOString().slice(0, 16);
}

// Returns { job } or { error }.
function readForm({ needsFutureTime }) {
  let parsed;
  try {
    parsed = new URL(urlInput.value);
  } catch {
    return { error: "Enter a valid URL." };
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "claude.ai" ||
    !messageInput.value.trim()
  ) {
    return { error: "Use a Claude HTTPS URL and enter a message." };
  }

  const job = {
    time: new Date(timeInput.value).getTime(),
    url: parsed.href,
    message: messageInput.value,
    dryRun: dryRunInput.checked
  };

  if (needsFutureTime && (!timeInput.value || job.time <= Date.now())) {
    return { error: "Choose a future date and time." };
  }

  return { job };
}

function renderLastRun(run) {
  if (!run) {
    lastRunEl.className = "";
    lastRunEl.textContent = "No run yet.";
    logEl.textContent = "";
    return;
  }

  const labels = {
    running: "Running...",
    sent: "SENT",
    failed: "FAILED",
    "dry-run-ok": "Dry run OK (nothing was sent)"
  };

  const when = new Date(run.finishedAt || run.startedAt).toLocaleString();

  lastRunEl.className = "run-" + run.status;
  lastRunEl.textContent =
    (labels[run.status] || run.status) +
    " - " + when +
    (run.source === "test" ? " (test)" : "") +
    (run.detail ? "\n" + run.detail : "");

  logEl.textContent = (run.log || []).join("\n");
}

document.getElementById("schedule").addEventListener(
  "click", async () => {
    const { job, error } = readForm({ needsFutureTime: true });

    if (error) {
      statusEl.textContent = error;
      return;
    }

    try {
      await chrome.storage.local.set({ scheduledJob: job });

      await chrome.alarms.create("scheduled-message", {
        when: job.time
      });

      chrome.action.setBadgeText({ text: "ON" });
      chrome.action.setBadgeBackgroundColor({ color: "#2e7d32" });

      statusEl.textContent =
        "Scheduled for " +
        new Date(job.time).toLocaleString() +
        (job.dryRun ? " (dry run)" : "");
    } catch (err) {
      statusEl.textContent = "Error: " + err.message;
    }
  }
);

document.getElementById("test").addEventListener(
  "click", async () => {
    const { job, error } = readForm({ needsFutureTime: false });

    if (error) {
      statusEl.textContent = error;
      return;
    }

    await chrome.runtime.sendMessage({ type: "run-now", job });
    statusEl.textContent =
      "Test started: a Claude tab is opening. " +
      "The result will appear below and in a notification.";
  }
);

document.getElementById("cancel").addEventListener(
  "click", async () => {
    await chrome.alarms.clear("scheduled-message");
    await chrome.storage.local.remove("scheduledJob");
    chrome.action.setBadgeText({ text: "" });
    statusEl.textContent = "Schedule cancelled.";
  }
);

// Show the saved schedule and the result of the last run.
chrome.storage.local.get(["scheduledJob", "lastRun"], ({ scheduledJob, lastRun }) => {
  if (scheduledJob) {
    timeInput.value = toLocalInputValue(scheduledJob.time);
    urlInput.value = scheduledJob.url;
    messageInput.value = scheduledJob.message;
    dryRunInput.checked = !!scheduledJob.dryRun;
    statusEl.textContent =
      "Scheduled for " + new Date(scheduledJob.time).toLocaleString();
  }
  renderLastRun(lastRun);
});

// Live updates while the popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.lastRun) {
    renderLastRun(changes.lastRun.newValue);
  }
});
