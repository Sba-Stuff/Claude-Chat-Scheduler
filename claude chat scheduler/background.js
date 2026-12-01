// Claude Scheduled Message - background service worker (Manifest V3)
//
// At the scheduled time this opens a Claude page, types the message into the
// composer, presses Send, checks that the message really went out, and records
// the outcome (toolbar badge + notification + "Last run" panel in the popup).

const ALARM_NAME = "scheduled-message";
let busy = false;

/* ------------------------------------------------------------------ */
/* Small helpers                                                        */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function notify(title, message) {
  chrome.notifications.create(
    {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title,
      message,
      priority: 2
    },
    () => void chrome.runtime.lastError
  );
}

/* ------------------------------------------------------------------ */
/* Alarm restore (browser restart / extension reload)                   */
/* ------------------------------------------------------------------ */

async function restoreAlarm() {
  const { scheduledJob } = await chrome.storage.local.get("scheduledJob");

  if (!scheduledJob) {
    setBadge("");
    return;
  }

  await chrome.alarms.create(ALARM_NAME, {
    when: Math.max(scheduledJob.time, Date.now() + 3000)
  });
  setBadge("ON", "#2e7d32");
}

chrome.runtime.onInstalled.addListener(restoreAlarm);
chrome.runtime.onStartup.addListener(restoreAlarm);

/* ------------------------------------------------------------------ */
/* Tab handling                                                         */
/* ------------------------------------------------------------------ */

async function openClaudeTab(url) {
  let tab;

  try {
    tab = await chrome.tabs.create({ url, active: true });
  } catch (error) {
    // For example: Chrome is running but has no open window.
    const win = await chrome.windows.create({ url, focused: true });
    tab = win.tabs && win.tabs[0];
  }

  if (!tab || tab.id == null) {
    throw new Error("Could not open a tab.");
  }

  try {
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch (_) {
    /* not important */
  }

  return tab;
}

// Polling is simpler and more reliable than juggling onUpdated listeners.
async function waitForTabComplete(tabId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let lastUrl = "";

  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId); // throws if the tab was closed
    lastUrl = tab.url || tab.pendingUrl || lastUrl;

    if (tab.status === "complete" && /^https:\/\/claude\.ai\//.test(tab.url || "")) {
      return tab;
    }

    await sleep(500);
  }

  throw new Error(
    "Page load timed out (last URL: " + (lastUrl || "unknown") + ")."
  );
}

/* ------------------------------------------------------------------ */
/* The part that runs INSIDE the Claude page                            */
/* ------------------------------------------------------------------ */

