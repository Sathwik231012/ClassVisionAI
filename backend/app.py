"""
ClassVisionAI — FastAPI Application
Provides:
  - REST endpoints for session management and analytics
  - WebSocket for real-time frame metrics streaming
  - MJPEG video stream endpoint for live annotated feed
"""

import cv2
import time
import asyncio
import json
import os
import secrets
import hmac
from datetime import datetime, timezone
from typing import Optional, AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import Request, FastAPI, WebSocket, WebSocketDisconnect, Depends, HTTPException
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse, StreamingResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, desc, func
from loguru import logger
from pydantic import BaseModel

from configs.config import config
from backend.database import init_db, get_db, AsyncSessionLocal, ClassSession, StudentSnapshot, BehaviourEvent, Alert, TimetableEntry
from backend.pipeline import ClassroomPipeline
from backend.analytics import get_session_analytics, get_current_analytics
from backend.break_advisor import BreakAdvisor


# ─── Pydantic Models ──────────────────────────────────────────────────────────
class TimetableEntryCreate(BaseModel):
    day_of_week: int
    start_time: str
    end_time: str
    subject: str = ""
    instructor: str = ""
    classroom: str = ""
    color_hex: str = "#3B82F6"


class TimetableEntryUpdate(BaseModel):
    day_of_week: int = None
    start_time: str = None
    end_time: str = None
    subject: str = None
    instructor: str = None
    classroom: str = None
    color_hex: str = None


# ─── Global pipeline state ───────────────────────────────────────────────────
_pipeline: Optional[ClassroomPipeline] = None
_camera: Optional[cv2.VideoCapture] = None
_current_session_id: Optional[int] = None
_ws_clients: set[WebSocket] = set()
_latest_data: dict = {}
_break_advisor: Optional[BreakAdvisor] = None
_last_break_check: float = 0
_last_snapshot_save: float = 0


class CameraPreview:
    """One latest frame per session, shared by inference and all viewers."""

    def __init__(self):
        self.changed = asyncio.Condition()
        self.sequence = 0
        self.frame = None
        self.jpeg = b""
        self.running = True
        self.fps = 0.0

    async def wait_after(self, sequence):
        async with self.changed:
            await self.changed.wait_for(lambda: self.sequence != sequence or not self.running)
            return self.running

    async def close(self):
        async with self.changed:
            self.running = False
            self.changed.notify_all()

    async def capture(self, camera):
        interval = 1 / config.TARGET_FPS
        last = None
        try:
            while self.running:
                started = time.monotonic()
                ok, frame = await asyncio.to_thread(camera.read)
                if ok and self.running:
                    jpeg = await asyncio.to_thread(self.encode, frame, _latest_data)
                    if jpeg:
                        now = time.monotonic()
                        if last is not None:
                            instant = 1 / max(now - last, 0.001)
                            self.fps = 0.8 * self.fps + 0.2 * instant if self.fps else instant
                        last = now
                        async with self.changed:
                            self.frame, self.jpeg = frame, jpeg
                            self.sequence += 1
                            self.changed.notify_all()
                await asyncio.sleep(max(0, interval - (time.monotonic() - started)))
        finally:
            await self.close()

    @staticmethod
    def encode(frame, metrics):
        annotated = ClassroomPipeline.annotate(frame.copy(), metrics)
        ok, jpeg = cv2.imencode(".jpg", annotated, [cv2.IMWRITE_JPEG_QUALITY, 75])
        return jpeg.tobytes() if ok else None


_preview = None
_workers = []
_session_lock = asyncio.Lock()


# ─── Lifespan ─────────────────────────────────────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    async with AsyncSessionLocal() as db:
        active = await db.scalars(select(ClassSession).where(ClassSession.is_active.is_(True)))
        for session in active:
            last_snapshot = await db.scalar(select(func.max(StudentSnapshot.timestamp)).where(
                StudentSnapshot.session_id == session.id
            ))
            session.ended_at = session.ended_at or last_snapshot or session.started_at
            session.is_active = False
        await db.commit()
    logger.info("ClassVisionAI backend started.")
    try:
        yield
    finally:
        if _current_session_id:
            async with AsyncSessionLocal() as db:
                await _stop_session(db)
        else:
            await _stop_camera()
    logger.info("ClassVisionAI backend shut down.")


app = FastAPI(
    title="ClassVisionAI",
    description="Smart Classroom Monitoring System",
    version="1.0.0",
    lifespan=lifespan,
)

