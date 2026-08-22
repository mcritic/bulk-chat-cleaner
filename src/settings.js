"use strict";

/**
 * Shared between content.js and options.js so both sides agree on defaults
 * and the storage key without duplicating either.
 */
const CGPT_BULK_SETTINGS_DEFAULTS = {
  deleteThrottleMs: 50,
};

const CGPT_BULK_SETTINGS_LIMITS = {
  deleteThrottleMs: { min: 0, max: 5000 },
};
