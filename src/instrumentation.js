export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    // Server-only: lets capabilities.js read the user's per-model overrides
    // (model editor) without pulling the DB into the browser bundle.
    const { installUserCapsSource } = await import("@/lib/userModelCaps.js");
    await installUserCapsSource();

    // Server-only: live CodeBuddy model metadata from /v3/config overlays the
    // static capabilities/levels tables; warm it in the background so chat
    // requests (which never hit /v1/models) see current limits too.
    const { installCodeBuddyMetadataSource } =
      await import("open-sse/providers/codebuddyMetadataOverride.js");
    installCodeBuddyMetadataSource();

    const { startModelCatalogSync, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
    startProviderModelSync();

    const { startAutoBackupScheduler } = await import("@/lib/backup/autoBackup.js");
    startAutoBackupScheduler();

    const { startMaintenanceScheduler } = await import("@/lib/db/maintenance.js");
    startMaintenanceScheduler();

    const { startModelCooldownAutoPing } = await import("@/shared/services/modelCooldown.js");
    startModelCooldownAutoPing().catch((e) => console.log("[ModelCooldown] scheduler start failed:", e.message));

    // Starts the 300s recovery sweep for proxy pools marked errored.
    await import("@/lib/network/proxyHealthJob");

    // Loud startup warning when at-rest credential encryption is off:
    // without PRO_CREDENTIAL_KEY, provider credentials are stored in
    // plaintext. Never log the key itself — only whether it is configured.
    const { isKeyConfigured } = await import("@/lib/atRestCrypto.js");
    if (!isKeyConfigured()) {
      console.warn(
        "[security] WARNING: PRO_CREDENTIAL_KEY is not set — provider credentials are stored in PLAINTEXT. " +
        "Generate one with `openssl rand -hex 32`, set it in the environment, restart, then run the encryption migration (POST /api/settings/encryption). " +
        "Keep a copy of the key — encrypted rows cannot be decrypted without it."
      );
    }
  }
}