# Remote dashboard access requires explicit configuration.
REMOTE_ORIGIN = os.getenv("FRONTEND_ORIGIN", "").rstrip("/")
ADMIN_PASSWORD = os.getenv("CLASSVISION_PASSWORD", "")
DEMO_ALLOWED_IPS = {ip.strip() for ip in os.getenv("CLASSVISION_DEMO_ALLOWED_IPS", "").split(",") if ip.strip()}
if REMOTE_ORIGIN and len(ADMIN_PASSWORD) < 16 and not (ADMIN_PASSWORD == "demo123" and DEMO_ALLOWED_IPS):
    raise RuntimeError("Set a strong remote password or configure the restricted demo IP allowlist.")

def demo_connection_allowed(headers):
    if ADMIN_PASSWORD != "demo123" or not DEMO_ALLOWED_IPS:
        return True
    # The tunnel sets CF-Connecting-IP itself. The backend must bind to loopback.
    host = headers.get("host", "").split(":")[0]
    if host in {"localhost", "127.0.0.1"} and not headers.get("cf-connecting-ip"):
        return True
    return headers.get("cf-connecting-ip") in DEMO_ALLOWED_IPS

_tokens = {}

def valid_token(token):
    return bool(token and _tokens.get(token, 0) > time.monotonic())

@app.middleware("http")
async def protect_api(request: Request, call_next):
    if request.method != "OPTIONS" and request.url.path.startswith("/api/"):
        if not demo_connection_allowed(request.headers):
            return JSONResponse({"detail": "This demo is restricted to the configured internet connection."}, status_code=403)
    if request.method != "OPTIONS" and request.url.path.startswith("/api/") and request.url.path != "/api/auth/login":
        if ADMIN_PASSWORD:
            token = request.headers.get("authorization", "").removeprefix("Bearer ")
            if not valid_token(token):
                return JSONResponse({"detail": "Sign in required"}, status_code=401)
        elif request.headers.get("host", "").split(":")[0] not in {"localhost", "127.0.0.1", "[::1]"}:
            return JSONResponse({"detail": "Remote access is disabled"}, status_code=403)
    return await call_next(request)

class LoginRequest(BaseModel):
    username: str
    password: str

@app.post("/api/auth/login")
async def login(credentials: LoginRequest, request: Request):
    if not ADMIN_PASSWORD and request.headers.get("host", "").split(":")[0] not in {"localhost", "127.0.0.1"}:
        raise HTTPException(403, "Remote access is disabled")
    password = ADMIN_PASSWORD or "demo123"
    if credentials.username != "teacher" or not hmac.compare_digest(credentials.password.encode(), password.encode()):
        raise HTTPException(401, "Invalid credentials")
    for expired in [key for key, expiry in _tokens.items() if expiry <= time.monotonic()]:
        _tokens.pop(expired, None)
    token = secrets.token_urlsafe(32)
    _tokens[token] = time.monotonic() + 12 * 3600
    return {"token": token}

async def authorize_socket(websocket):
    if not demo_connection_allowed(websocket.headers):
        await websocket.close(code=1008)
        return False
    if ADMIN_PASSWORD:
        protocols = websocket.scope.get("subprotocols", [])
        if not protocols or not valid_token(protocols[0]):
            await websocket.close(code=1008)
            return False
        await websocket.accept(subprotocol=protocols[0])
    else:
        if websocket.headers.get("host", "").split(":")[0] not in {"localhost", "127.0.0.1"}:
            await websocket.close(code=1008)
            return False
        await websocket.accept()
    return True

@app.websocket("/ws/video")
async def video_socket(websocket: WebSocket):
    if not await authorize_socket(websocket):
        return
    preview = _preview
    sequence = 0
    try:
        while preview and await preview.wait_after(sequence):
            sequence = preview.sequence
            await websocket.send_bytes(preview.jpeg)
    except WebSocketDisconnect:
        pass

app.add_middleware(
    CORSMiddleware,
    allow_origins=[REMOTE_ORIGIN] if REMOTE_ORIGIN else ["http://localhost:8000", "http://127.0.0.1:8000"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve frontend
import os
frontend_dir = os.path.join(os.path.dirname(__file__), "..", "frontend")
if os.path.exists(frontend_dir):
    app.mount("/static", StaticFiles(directory=frontend_dir), name="static")


# ─── Camera helpers ───────────────────────────────────────────────────────────
def _start_camera() -> bool:
    global _camera
    if _camera and _camera.isOpened():
        return True
    cap = cv2.VideoCapture(config.CAMERA_INDEX)
    if not cap.isOpened():
        logger.error(f"Cannot open camera index {config.CAMERA_INDEX}")
        return False
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, config.FRAME_WIDTH)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, config.FRAME_HEIGHT)
    cap.set(cv2.CAP_PROP_FPS, config.TARGET_FPS)
    _camera = cap
    return True


