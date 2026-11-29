# Reader settings in the mobile app

## Intent

Let a person see and change a connected CrossPoint reader's settings in the companion app, then save a settings snapshot to their CrossPoint Sync account and explicitly apply compatible settings to another reader. This is useful when replacing a reader or keeping multiple readers configured alike.

## Goals and boundaries

- Show the connected reader's editable settings, grouped and labelled as the reader reports them, only while its File Transfer or Calibre Wireless HTTP server is reachable.
- Let the person change a setting on the connected reader. Read it back after a write so the app shows the effective value.
- Offer **Sync settings** to save one account snapshot from the connected reader, including source model, firmware family/version, and save time. A signed-out person can still view and edit the connected reader; saving and applying a snapshot require sign-in.
- On another connected reader, offer **Apply saved settings** only after a tap. Show a preview of settings to apply and settings to skip, with reasons, before the final apply action. Never apply automatically on connection.
- State in the UI that some settings may not sync across different hardware devices.
- Keep Wi-Fi credentials, passwords, tokens, device identifiers, and other secrets out of the account snapshot. Do not copy a raw `/.crosspoint/settings.json` file. Book data, installed fonts, dictionaries, and other SD-card assets are outside this feature.

## Approaches

1. **Local settings only:** use the reader HTTP settings API to display and edit the current device. Small app change, but no cross-reader recovery.
2. **Account snapshot with manual apply (chosen):** add a server-stored snapshot plus a compatibility preview and explicit apply. It satisfies cross-reader reuse without surprising writes.
3. **Automatic account-to-reader mirroring:** apply on every connection. It risks overwriting deliberate per-device choices and cannot safely handle hardware differences without a richer firmware contract.

## Proposed behavior

The app's existing Send connection provides the reader base URL and `/api/status` data. Add a **Reader settings** entry near that connection (and a link from app Settings). `App.jsx` must pass the signed-in `session` into this route, while still permitting guest access to the local reader screen. When connected, fetch `GET /api/settings`. Render the returned `toggle`, `enum`, `value`, and `string` types using the firmware's names, categories, bounds, and options. Treat unknown types as read-only. A change sends a one-key JSON object to `POST /api/settings`, then refetches the affected setting or full list. A missing settings endpoint gets a clear firmware-update message; a lost connection gets Retry.

**Sync settings** saves a filtered snapshot to the authenticated server. The server stores one latest snapshot per account, replacing the previous one only after validation. Save should show the number of included settings and omitted settings. The snapshot must have a bounded size and fixed schema; accept only keys and primitive values, never arbitrary device JSON or credential material. Account export/import and account/data deletion should include/delete this snapshot consistently with other account preferences. Account deletion removes it.

**Apply saved settings** fetches the current reader's settings first. Match by stable setting key and type. For enum values, save the source option label as well as its index, then match the label among the target's options; never reuse an index blindly. For toggles, map 0/1. For numeric values, apply only if within the target's min/max and step. For strings, apply only when the key is explicitly marked portable. Skip absent keys, type changes, unsupported enum choices, out-of-range values, and device-specific settings. The preview lists all skips and their reasons, including any differences by hardware. Apply only the compatible subset as a partial update, refetch, and report what actually changed or failed. Do not overwrite settings that are unchanged. The reader POST does not promise an atomic batch: refetch after a write and report per-key differences if only some settings took effect.

The portable-key policy should be an explicit allowlist in the app/server shared contract, reviewed against the firmware's settings catalog. Exclude connectivity, sync server/account fields, installed font/dictionary selections unless the same named asset exists on the target, and all hardware controls unless proven portable. UI exposes every setting the firmware marks editable, but the account snapshot contains only allowlisted portable settings. The UI explains omissions rather than silently dropping them.

## Data and API

- Add a user-owned `reader_settings_snapshot` table (one row per `users.id` sync account, bounded JSON, source model, firmware family/version, saved timestamp). Pick the next free migration number after the current worktree's migrations.
- Add authenticated `GET /api/v1/account/reader-settings` and `PUT /api/v1/account/reader-settings`; `GET` returns `null` when no snapshot exists. `PUT` validates a versioned snapshot and replaces the old row atomically.
- The app talks to readers directly over the existing Tauri HTTP transport. The server never calls a private reader IP.
- The app can offer the current reader settings in guest mode, but account sync requires a session.
- Include the snapshot in the existing version-1 account export/import format as an optional section. Older archives without it import an empty snapshot. Update the export UI copy to distinguish this synced snapshot from local transfer preferences, which remain excluded.

## Reader software impact

Current CrossPoint and CrossInk firmware documentation already describes `GET /api/settings` and `POST /api/settings` while the reader's HTTP server is running, so the basic screen and manual apply do not require a firmware change. Older firmware without these endpoints needs an update. The current API does not declare whether a key is portable or secret, nor does it provide a stable semantic ID for enum choices; the app must use a conservative allowlist and compare option labels. A future reader software change could add per-setting `syncable`/`sensitive`/`hardware` metadata and stable enum option IDs, making cross-firmware sync broader and safer. That enhancement is documented as optional, not a prerequisite.

## Verification

Test reader API parsing and error states, the allowlist and compatibility matcher (including different option orders and hardware-specific omissions), authenticated snapshot validation and ownership, and the save/preview/apply UI. Verify against an actual reader or representative firmware API fixture before release, since endpoint shape and option labels can change by firmware version.
