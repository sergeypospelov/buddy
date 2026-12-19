/** @typedef {{ active: boolean, opening: number }} SpeechMouthState */

const openThreshold = 0.016;
const closeThreshold = 0.008;
const fullOpeningLevel = 0.12;

/** @returns {SpeechMouthState} */
export function initialSpeechMouthState() {
  return { active: false, opening: 0 };
}

/** @param {number} rms @param {SpeechMouthState} previous @returns {SpeechMouthState} */
export function updateSpeechMouthState(rms, previous) {
  const level = Number.isFinite(rms) ? Math.max(0, rms) : 0;
  const active = previous.active ? level > closeThreshold : level >= openThreshold;
  const target = active
    ? Math.max(0.25, Math.min(1, (level - closeThreshold) / (fullOpeningLevel - closeThreshold)))
    : 0;
  const smoothing = target > previous.opening ? 0.72 : 0.36;
  let opening = previous.opening + (target - previous.opening) * smoothing;
  if (!active && opening < 0.04) opening = 0;
  return { active, opening };
}