async def _save_snapshots(session_id: int, data: dict):
    """Write one snapshot row per tracked student (used by session analytics)."""
    students = data.get("students", [])
    if not session_id or not students:
        return
    try:
        async with AsyncSessionLocal() as db:
            for s in students:
                db.add(StudentSnapshot(
                    session_id=session_id,
                    track_id=s.get("track_id"),
                    yaw=s.get("yaw"),
                    pitch=s.get("pitch"),
                    is_attentive=s.get("is_attentive"),
                    attention_score=s.get("attention_score"),
                    dominant_emotion=s.get("dominant_emotion"),
                    behaviour_state=s.get("behaviour"),
                ))
            await db.commit()
    except Exception as e:
        logger.error(f"Failed to save student snapshots: {e}")


async def _stop_camera():
    global _camera, _pipeline, _preview
    if _preview:
        await _preview.close()
        results = await asyncio.gather(*_workers, return_exceptions=True)
        for result in results:
            if isinstance(result, Exception):
                logger.error(f"Camera worker failed: {result}")
        _workers.clear()
        _preview = None
    if _camera:
        _camera.release()
        _camera = None
    if _pipeline:
        _pipeline.release()
        _pipeline = None


# ─── Background frame processor ───────────────────────────────────────────────
async def _frame_loop():
    """Background task: reads camera, runs pipeline, broadcasts to WS clients."""
    global _latest_data, _ws_clients, _last_break_check, _last_snapshot_save
    logger.info("Frame loop started.")
    preview = _preview
    sequence = 0
    while await preview.wait_after(sequence):
        sequence = preview.sequence
        data = await asyncio.to_thread(_pipeline.analyze_frame, preview.frame)
        data["preview_fps"] = round(preview.fps, 1)
        _latest_data = data

        # Save student snapshots every SCORE_UPDATE_INTERVAL seconds
        if (time.time() - _last_snapshot_save) >= config.SCORE_UPDATE_INTERVAL:
            _last_snapshot_save = time.time()
            await _save_snapshots(_current_session_id, data)

        # Check for break recommendation every 30 seconds
        if _break_advisor and (time.time() - _last_break_check) >= 30:
            _last_break_check = time.time()
            recommendation = _break_advisor.recommend_break(_latest_data)
            if recommendation:
                _latest_data['break_recommendation'] = {
                    'should_break': recommendation.should_break,
                    'reason': recommendation.reason,
                    'suggested_duration': recommendation.suggested_duration_minutes,
                    'urgency': recommendation.urgency,
                    'time_since_last_break': recommendation.time_since_last_break
                }

        # Broadcast to all WebSocket clients
        if _ws_clients:
            msg = json.dumps(data)
            dead = set()
            for ws in list(_ws_clients):
                try:
                    await asyncio.wait_for(ws.send_text(msg), timeout=1)
                except Exception:
                    dead.add(ws)
            _ws_clients -= dead

    logger.info("Frame loop ended.")


# ─── Routes ───────────────────────────────────────────────────────────────────

@app.get("/", response_class=HTMLResponse)
async def root():
    login_path = os.path.join(frontend_dir, "login.html")
    if os.path.exists(login_path):
        with open(login_path) as f:
            return HTMLResponse(content=f.read())
    return HTMLResponse("<h1>ClassVisionAI API Running</h1><p>Frontend not found.</p>")


@app.get("/app", response_class=HTMLResponse)
async def app_page():
    index_path = os.path.join(frontend_dir, "index.html")
    if os.path.exists(index_path):
        with open(index_path) as f:
            return HTMLResponse(content=f.read())
    return HTMLResponse("<h1>ClassVisionAI</h1><p>Application not found.</p>")


@app.post("/api/session/start")
async def start_session(
    session_name: str = "Classroom Session",
    subject: str = "",
    instructor: str = "",
    db: AsyncSession = Depends(get_db),
):
    async with _session_lock:
        return await _start_session(session_name, subject, instructor, db)