// <<PAGE_ROUTINE_START>>
async function pageSendRoutine(message, options) {
  // IMPORTANT: Chrome copies this function into the Claude page, so it has to
  // be completely self-contained (no references to anything outside of it).
  // It never throws: it always returns { ok, error?, note?, log }.
  const opts = Object.assign({ dryRun: false }, options || {});
  const t0 = Date.now();
  const log = [];
  const note = (text) =>
    log.push(((Date.now() - t0) / 1000).toFixed(1) + "s  " + text);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Letters and digits only. Tolerant of the editor changing quotes, dashes,
  // "..." or whitespace, but still catches a missing or doubled message.
  const squash = (s) =>
    String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const wanted = squash(message);

  async function waitFor(check, timeoutMs, intervalMs) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let value = null;
      try {
        value = check();
      } catch (_) {
        value = null;
      }
      if (value) return value;
      if (Date.now() >= end) return null;
      await sleep(intervalMs || 250);
    }
  }

  /* ---------- finding things on the page ---------- */

  // The selectors come from the composer HTML of claude.ai. If Claude changes
  // its markup, this list and the send-button list below are the places to fix.
  const COMPOSER_SELECTORS = [
    '[data-testid="chat-input"][contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"][role="textbox"]',
    'div.ProseMirror[contenteditable="true"]',
    'textarea[data-testid="chat-input"]',
    '[contenteditable="true"]',
    "textarea"
  ];

  const SEND_SELECTORS = [
    'button[data-testid="chat-input-send"]',
    'button[aria-label="Send message"]',
    'button[aria-label^="Send"]'
  ];

  function findComposer() {
    for (const selector of COMPOSER_SELECTORS) {
      const matches = Array.from(document.querySelectorAll(selector));
      if (!matches.length) continue;
      const shown = matches.filter((el) => el.getClientRects().length > 0);
      return shown[0] || matches[0];
    }
    return null;
  }

  const isTextField = (el) =>
    !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT");

  function composerText(el) {
    if (!el) return "";
    if (isTextField(el)) return el.value || "";
    return el.innerText || el.textContent || "";
  }

  function hasMessage(el) {
    const text = composerText(el).replace(/\s+/g, " ").trim();
    if (!text) return false;
    return wanted ? squash(text).includes(wanted) : true;
  }

  function findSendButton(composer) {
    const scopes = [];
    if (composer && composer.closest) {
      const scope = composer.closest('[data-cds="ChatComposer"], form, fieldset');
      if (scope) scopes.push(scope);
    }
    scopes.push(document);

    for (const scope of scopes) {
      for (const selector of SEND_SELECTORS) {
        const button = scope.querySelector(selector);
        if (button) return button;
      }
    }
    return null;
  }

  const canClick = (button) =>
    !!button &&
    button.isConnected &&
    !button.disabled &&
    button.getAttribute("aria-disabled") !== "true";

  const readyToSend = () => {
    const composer = findComposer();
    return !!composer && hasMessage(composer) && canClick(findSendButton(composer));
  };

  /* ---------- putting the text into the editor ---------- */

  function focusAndSelectAll(el) {
    el.focus();
    if (isTextField(el)) {
      el.select();
      return;
    }
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // 1) Behaves like a person typing: the editor itself processes the input, so
  //    its internal state (and therefore the Send button) updates. New lines
  //    use Shift+Enter semantics (insertLineBreak); a plain Enter would send.
  function typeWithExecCommand(el, text) {
    focusAndSelectAll(el); // replaces any saved draft
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) document.execCommand("insertLineBreak");
      if (lines[i]) document.execCommand("insertText", false, lines[i]);
    }
  }

  // 2) Fake a paste; rich-text editors handle this through their own code.
  function pasteText(el, text) {
    focusAndSelectAll(el);
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true
      })
    );
  }

  // 3) Last resort: edit the DOM directly and hope the editor notices.
  function replaceDom(el, text) {
    focusAndSelectAll(el);

    if (isTextField(el)) {
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }

    const paragraphs = text.split(/\r?\n/).map((line) => {
      const p = document.createElement("p");
      if (line) p.textContent = line;
      else p.appendChild(document.createElement("br"));
      return p;
    });
    el.replaceChildren(...paragraphs);
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text
      })
    );
  }

  const STRATEGIES = [
    ["typing (execCommand)", typeWithExecCommand],
    ["paste event", pasteText],
    ["direct DOM edit", replaceDom]
  ];

  async function insertMessage() {
    for (let round = 1; round <= 2; round++) {
      for (const [name, strategy] of STRATEGIES) {
        const composer = findComposer();
        if (!composer) {
          note("message box disappeared, waiting for it");
          await sleep(1000);
          continue;
        }

        try {
          strategy(composer, message);
        } catch (error) {
          note(name + " threw: " + (error && error.message));
          continue;
        }

        if (await waitFor(readyToSend, 3500, 150)) {
          // Make sure a late re-render / draft restore does not wipe it again.
          await sleep(800);
          if (readyToSend()) {
            note("message inserted via " + name + "; Send is enabled");
            return true;
          }
          note(name + ": the text vanished again after 0.8 s (page re-rendered?)");
        } else {
          const current = findComposer();
          note(
            name +
              ": text " +
              (current && hasMessage(current) ? "is in the box" : "did NOT land in the box") +
              ", Send is " +
              (canClick(findSendButton(current)) ? "enabled" : "still disabled")
          );
        }
      }
    }
    return false;
  }

  /* ---------- confirming that it was really sent ---------- */

  const stopSelector = 'button[aria-label*="Stop" i]';

  function pressEnter(el) {
    el.focus();
    const init = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent("keydown", init));
    el.dispatchEvent(new KeyboardEvent("keypress", init));
    el.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function pageHints() {
    const parts = [
      "page " + location.pathname +
        ", title " + JSON.stringify(document.title) +
        ", tab " + document.visibilityState
    ];
    const text = (document.body && document.body.innerText) || "";
    const match = text.match(
      /[^\n]{0,60}(usage limit|limit reached|reached (?:your|the)[^\n]{0,25}limit|hit (?:your|the)[^\n]{0,25}limit|resets? (?:at|in|on)|try again (?:in|after|at|later)|too many requests|rate limit)[^\n]{0,80}/i
    );
    if (match) {
      parts.push("page text that may explain it: " + JSON.stringify(match[0].trim()));
    }
    return parts.join(" | ");
  }

  const failure = (error) => ({ ok: false, error, log });

  /* ---------- the actual sequence ---------- */

  note("page script started (" + location.pathname + ", tab " + document.visibilityState + ")");

  // 1. Wait for the message box.
  if (!(await waitFor(findComposer, 60000, 500))) {
    return failure("Claude's message box did not appear within 60 s. " + pageHints());
  }
  note("message box found");

  // 2. Give the app time to finish starting (it may re-render the box or
  //    restore a saved draft right after it first appears).
  await sleep(2500);

  // 3. Type the message in.
  if (!(await insertMessage())) {
    return failure(
      "Could not get the message into Claude's box with Send enabled. " + pageHints()
    );
  }

  if (opts.dryRun) {
    note("dry run: Send was NOT clicked");
    return { ok: true, note: "dry run - text typed, Send not clicked", log };
  }

  // 4. Click Send, then check that something actually happened.
  const startPath = location.pathname;
  const stopWasVisible = !!document.querySelector(stopSelector);

  function sendEvidence() {
    const composer = findComposer();
    if (!composer) return "message box was replaced";
    if (location.pathname !== startPath && /^\/chat\//.test(location.pathname)) {
      return "moved to the new chat page";
    }
    if (!stopWasVisible && document.querySelector(stopSelector)) {
      return "Claude started answering (Stop button visible)";
    }
    if (!hasMessage(composer)) return "message box was cleared";
    return null;
  }

  const button = findSendButton(findComposer());
  note("clicking Send");
  button.click();

  let evidence = await waitFor(sendEvidence, 8000, 200);

  if (!evidence) {
    // The click did nothing visible. Only if the text is still sitting in the
    // box (so nothing was sent) try Enter, which is Claude's Send shortcut.
    const composer = findComposer();
    if (composer && hasMessage(composer)) {
      note("no sign that the click worked; pressing Enter in the message box");
      pressEnter(composer);
      evidence = await waitFor(sendEvidence, 8000, 200);
    }
  }

  if (!evidence) {
    return failure("Send was clicked but the message never left the box. " + pageHints());
  }

  note("sent: " + evidence);
  return { ok: true, note: evidence, log };
}
// <<PAGE_ROUTINE_END>>

