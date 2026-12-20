# WorkPulse

Records employees' screens (and, if they opt in, their webcams) while they have recording switched on, and turns activity data into work-time KPIs for managers.

It runs in the browser, so the browser itself asks each employee for permission and shows its own "sharing your screen / camera" indicator the whole time. Nothing is recorded when the page is closed.

## Run it

```bash
ADMIN_TOKEN=choose-a-long-random-string node server.js
```

No dependencies; needs Node 18 or later.

- Employees open `http://<server>:8080/`, read the notice, tick the consent box and click **Start recording**.
- Managers open `http://<server>:8080/dashboard` and enter the admin token.

Settings (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_TOKEN` | none (dashboard off) | Password for the manager dashboard |
| `PORT` | `8080` | Port to listen on |
| `DATA_DIR` | `./data` | Where recordings and activity logs are stored |
| `RETENTION_DAYS` | `30` | Sessions older than this are deleted automatically |

Screen capture needs HTTPS, except on `localhost`. Put it behind a reverse proxy with TLS (Caddy, nginx) before employees use it from other machines.

## What it measures

The page sends a heartbeat every 30 seconds saying whether recording was on or paused, and whether the computer was **active**, **idle** (no keyboard or mouse input for 60 seconds) or **locked**. Activity comes from the browser's Idle Detection API, which asks the employee for its own permission and works in Chrome and Edge. In other browsers, or if the employee says no, only recorded and paused time is measured.

Per employee and per session, the dashboard shows recorded time, active, idle, locked and paused time, and **active rate** (active ÷ (active + idle + locked)). You can filter by date, watch the screen and webcam recordings, see a colour-coded activity timeline, and delete a session.

## Consent record

Every session stores when the employee accepted the notice, the notice's version and SHA-256 hash (so you can show which wording they agreed to), whether they consented to webcam recording, and their browser. The server refuses to start a session without consent to the current notice, and refuses webcam uploads from anyone who didn't opt in to webcam recording. Edit `NOTICE` in `server.js` to change the wording; employees must then accept the new version.

## Before you roll it out

- Check the rules where your staff are. In the EU and UK (GDPR), for example, consent from employees is often not considered freely given, so you may also need a documented legitimate interest and a data protection impact assessment. Some US states (New York, Connecticut, Delaware) require written notice of monitoring. Webcam recording gets the most scrutiny in most places.
- Active rate shows input activity, not output. Reading, thinking, calls and meetings away from the keyboard count as idle, so use it together with other measures.
- The dashboard has a single shared admin token. If several managers will use it, add per-manager accounts and limit each one to their own team.

## Tests

```bash
npm test
```
