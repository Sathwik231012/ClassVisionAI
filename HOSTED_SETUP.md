# Hosted ClassVisionAI

The Vercel full dashboard uses an HTTPS connection to the teacher's local FastAPI server. The camera is the webcam connected to that server. SQLite remains available for offline development.

## Configure TiDB

Create an empty database in your TiDB Cloud instance and set these variables in the local .env file using the instance's Connect panel:

- TIDB_HOST, TIDB_PORT, TIDB_USER, TIDB_PASSWORD, TIDB_DATABASE
- FRONTEND_ORIGIN=https://classvisionai-showcase.vercel.app
- CLASSVISION_PASSWORD (a unique password of at least 16 characters)

Install dependencies using `python -m pip install -r requirements.txt`. Stop the local server before migrating. Run `python -m scripts.migrate_tidb` once to copy your SQLite records into the empty TiDB database. The migration refuses to overwrite existing records. The app verifies the TiDB TLS certificate.

## Start the backend

Run `python -m uvicorn backend.app:app --host 127.0.0.1 --port 8000` with one worker. From a second terminal run `cloudflared tunnel --url http://127.0.0.1:8000`. For testing, use the HTTPS URL printed by Cloudflare. A named tunnel is needed for a persistent hostname.

Open https://classvisionai-showcase.vercel.app/full/ and sign in as teacher with the password configured locally in CLASSVISION_PASSWORD. The deployed login has a preset tunnel URL. Sessions and timetable entries are saved in TiDB. Live frames and metrics use authenticated WebSockets.

Keep the local backend and tunnel running while using the dashboard. If the temporary tunnel restarts, update the preset URL in the login pages and redeploy. For a restricted demo, set CLASSVISION_PASSWORD=demo123 and CLASSVISION_DEMO_ALLOWED_IPS to your public IP addresses. Bind the backend to loopback.

## Sync frontend changes

The deployed static files are in showcase/full. Copy frontend/login.html to showcase/full/index.html, frontend/index.html to showcase/full/app.html (replace /static/ with /full/), and frontend/app.js and frontend/style.css into showcase/full before publishing frontend changes.
