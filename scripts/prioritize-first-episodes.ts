/**
 * Retired. Deferring episodes 2+ for 12 hours made public titles look
 * incomplete (for example 10 of 12 episodes). Episode completeness now wins
 * over catalog growth, so this loop must never reshape the verification queue.
 */
console.log(
  JSON.stringify({
    disabled: true,
    reason: "12-hour deferral caused incomplete public episode lists",
  })
);