/* ------------------------------------------------------------------ */
/* Running a job and reporting the result                               */
/* ------------------------------------------------------------------ */

async function runJob(job, source) {
  if (busy) return;
  busy = true;

  const run = {
    source,
    url: job.url,
    startedAt: Date.now(),
    dryRun: !!job.dryRun,
    status: "running",
    detail: "",
    log: []
  };

  await chrome.storage.local.set({ lastRun: run });
  setBadge("...", "#1565c0");

  // Keep the service worker alive for the whole run (Chrome stops idle
  // service workers after ~30 s; any extension API call resets that timer).
  const keepAlive = setInterval(
    () => chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError),
    20000
  );

  try {
    const tab = await openClaudeTab(job.url);
    await waitForTabComplete(tab.id);

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageSendRoutine,
      args: [job.message, { dryRun: !!job.dryRun }]
    });

    const result = results && results[0] && results[0].result;

    if (!result) {
      throw new Error(
        "The page script returned nothing (the page probably navigated or the tab was closed while it was working)."
      );
    }

    run.log = result.log || [];
    if (result.ok) {
      run.status = job.dryRun ? "dry-run-ok" : "sent";
      run.detail = result.note || "";
    } else {
      run.status = "failed";
      run.detail = result.error || "Unknown failure.";
    }
  } catch (error) {
    run.status = "failed";
    run.detail = String((error && error.message) || error);
  } finally {
    clearInterval(keepAlive);
    busy = false;
  }

  run.finishedAt = Date.now();
  await chrome.storage.local.set({ lastRun: run });

  const preview = job.message.length > 70 ? job.message.slice(0, 70) + "..." : job.message;

  if (run.status === "sent") {
    setBadge("OK", "#2e7d32");
    notify("Claude message sent", preview);
  } else if (run.status === "dry-run-ok") {
    setBadge("OK", "#ef6c00");
    notify("Dry run OK (nothing was sent)", "The text was typed and Send was enabled.");
  } else {
    setBadge("ERR", "#c62828");
    notify("Scheduled Claude message FAILED", run.detail.slice(0, 200));
  }

  console.log("[Claude scheduler] run finished:", run);
}

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;

  const { scheduledJob: job } = await chrome.storage.local.get("scheduledJob");
  if (!job) return;

  // Remove the stored job first so it can never run twice.
  await chrome.storage.local.remove("scheduledJob");
  await runJob(job, "schedule");
});

// "Test now" button in the popup.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "run-now" && message.job) {
    runJob(message.job, "test");
    sendResponse({ started: true });
  }
});