async def _start_session(session_name, subject, instructor, db):
    global _latest_data, _preview
    global _pipeline, _current_session_id, _break_advisor, _last_break_check, _last_snapshot_save

    if _pipeline and _pipeline.is_running:
        raise HTTPException(400, "A session is already running.")

    if not _start_camera():
        raise HTTPException(500, "Failed to open camera.")

    # Create DB session record
    session = ClassSession(
        session_name=session_name,
        subject=subject,
        instructor=instructor,
        started_at=datetime.utcnow(),
        is_active=True,
    )
    db.add(session)
    await db.commit()
    await db.refresh(session)
    _current_session_id = session.id

    # Start pipeline
    _pipeline = ClassroomPipeline(session_id=session.id)
    _pipeline.is_running = True

    # Start break advisor
    _break_advisor = BreakAdvisor()
    _break_advisor.start_session()
    _last_break_check = time.time()
    _last_snapshot_save = 0

    # Launch background frame loop
    _latest_data = {}
    _preview = CameraPreview()
    _workers.extend([asyncio.create_task(_preview.capture(_camera)), asyncio.create_task(_frame_loop())])

    return {"status": "started", "session_id": session.id, "message": f"Session '{session_name}' started."}


@app.post("/api/session/stop")
async def stop_session(db: AsyncSession = Depends(get_db)):
    async with _session_lock:
        return await _stop_session(db)


async def _stop_session(db):
    global _pipeline, _camera, _current_session_id, _break_advisor

    if not _pipeline:
        raise HTTPException(400, "No active session.")

    await _stop_camera()

    # Save the final state so short sessions also have analytics
    await _save_snapshots(_current_session_id, _latest_data)

    # Update DB record
    result = await db.execute(
        select(ClassSession).where(ClassSession.id == _current_session_id)
    )
    session = result.scalar_one_or_none()
    if session:
        session.ended_at = datetime.utcnow()
        session.is_active = False
        if _latest_data:
            session.avg_attention_score = _latest_data.get("class_attention", 0)
            session.total_students_detected = _latest_data.get("student_count", 0)
        await db.commit()

    _current_session_id = None
    _break_advisor = None

    return {"status": "stopped", "message": "Session ended successfully."}


@app.get("/api/session/status")
async def session_status():
    return {
        "is_running": _pipeline is not None and _pipeline.is_running,
        "session_id": _current_session_id,
        "data": _latest_data,
    }


@app.get("/api/sessions")
async def list_sessions(db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(ClassSession).order_by(desc(ClassSession.started_at)).limit(20)
    )
    sessions = result.scalars().all()
    return [
        {
            "id": s.id,
            "session_name": s.session_name,
            "subject": s.subject,
            "instructor": s.instructor,
            "started_at": s.started_at.replace(tzinfo=timezone.utc).isoformat() if s.started_at else None,
            "ended_at": s.ended_at.replace(tzinfo=timezone.utc).isoformat() if s.ended_at else None,
            "is_active": s.is_active,
            "avg_attention_score": s.avg_attention_score,
            "total_students_detected": s.total_students_detected,
        }
        for s in sessions
    ]


@app.get("/api/metrics/live")
async def live_metrics():
    return JSONResponse(_latest_data)


