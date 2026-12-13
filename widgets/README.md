# tulu widgets

Windows 11 widgets for tulu: one per group in [`config/services.yaml`](../config/services.yaml) (imagegen, The Household Familiar, Tulu's Theater). They live in the Widgets board (Win+W). Each shows its services with Start/Stop, and imagegen also shows the current run and copy buttons for the tunnel.

![preview](preview.png)

*Rendered with the Adaptive Cards JS renderer and a dark host config, so the real board will differ in fonts, spacing and button styles.*

## How it fits together

```
Widgets board ──COM──> TuluWidgets.exe ──HTTP──> tulu daemon (127.0.0.1:7341)
                       (thin C# shell)            GET  /api/widgets/template   the card layout (templates/group.json)
                                                  GET  /api/widgets/:group     the card's data
                                                  POST /api/services/:id/...   button presses
```

- **`templates/group.json`**: the Adaptive Card template, shared by every widget. The daemon reads it on every request, so **edit it and the widgets pick it up within 5 seconds**, no rebuild. Paste it with sample data into the [Adaptive Cards Designer](https://adaptivecards.io/designer/) to iterate.
- **`../daemon/src/widgets.ts`**: what each card shows (headline, rows, buttons, top-N per size). TypeScript, tested with `npm test` in `daemon/`. Restart the daemon after changing it.
- **`TuluWidgets/`**: the C# widget provider. It forwards size changes and button presses and polls the daemon every 5 s while a widget is visible, or every second for 20 s after a button press, while a service is starting or stopping, and while the daemon isn't answering. You only rebuild it when this layer changes. When the daemon doesn't answer, the card tells the cases apart:
  - **nothing listening on the port**: "The tulu daemon isn't running." right away
  - **timeout or error**: the last card stays up with a warning line ("isn't answering (no answer within 4 s). Showing what it said at 18:37:52."). After 60 s it becomes an "isn't answering" card with the reason.

  Every failure and recovery is logged to `widgets.log`. If the daemon has never answered, the card comes from a packaged copy of the template.
- Per group, `widget:` in `services.yaml` picks the headline status, "Label: value" lines above it (`top`, e.g. the Familiar's level) and below it (`facts`, e.g. VRAM, active quests), and the service with copy buttons. Service rows only show the service's own state, with ↗ (open, for running web apps) and ▶/■ (start/stop) buttons; hovering shows what they do.

### Sizes

| Size | Shows |
|---|---|
| small | title, headline, "N of M running". Read only, so it suits the lock screen. |
| medium | plus the first 3 services with ↗ and ▶/■ buttons, "+N more", "Copy tunnel line for Claude" |
| large | plus up to 6 services and ⧉ copy buttons for the tunnel URL and token |

Widgets don't scroll, so if a card gets cut off, lower `TOP_N` in `daemon/src/widgets.ts` or reorder services in `services.yaml`.

### Secrets

The tunnel URL and token never go into card data (the token shows as `••••••••`). On Copy, the provider fetches it from `/api/services/:id/secrets`, pipes it to `clip.exe` and forgets it.

### Errors

When a service has crashed or stopped responding, its row shows the full error (wrapped, not cut off) and a ⧉ button. Widget text can't be selected, so ⧉ copies a plain-text report from `/api/services/:id/report` (error, folder, start command, last 30 log lines) to paste to Claude. The button needs the provider from this change or later; the wrapped error only needs a daemon restart.

## Install on tulu

Needs the tulu daemon running (see [daemon/README.md](../daemon/README.md)).

**Easiest:** download `tulu-widgets-msix` from the latest [ci run](../../actions/workflows/ci.yml) on GitHub, unzip it (keep its `Dependencies` folder next to the package), then:

```powershell
powershell -ExecutionPolicy Bypass -File C:\dev\tulu-cathedral\scripts\install-widgets.ps1 -Msix C:\path\to\TuluWidgets_0.1.0.0_x64_Test\TuluWidgets_0.1.0.0_x64.msix
```

**Or build on tulu** (needs Visual Studio 2022 or its Build Tools with the ".NET desktop development" workload, and the .NET 10 SDK):

```powershell
powershell -ExecutionPolicy Bypass -File C:\dev\tulu-cathedral\scripts\install-widgets.ps1
```

The script installs the Windows App SDK 1.8 runtime from the package's `Dependencies\x64` folder (or winget if that's missing), then unpacks the package to `%LOCALAPPDATA%\tulu-widgets\package` and registers it from there (`Add-AppxPackage -Register`). That needs **Developer Mode** (Settings > System > For developers) but no certificate. Double-clicking the .msix doesn't work: App Installer only accepts signed packages.

Then press **Win+W**, click **+**, and add the tulu widgets. Reinstalling removes pinned tulu widgets, so add them again afterwards.

## Debugging

- Provider log: `%LOCALAPPDATA%\tulu-daemon\logs\widgets.log`. Template errors the board reports end up here too ("board error for ...").
- See exactly what a card gets: open `http://127.0.0.1:7341/api/widgets/imagegen?size=large` in a browser.
- For stepping through C#: open `TuluWidgets/TuluWidgets.csproj` in Visual Studio, set the configuration to x64, and F5 (deploy), then add the widget. Attach to `TuluWidgets.exe` once the board starts it.

## Not in v1

- The Household Familiar's "Restocked" button (needs an API in the Familiar first).
- Custom actions from `services.yaml` (Cancel current job, Run wallpaper now, Telegram test). The daemon already supports them; they need a row of buttons in the large size.
- Lock screen: the small size is read-only on purpose, but it hasn't been checked on the 25H2 lock screen yet.
- A lil tulu look. The icon is a placeholder chibi; the colors are the board's own.
