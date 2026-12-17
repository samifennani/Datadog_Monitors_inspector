# CE Monitor Inspector

Daily Datadog monitor check, historical "time-travel" investigation, automated RCA, and **Alert Routing** (email alerts with pre-analysis and probable root cause), all in one local web interface.

- Runs on your own laptop at `http://localhost:8888`
- **No `npm install` needed**: only Node.js 18+
- Uses **your own** Datadog token, so every change in Datadog is made under your name

---

## 1. One-time setup (about 5 minutes)

### Prerequisites
| What | How to check | Where to get it |
|---|---|---|
| Node.js 18 or newer | `node -v` | https://nodejs.org (LTS) or Company Portal / IT |
| Git | `git --version` | https://git-scm.com or Company Portal / IT |
| Datadog EU account | you can log in to https://app.datadoghq.eu | ask your Datadog admin |

### Step 1: Clone the repository
```bash
git clone https://github.com/samifennani/Datadog_Monitors_inspector.git monitor-inspector
cd monitor-inspector
```
> Clone it **outside OneDrive** if possible (for example `C:\dev\monitor-inspector`). OneDrive sync can lock files while the app writes to them.

### Step 2: Create your Datadog token
1. Open https://app.datadoghq.eu, click your avatar (bottom-left), then **Personal Settings > Access Tokens**.
2. Create a token named `monitor-inspector`.
3. Give it these scopes:
   - `monitors_read`, `dashboards_read`, `events_read`, `logs_read_data` (required)
   - `monitors_write` (only if you will **activate** email alerts in Alert Routing)
4. Copy the token. Datadog shows it only once.

### Step 3: Add the token to your local config
- **Windows:** double-click `Launch_Monitor_Inspector.bat` once. It creates `.env` from `.env.example`. Then close the window.
- **macOS / Linux:** `cp .env.example .env`

Open `.env` and paste your token:
```
DATADOG_SITE=datadoghq.eu
DATADOG_ACCESS_TOKEN=<your token here>
```
`.env` is ignored by git. It stays on your machine; never share or commit it.

### Step 4: Start the app
- **Windows:** double-click `Launch_Monitor_Inspector.bat`
- **macOS / Linux:** `chmod +x launch_monitor.sh && ./launch_monitor.sh`
- **Any terminal:** `npm start`

Your browser opens `http://localhost:8888`. Keep the terminal window open while you use the app.

### Step 5: First sign-in
The first time you open the app, the login page shows a **First-Time Admin Setup** screen. Choose your own local admin token (a password of at least 8 characters) and keep it somewhere safe. It only protects **your** local copy and has nothing to do with your Datadog token.

---

## 2. Daily use

| Page | URL | What it is for |
|---|---|---|
| Inspector | `http://localhost:8888` | Live status of the CE monitors, findings and log samples |
| History & Time-Travel | button in the header | Pick any past incident and see the logs from that moment |
| Alert Routing | `http://localhost:8888/alerts` | Send alert emails with pre-analysis to a list of people |
| RCA report | `http://localhost:8888/rca?monitorId=<id>` | Automated root-cause analysis for a monitor at a given time |

### Alert Routing in 3 steps
1. **Paste links**, one per line: monitor links, dashboard links (all monitors on the dashboard are included), monitor-search links, or monitor IDs. Other links (runbook, Confluence) are added to the email.
2. **Paste the email list** (comma, semicolon or new line) and choose which states send an email: Alert / Warning / Recovered / No data.
3. **Preview email**, check it, then click **Activate alerts**.

How it works and what is safe to know:
- Datadog sends the emails itself. The app writes a clearly marked block into each monitor's notification message. **The emails keep working even when the app is closed.**
- **The rest of the monitor message is never changed.** The original is backed up locally in `monitor_message_backups.json` before every change.
- **Teammates are safe:** if someone else already routes the same monitor, their recipients, links and notes are kept when you save. In the list they show as "(teammate)". **Remove** only removes your own routing.
- Your routings are listed in `alert_routings.json` on your machine (not in git). To edit or remove a routing, use the copy of the app where it was created.

---

## 3. Updating to the latest version
```bash
cd monitor-inspector
git pull
```
Then restart the app (close the terminal window and launch again). Your `.env`, tokens and routings are untouched.

---

## 4. Troubleshooting
| Symptom | Fix |
|---|---|
| `node is not recognized` | Install Node.js 18+, then open a **new** terminal |
| `HTTP 401` / `403` from Datadog | Token missing, expired or lacking a scope. Check `.env` and the scopes in Step 2 |
| Alert Routing: "Activate" fails with 403 | Your token needs `monitors_write` (or your Datadog role cannot edit that monitor) |
| Port 8888 already in use | The app is already running; just open `http://localhost:8888`. To use another port: `set MONITOR_PORT=8899` before the `.bat`, or `PORT=8899` in `.env` with `npm start` |
| Page looks old after `git pull` | Restart the app, then refresh the browser with **Ctrl + F5** |
| Forgot your local admin token | Stop the app, delete `auth_tokens.json`, start again. The First-Time Admin Setup screen appears again |

---

## 5. For maintainers
- Files that must **never** be committed are listed in `.gitignore`: `.env`, `auth_tokens.json`, `ADMIN_TOKEN_KEEP_PRIVATE.txt`, routings, backups, history.
- Build a zip for someone without git: `npm run package:share` creates `dist/monitor-inspector.zip`.
- Main files: `daily_monitor_inspector.js` (server + API), `lib/alert-routing.js` (links, RCA templates, Datadog updates), `lib/auth.js` (login / tokens), `*.html` (UI).
