import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings, updateSettings } from "@/lib/localDb";
import {
  ensurePasswordReady,
  getTokenVersion,
  setDashboardAuthCookie,
  verifyStoredPassword,
} from "@/lib/auth/dashboardSession";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { DATA_FILE } from "@/lib/db/paths.js";
import { apiErrorResponse } from "@/lib/apiError.js";
import { checkSsoOnlyGate, SSO_ONLY_MODES } from "@/lib/auth/ssoTestGate.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915).
// ssoLastTestOk is server-managed (SSO test gate) — a client must never be
// able to forge a test pass through PATCH.
const PROTECTED_SETTING_KEYS = ["password", "passwordMustChange", "tokenVersion", "mitmSudoEncrypted", "ssoLastTestOk", "internalApiKey"];

export async function GET() {
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, mitmSudoEncrypted, internalApiKey, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    // opt44: the SSO test-pass fingerprint is server-managed — never expose
    // it through the dashboard API. databasePath is the real server-side
    // location (fixes the hardcoded "~/.trouter/db/data.sqlite" label).
    delete safeSettings.ssoLastTestOk;
    safeSettings.databasePath = DATA_FILE;

    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";

    return NextResponse.json({
      ...safeSettings,
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!(password || process.env.INITIAL_PASSWORD)
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return apiErrorResponse(error, { code: "settings_load_failed", message: "Failed to load settings. Please try again." });
  }
}

const MAX_PROMPT_CONFIG_BYTES = 1024 * 1024;

function validatePromptConfig(config) {
  if (!Array.isArray(config?.presets) || typeof config.active !== "string") return "Invalid prompt presets";
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_PROMPT_CONFIG_BYTES) return "Prompt presets exceed 1 MB";

  const names = new Set();
  const hasText = value => typeof value === "string" && value.trim();
  for (const preset of config.presets) {
    if (!hasText(preset?.name) || preset.name !== preset.name.trim()) return "Enter a preset name";
    const key = preset.name.toLowerCase();
    if (names.has(key)) return "Preset names must be unique";
    names.add(key);
    if (typeof preset.system !== "string" || !Array.isArray(preset.pairs)) return "Invalid prompt preset";
    if (preset.pairs.some(pair => !hasText(pair?.user) || !hasText(pair?.assistant))) {
      return "Complete both messages in each pair";
    }
  }
  if (config.presets.length ? !config.presets.some(p => p.name === config.active) : config.active !== "") {
    return "Invalid active preset";
  }
  return null;
}

export async function PATCH(request) {
  try {
    const body = await request.json();
    if (body.customPromptConfig !== undefined) {
      const error = validatePromptConfig(body.customPromptConfig);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const { active, presets } = body.customPromptConfig;
      body.customPromptConfig = {
        active,
        presets: presets.map(({ name, system, pairs }) => ({
          name, system, pairs: pairs.map(({ user, assistant }) => ({ user, assistant })),
        })),
      };
    }
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    // If updating password, hash it
    if (body.newPassword) {
      // opt44: minimum length for NEW passwords (the env-only first-setup
      // rule below is untouched — this only gates the new value).
      if (String(body.newPassword).length < 8) {
        return NextResponse.json({ error: "New password must be at least 8 characters" }, { status: 400 });
      }
      // First-boot/legacy migration first: a set INITIAL_PASSWORD is
      // hashed into settings.password, so current-password verification
      // below always runs against a bcrypt hash — there is no plaintext
      // fallback list anymore.
      const settings = await ensurePasswordReady();
      const currentHash = settings.password;

      // Verify current password if it exists (bcrypt-only).
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await verifyStoredPassword(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed.
        // Accept an empty currentPassword, the built-in default, or the
        // operator's custom INITIAL_PASSWORD env value.
        const acceptedCurrent = ["trouter", "9routerpro", process.env.INITIAL_PASSWORD].filter(Boolean);
        if (body.currentPassword && !acceptedCurrent.includes(body.currentPassword)) {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }
      // No password configured yet: first-time set, no current password needed.

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      // A2: any successful password change clears the reset-default flag —
      // the stored password is now user-chosen, so the next login must not
      // force a change (and the default is no longer remotely refused
      // because it is no longer the stored password). The flag is
      // server-managed (stripped from client bodies above), so only this
      // path can clear it.
      body.passwordMustChange = false;
      // Revoke every pre-change session: bump the token epoch so tokens
      // issued before this change fail verification afterwards.
      body.requireLogin = true;
      body.tokenVersion = getTokenVersion(settings) + 1;
      delete body.newPassword;
      delete body.currentPassword;
    }

    // Require current password for turning off login (opt44 P1-profile)
    if (body.requireLogin === false) {
      const settings = await getSettings();
      if (settings.password) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required to turn off login" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, settings.password);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
        delete body.currentPassword;
      }
    }

    // opt46 (A1/A2): one-level deep merge for nested objects the dashboard
    // saves partially, so a partial save cannot silently drop sibling keys
    // (responseCache.semantic, dbMaintenance.lastRunAt/lastResult).
    if (body.responseCache && typeof body.responseCache === "object" && !Array.isArray(body.responseCache)) {
      const current = await getSettings();
      body.responseCache = { ...(current.responseCache || {}), ...body.responseCache };
    }
    if (body.dbMaintenance && typeof body.dbMaintenance === "object" && !Array.isArray(body.dbMaintenance)) {
      const current = await getSettings();
      body.dbMaintenance = { ...(current.dbMaintenance || {}), ...body.dbMaintenance };
    }

    // opt44: SSO-only gate — switching to a password-less mode requires a
    // successful connection test of the exact configuration being saved.
    // opt46 (M1-SSO): also gate when the instance is ALREADY SSO-only and
    // an IdP field changes — the old code only gated the authMode switch
    // itself, so an untested IdP edit could lock out password login.
    const IDP_FIELDS = ["samlEntryPoint", "samlIssuer", "samlCert", "oidcIssuerUrl", "oidcClientId", "oidcClientSecret", "ssoType"];
    const needsSsoGate =
      (body.authMode && SSO_ONLY_MODES.includes(body.authMode)) ||
      IDP_FIELDS.some((k) => Object.prototype.hasOwnProperty.call(body, k));
    if (needsSsoGate) {
      const current = await getSettings();
      const gateError = checkSsoOnlyGate({ ...current, ...body });
      if (gateError) {
        return NextResponse.json({ error: gateError }, { status: 400 });
      }
    }

    const passwordChanged = Object.prototype.hasOwnProperty.call(body, "password");
    const settings = await updateSettings(body);

    // Auto-issue dashboard auth_token cookie when requireLogin is true or new password set,
    // preventing session lockout / 401 Unauthorized on subsequent requests
    if (body.requireLogin === true || body.password) {
      try {
        const cookieStore = await cookies();
        await setDashboardAuthCookie(cookieStore, request);
      } catch (err) {
        console.warn("Failed to set dashboard auth cookie in settings PATCH:", err);
      }
    }

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Reset in-memory combo rotation state so strategy / members changes take effect immediately
    if (Object.prototype.hasOwnProperty.call(body, "combos")) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const { password, oidcClientSecret, mitmSudoEncrypted, internalApiKey, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    delete safeSettings.ssoLastTestOk;
    safeSettings.databasePath = DATA_FILE;
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return apiErrorResponse(error, { code: "settings_update_failed", message: "Failed to update settings. Please try again." });
  }
}
