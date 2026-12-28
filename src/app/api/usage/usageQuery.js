const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "month", "60d", "all", "custom"]);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseUsageQuery(request) {
  const params = new URL(request.url).searchParams;
  const period = params.get("period") || "7d";
  const keyId = params.get("keyId");
  if (!VALID_PERIODS.has(period)) return { error: "Invalid period" };
  if (keyId !== null && (!keyId.trim() || params.getAll("keyId").length !== 1)) {
    return { error: "Invalid keyId" };
  }
  let range = null;
  if (period === "custom") {
    const start = params.get("start") || "";
    const end = params.get("end") || "";
    if (!DATE_KEY_RE.test(start) || !DATE_KEY_RE.test(end) || start > end) {
      return { error: "Custom period needs start and end dates (YYYY-MM-DD, start <= end)" };
    }
    range = { startKey: start, endKey: end };
  }
  return { period, keyId, range };
}
