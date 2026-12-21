# Hosted ClassVisionAI

The current Vercel dashboard at https://classvisionai-showcase.vercel.app/full/ is browser-based. It uses MediaPipe face landmarks, body pose and object detection, plus the DeepFace ONNX expression model, in a Web Worker. Camera video never goes to a Python server. Session and timetable records are stored in the current browser; the local Python app has its own SQLite or TiDB data.

The class attention estimate combines observable head direction, behaviour cues and trained facial expression predictions. These classroom measurements are estimates. Browser results and track IDs are approximate and may differ from the local Python model stack.

## Local Python and TiDB

Create an empty database in your TiDB Cloud instance and set these variables in the local .env file using the instance's Connect panel:

- TIDB_HOST, TIDB_PORT, TIDB_USER, TIDB_PASSWORD, TIDB_DATABASE
- FRONTEND_ORIGIN=https://classvisionai-showcase.vercel.app
- CLASSVISION_PASSWORD (a unique password of at least 16 characters)

Install dependencies using `python -m pip install -r requirements.txt`. Stop the local server before migrating. Run `python -m scripts.migrate_tidb` once to copy your SQLite records into the empty TiDB database. The migration refuses to overwrite existing records. The app verifies the TiDB TLS certificate.

Start the local app with `python main.py` and open http://127.0.0.1:8000/. The original Python model pipeline is separate from the browser deployment.