@app.get("/api/stream/video")
async def video_stream():
    """MJPEG stream of annotated classroom feed."""
    preview = _preview

    async def generate():
        sequence = 0
        while preview and await preview.wait_after(sequence):
            sequence = preview.sequence
            yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + preview.jpeg + b"\r\n"

    return StreamingResponse(
        generate(),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


@app.websocket("/ws/metrics")
async def ws_metrics(websocket: WebSocket):
    """WebSocket — streams real-time metrics JSON to connected clients."""
    if not await authorize_socket(websocket):
        return
    _ws_clients.add(websocket)
    logger.info(f"WebSocket client connected. Total: {len(_ws_clients)}")
    try:
        while True:
            # Keep connection alive by receiving pings
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        _ws_clients.discard(websocket)
        logger.info(f"WebSocket client disconnected. Total: {len(_ws_clients)}")


@app.get("/api/health")
async def health():
    return {
        "status": "ok",
        "device": config.get_device(),
        "camera_open": _camera is not None and _camera.isOpened() if _camera else False,
        "pipeline_active": _pipeline is not None,
    }


@app.get("/api/analytics/session/{session_id}")
async def get_analytics(session_id: int, db: AsyncSession = Depends(get_db)):
    """Get analytics for a specific session."""
    try:
        analytics = await get_session_analytics(session_id, db)
        return analytics
    except Exception as e:
        logger.error(f"Error getting analytics for session {session_id}: {e}")
        raise HTTPException(500, f"Failed to get analytics: {str(e)}")


@app.get("/api/analytics/current")
async def get_current_analytics_endpoint():
    """Get analytics for currently active session."""
    if not _pipeline or not _current_session_id:
        # Return empty analytics
        return {
            "attention_distribution": {"0-20": 0, "21-40": 0, "41-60": 0, "61-80": 0, "81-100": 0},
            "attention_timeline": [],
            "behaviour_timeline": [],
            "emotion_summary": {},
            "peak_attention": 0,
            "lowest_attention": 0,
            "avg_attention": 0,
        }
    
    # Use in-memory latest data
    analytics = get_current_analytics(_latest_data, [])
    return analytics


# ─── Timetable Endpoints ──────────────────────────────────────────────────────

@app.post("/api/timetable")
async def create_timetable_entry(
    entry_data: TimetableEntryCreate,
    db: AsyncSession = Depends(get_db)
):
    """Create a new timetable entry"""
    entry = TimetableEntry(
        day_of_week=entry_data.day_of_week,
        start_time=entry_data.start_time,
        end_time=entry_data.end_time,
        subject=entry_data.subject,
        instructor=entry_data.instructor,
        classroom=entry_data.classroom,
        color_hex=entry_data.color_hex,
    )
    db.add(entry)
    await db.commit()
    await db.refresh(entry)
    return {"id": entry.id, "message": "Timetable entry created"}


@app.get("/api/timetable")
async def list_timetable(db: AsyncSession = Depends(get_db)):
    """List all timetable entries"""
    result = await db.execute(
        select(TimetableEntry).where(TimetableEntry.is_active == True).order_by(TimetableEntry.day_of_week, TimetableEntry.start_time)
    )
    entries = result.scalars().all()
    return [
        {
            "id": e.id,
            "day_of_week": e.day_of_week,
            "start_time": e.start_time,
            "end_time": e.end_time,
            "subject": e.subject,
            "instructor": e.instructor,
            "classroom": e.classroom,
            "color_hex": e.color_hex,
        }
        for e in entries
    ]


@app.put("/api/timetable/{entry_id}")
async def update_timetable_entry(
    entry_id: int,
    entry_data: TimetableEntryUpdate,
    db: AsyncSession = Depends(get_db)
):
    """Update a timetable entry"""
    result = await db.execute(select(TimetableEntry).where(TimetableEntry.id == entry_id))
    entry = result.scalar_one_or_none()
    if not entry:
        raise HTTPException(404, "Entry not found")
    
    if entry_data.day_of_week is not None: entry.day_of_week = entry_data.day_of_week
    if entry_data.start_time: entry.start_time = entry_data.start_time
    if entry_data.end_time: entry.end_time = entry_data.end_time
    if entry_data.subject: entry.subject = entry_data.subject
    if entry_data.instructor: entry.instructor = entry_data.instructor
    if entry_data.classroom: entry.classroom = entry_data.classroom
    if entry_data.color_hex: entry.color_hex = entry_data.color_hex
    
    await db.commit()
    return {"message": "Entry updated"}


@app.delete("/api/timetable/{entry_id}")
async def delete_timetable_entry(entry_id: int, db: AsyncSession = Depends(get_db)):
    """Delete (soft delete) a timetable entry"""
    result = await db.execute(select(TimetableEntry).where(TimetableEntry.id == entry_id))
    entry = result.scalar_one_or_none()
    if not entry:
        raise HTTPException(404, "Entry not found")
    
    entry.is_active = False
    await db.commit()
    return {"message": "Entry deleted"}


@app.get("/api/timetable/now")
async def get_current_timetable_entry(db: AsyncSession = Depends(get_db)):
    """Get the timetable entry matching current day and time"""
    now = datetime.now()
    current_day = now.weekday()  # 0=Monday
    current_time = now.strftime("%H:%M")
    
    result = await db.execute(
        select(TimetableEntry).where(
            TimetableEntry.day_of_week == current_day,
            TimetableEntry.is_active == True
        )
    )
    entries = result.scalars().all()
    
    # Find entry where current_time is between start_time and end_time
    for entry in entries:
        if entry.start_time <= current_time <= entry.end_time:
            return {
                "id": entry.id,
                "subject": entry.subject,
                "instructor": entry.instructor,
                "classroom": entry.classroom,
                "start_time": entry.start_time,
                "end_time": entry.end_time,
            }
    
    return {"message": "No class scheduled now"}


@app.post("/api/break/acknowledge")
async def acknowledge_break(duration_minutes: int = 5):
    """Acknowledge a break and reset break timer"""
    if _break_advisor:
        _break_advisor.acknowledge_break(duration_minutes)
        return {"message": "Break acknowledged"}
    raise HTTPException(400, "No active session")
