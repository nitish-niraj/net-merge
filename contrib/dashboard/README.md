# net-merge dashboard

A local, browser-based dashboard for net-merge. It runs as a normal user
alongside the net-merge tray and never needs administrator rights itself.

![net-merge dashboard](screenshots/dashboard.png)

*(Screenshot uses example data with documentation-range IP addresses.)*

## What it does

- **Live view:** merged up/down speed vs. the OS link counters, active flows,
  uptime, and a 2-minute throughput chart per adapter plus the total.
- **Per-adapter cards:** IPv4/IPv6 state, weight, flows active/total, failed
  connections, bytes transferred, link and merged rates, and a speed-limit
  box (set or clear a cap).
- **Works while merging is off too:** when net-merge is paused or not running
  there are no live numbers, so the page asks `net-merge list` which adapters
  net-merge detects on this computer and shows one idle card per adapter
  (name, alias, addresses, saved limit). Adapters come and go as they are
  plugged in or removed.
- **Controls:** Resume, Pause, Restart, Quit, and Start (UAC) on Windows.
- **Start at sign-in** toggle.
- **Phone tether banner** with a one-click 25 Mbit/s cap when a phone is
  sharing its mobile data.
- **Settings snapshot:** Game mode, Phone cooling, saved speed limits, IPv6
  handling.
- **Diagnostics:** run `net-merge status` / `net-merge list`, see the state
  folder and executable path, and read the command output.

## Run it

Requires Python 3.10+ (standard library only) and an installed or portable
net-merge.

```
python dashboard.py            # serve on 127.0.0.1:8737 and open the browser
python dashboard.py --no-open  # just serve
python dashboard.py --port 8738
```

The dashboard looks for net-merge in this order: `NETMERGE_EXE`, a `portable/`
folder next to `dashboard.py`, `PATH`, then the default Windows install folder.

| Variable | Meaning |
|---|---|
| `NETMERGE_EXE` | path to `net-merge.exe` / `net-merge` |
| `NETMERGE_TRAY` | path to `net-merge-tray.exe` / `net-merge-tray` |
| `NETMERGE_STATE_DIR` | net-merge state folder (default: per-OS user cache dir) |
| `NETMERGE_DASH_PORT` | listen port (default `8737`) |

## How it talks to net-merge

The dashboard is a companion app, not part of the elevated tray process:

- It reads the files net-merge already writes: `status.json` once a second,
  plus `limits.json`, `settings.json` and `tray-preferences.json`.
- It runs the existing command line for actions: `net-merge on|off|quit`,
  `net-merge limit <adapter> <Mbit/s|off>`, `net-merge autostart on|off|status`,
  `net-merge status`, `net-merge list`. While merging is off it also calls
  `net-merge list` (cached a few seconds) to show the detected adapters.
- On Windows, **Start** asks Windows for the normal UAC prompt and launches
  `net-merge-tray.exe`; the elevated process does not run the web server and
  never opens a browser.

## Security

- Listens on `127.0.0.1` only; no telemetry, no CDN and no external requests.
- Rejects requests whose `Host` header is not `127.0.0.1` / `localhost` /
  `[::1]` on the dashboard port, so a DNS-rebinding page cannot read state.
- `POST /api/action` accepts only `application/json` and an exact same-origin
  `Origin` (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`);
  any foreign or `null` origin is rejected. Other websites cannot trigger
  actions with a cross-site form, `fetch` or `<img>` request.
- Sends a strict `Content-Security-Policy` (no inline scripts, own files
  only), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and
  `X-Content-Type-Options: nosniff`.
- The page uses system fonts only and ships no third-party assets.
- Runs with the logged-in user's rights; it cannot change network settings.

## Status and limitations

- Windows is the tested platform. Status/limits may work on macOS and Linux
  through the command line, but launching the tray from the page is
  Windows-only for now.
- Prototype: not wired into net-merge's installer, tray, or release builds.

## License

MIT, same as net-merge.
