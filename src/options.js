"use strict";

const delayInput = document.getElementById("delay-input");
const saveBtn = document.getElementById("save-btn");
const status = document.getElementById("status");

async function load() {
  const stored = await chrome.storage.sync.get(CGPT_BULK_SETTINGS_DEFAULTS);
  delayInput.value = stored.deleteThrottleMs;
}

function clamp(value, { min, max }) {
  return Math.min(max, Math.max(min, value));
}

async function save() {
  const limits = CGPT_BULK_SETTINGS_LIMITS.deleteThrottleMs;
  const value = clamp(Number(delayInput.value) || 0, limits);
  delayInput.value = value;
  await chrome.storage.sync.set({ deleteThrottleMs: value });

  status.classList.add("visible");
  setTimeout(() => status.classList.remove("visible"), 1500);
}

saveBtn.addEventListener("click", save);
load();
