# tulu cathedral

The control panel for **tulu**, the shared Windows 11 PC. It starts, stops and watches the apps that run on tulu.

- **tulu daemon** (`daemon/`): an always-on background service. It knows how to start, stop and check every service in [`config/services.yaml`](config/services.yaml), and serves that over a localhost API.
- **Widgets** (coming next): one Windows 11 widget per project (imagegen, Tulu's Theater, The Household Familiar), shown in the Widgets board (Win+W) and as read-only status on the lock screen.
- **Tray panel** (later): a Tauri flyout as a second surface.

See [daemon/README.md](daemon/README.md) for setup, the config format and the API.
