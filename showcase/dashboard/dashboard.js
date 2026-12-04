const el = id => document.getElementById(id);
const video = el('video');
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const runtime = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304';
const model = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
let session, detectorPromise, generation = 0, timer, sampling, breakUntil = 0;

function read(key) {
  try { return JSON.parse(localStorage.getItem('classvision.' + key)) || []; }
  catch { return []; }
}
function save(key, rows) {
  try { localStorage.setItem('classvision.' + key, JSON.stringify(rows)); return true; }
  catch { el('message').textContent = 'Browser storage is unavailable. This change could not be saved.'; return false; }
}
function clock(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}
function history() {
  const body = el('history');
  body.replaceChildren();
  for (const row of read('sessions')) {
    const tr = body.insertRow();
    for (const value of [row.subject, new Date(row.start).toLocaleString(), clock(row.duration), row.peak ?? '—', row.average ?? '—']) tr.insertCell().textContent = value;
  }
  if (!body.rows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = 5;
    cell.textContent = 'Completed sessions will appear here.';
  }
}
function timetable() {
  el('classes').replaceChildren();
  el('subjects').replaceChildren();
  const entries = read('schedule').sort((a,b) => a.day - b.day || a.start.localeCompare(b.start));
  for (const entry of entries) {
    const option = new Option(entry.subject, entry.subject);
    el('subjects').append(option);
    const item = document.createElement('li');
    item.textContent = days[entry.day] + ' · ' + entry.start + '–' + entry.end + ' · ' + entry.subject;
    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.className = 'secondary';
    remove.onclick = () => { save('schedule', read('schedule').filter(r => r.id !== entry.id)); timetable(); };
    item.append(remove);
    el('classes').append(item);
  }
}
const form = el('schedule');
days.forEach((day,i) => form.elements.day.add(new Option(day, i)));
form.onsubmit = event => {
  event.preventDefault();
  const {subject, day, start, end} = Object.fromEntries(new FormData(form));
  if (end <= start) { form.elements.end.setCustomValidity('Choose an end time after the start.'); form.reportValidity(); return; }
  if (save('schedule', [...read('schedule'), {id: crypto.randomUUID(), subject, day: Number(day), start, end}])) form.reset();
  timetable();
};
form.oninput = () => form.elements.end.setCustomValidity('');
history();
timetable();

function getDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const {FaceDetector, FilesetResolver} = await import(runtime + '/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(runtime + '/wasm');
      return FaceDetector.createFromOptions(files, {baseOptions: {modelAssetPath: model}, runningMode: 'VIDEO'});
    })().catch(error => { detectorPromise = null; throw error; });
  }
  return detectorPromise;
}
function updateTrend(counts) {
  const chart = el('trend');
  const ctx = chart.getContext('2d');
  ctx.clearRect(0, 0, chart.width, chart.height);
  const scale = (chart.height - 14) / Math.max(1, ...counts);
  ctx.fillStyle = '#2868bf';
  counts.forEach((value,i) => ctx.fillRect(i * chart.width / 60, chart.height - 2 - value * scale, 5, 2 + value * scale));
}
async function analyze(id) {
  try {
    const detector = await getDetector();
    if (generation !== id) return;
    const canvas = el('overlay'), ctx = canvas.getContext('2d');
    let previousTime = -1;
    function sample() {
      if (generation !== id) return;
      if (video.readyState >= 2 && video.currentTime !== previousTime && !breakUntil) {
        previousTime = video.currentTime;
        const faces = detector.detectForVideo(video, performance.now()).detections;
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.strokeStyle = '#55ebbb';
        ctx.lineWidth = 3;
        for (const {boundingBox: box} of faces) ctx.strokeRect(box.originX, box.originY, box.width, box.height);
        const n = faces.length;
        session.total += n;
        session.samples++;
        session.peak = Math.max(session.peak, n);
        session.recent.push(n);
        if (session.recent.length > 60) session.recent.shift();
        el('faces').textContent = n;
        el('peak').textContent = session.peak;
        updateTrend(session.recent);
        el('analysis').textContent = 'Faces detected per sample · most recent 60 samples';
      }
    }
    sample();
    sampling = setInterval(() => {
      try { sample(); } catch { clearInterval(sampling); el('analysis').textContent = 'Face detection stopped. Restart the session to retry.'; }
    }, 500);
  } catch {
    if (generation === id) el('analysis').textContent = 'Face detection could not load. Camera preview is available. Check your connection and restart to retry.';
  }
}
function setBreak(active) {
  breakUntil = active ? Date.now() + 300000 : 0;
  el('pause').textContent = active ? 'End break' : 'Start 5-minute break';
  el('breakTime').textContent = active ? '05:00' : '';
  if (active) el('overlay').getContext('2d').clearRect(0, 0, el('overlay').width, el('overlay').height);
}
el('pause').onclick = () => setBreak(!breakUntil);
function finish(message = 'Session ended.') {
  generation++;
  clearInterval(timer);
  clearInterval(sampling);
  video.srcObject?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  el('message').textContent = message;
  if (session) {
    const row = {subject: session.subject, start: session.start, duration: Date.now() - session.start,
      peak: session.samples ? session.peak : null, average: session.samples ? (session.total / session.samples).toFixed(1) : null};
    save('sessions', [row, ...read('sessions')].slice(0, 100));
    session = null;
    history();
  }
  el('overlay').width = 0;
  el('state').textContent = 'Idle';
  el('placeholder').hidden = false;
  el('toggle').textContent = 'Start session';
  el('pause').disabled = true;
  el('subject').disabled = false;
  el('analysis').textContent = 'Detection starts with the camera.';
  el('faces').textContent = el('fps').textContent = '—';
  setBreak(false);
}
async function start() {
  const id = ++generation;
  el('toggle').textContent = 'Cancel';
  el('state').textContent = 'Starting';
  el('message').textContent = 'Allow camera access to start the session.';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({video: {width: {ideal: 1280}, height: {ideal: 720}}, audio: false});
    if (id !== generation) { stream.getTracks().forEach(track => track.stop()); return; }
    video.srcObject = stream;
    stream.getVideoTracks()[0].onended = () => { if (id === generation) finish('Camera disconnected.'); };
    await video.play();
    if (id !== generation) return;
    session = {subject: el('subject').value.trim() || 'Classroom session', start: Date.now(), peak: 0, total: 0, samples: 0, recent: []};
    el('placeholder').hidden = true;
    el('subject').disabled = true;
    el('toggle').textContent = 'Stop session';
    el('pause').disabled = false;
    el('state').textContent = 'Live';
    el('duration').textContent = '00:00';
    el('peak').textContent = '—';
    updateTrend([]);
    el('message').textContent = 'Camera is on. Video stays on this device.';
    el('analysis').textContent = 'Loading face detector…';
    let lastFrames = video.getVideoPlaybackQuality?.().totalVideoFrames, lastTime = performance.now();
    timer = setInterval(() => {
      const frames = video.getVideoPlaybackQuality?.().totalVideoFrames, now = performance.now();
      if (Number.isFinite(frames)) el('fps').textContent = Math.round((frames - lastFrames) * 1000 / (now - lastTime));
      lastFrames = frames; lastTime = now;
      el('duration').textContent = clock(Date.now() - session.start);
      if (breakUntil && Date.now() >= breakUntil) setBreak(false);
      if (breakUntil) el('breakTime').textContent = clock(breakUntil - Date.now());
    }, 1000);
    analyze(id);
  } catch (error) {
    if (generation === id) finish(error.name === 'NotAllowedError' ? 'Camera permission was denied. Allow access in your browser and try again.' : 'Could not open the camera. Check that it is connected and available.');
  }
}
el('toggle').onclick = () => el('state').textContent === 'Idle' ? start() : finish();
window.addEventListener('pagehide', () => { if (el('state').textContent !== 'Idle') finish(); });
