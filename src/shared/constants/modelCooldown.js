export const DEFAULT_MODEL_COOLDOWN_STATUSES = Object.freeze([429, 404, 502, 503]);

export function validModelCooldownStatuses(value) {
  return Array.isArray(value) && value.length <= 200 &&
    value.every(code => Number.isInteger(code) && code >= 400 && code <= 599);
}
