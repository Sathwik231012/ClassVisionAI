/* Browser-only ClassVisionAI: camera, model worker and local session storage. */
const BrowserClassVision = (() => {
  const storageKey = 'classvision.full.v1.';
  const classes = ['attentive', 'head_down', 'phone_usage', 'raised_hand', 'side_talk'];
  const bins = ['0-20', '21-40', '41-60', '61-80', '81-100'];
  let active = null, stream = null, worker = null, video = null, overlay = null;
  let captureTimer, loadingTimer, busy = false, generation = 0, nextTrack = 1;
  let tracks = [], latest = {}, lastSample = 0, lastBreak = 0, lowSince = null;
  let lastFrameTime = 0, lastFrameCount = 0, previewFps = 0;
  let unlockSession = null;
  const read = key => {
    try { return JSON.parse(localStorage.getItem(storageKey + key)) || []; }
    catch { return []; }
  };
  function write(key, value) {
    localStorage.setItem(storageKey + key, JSON.stringify(value));
  }
  function freshAnalytics() {
    return {
      attention_distribution: Object.fromEntries(bins.map(key => [key, 0])),
      attention_timeline: [], behaviour_timeline: [], emotion_summary: {},
      peak_attention: 0, lowest_attention: 0, avg_attention: 0, samples: 0, total: 0
    };
  }
  function updateStoredSession() {
    if (!active) return;
    const records = read('sessions').filter(row => row.id !== active.id);
    write('sessions', [active, ...records]);
  }
  function recoverSessions() {
    const records = read('sessions');
    let changed = false;
    for (const row of records) {
      if (row.is_active) {
        row.is_active = false;
        row.ended_at = row.last_seen || row.started_at;
        changed = true;
      }
    }
    if (changed) write('sessions', records);
  }
  function recordSample(students, now, force = false) {
    if (!active || (!force && now - lastSample < 10000)) return;
    lastSample = now;
    active.last_seen = new Date(now).toISOString();
    if (students.length) {
      const stats = active.analytics;
      const minute = new Date(Math.floor(now / 60000) * 60000).toISOString();
      let point = stats.attention_timeline.at(-1);
      let behaviour = stats.behaviour_timeline.at(-1);
      if (point?.timestamp !== minute) {
        point = {timestamp: minute, avg_score: 0, total: 0, count: 0};
        behaviour = {timestamp: minute, ...Object.fromEntries(classes.map(key => [key, 0]))};
        stats.attention_timeline.push(point);
        stats.behaviour_timeline.push(behaviour);
        if (stats.attention_timeline.length > 720) {
          stats.attention_timeline.shift();
          stats.behaviour_timeline.shift();
        }
      }
      for (const student of students) {
        const score = student.attention_score;
        if (student.behaviour in behaviour) behaviour[student.behaviour]++;
        if (student.dominant_emotion) stats.emotion_summary[student.dominant_emotion] = (stats.emotion_summary[student.dominant_emotion] || 0) + 1;
        if (score === null) continue;
        stats.attention_distribution[bins[Math.min(4, Math.max(0, Math.ceil(score / 20) - 1))]]++;
        stats.lowest_attention = stats.samples ? Math.min(stats.lowest_attention, score) : score;
        stats.peak_attention = Math.max(stats.peak_attention, score);
        stats.samples++;
        stats.total += score;
        point.total += score;
        point.count++;
      }
      point.avg_score = point.count ? point.total / point.count : 0;
      stats.avg_attention = stats.samples ? stats.total / stats.samples : 0;
      active.avg_attention_score = stats.avg_attention;
      active.total_students_detected = Math.max(active.total_students_detected, students.length);
    }
    try { updateStoredSession(); }
    catch { showToast('Browser storage is full. New session history could not be saved.', 'error'); }
  }
  function releaseCamera() {
    generation++;
    clearInterval(captureTimer);
    clearTimeout(loadingTimer);
    worker?.terminate();
    worker = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (video) video.srcObject = null;
    if (overlay) overlay.getContext('2d').clearRect(0, 0, overlay.width, overlay.height);
    busy = false;
    unlockSession?.();
    unlockSession = null;
  }
  function endSession() {
    if (!active) { releaseCamera(); return; }
    if (Date.now() - lastSample >= 10000 || !active.analytics.samples) recordSample(latest.students || [], Date.now(), true);
    active.is_active = false;
    active.ended_at = new Date().toISOString();
    try { updateStoredSession(); }
    catch { showToast('Could not save the completed session.', 'error'); }
    active = null;
    releaseCamera();
  }

  async function startSession(params) {
    if (active) throw new Error('A session is already running.');
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access requires a supported browser and HTTPS.');
    if (navigator.locks) {
      const acquired = await new Promise(resolve => {
        navigator.locks.request('classvision.monitor', {ifAvailable: true}, lock => {
          if (!lock) { resolve(false); return; }
          recoverSessions();
          resolve(true);
          return new Promise(release => { unlockSession = release; });
        }).catch(() => resolve(false));
      });
      if (!acquired) throw new Error('ClassVisionAI is already monitoring in another tab.');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 24}}, audio: false
      });
      active = {
        id: Date.now(), session_name: params.get('session_name') || 'Classroom Session',
        subject: params.get('subject') || '', instructor: params.get('instructor') || '',
        started_at: new Date().toISOString(), ended_at: null, is_active: true,
        avg_attention_score: 0, total_students_detected: 0, analytics: freshAnalytics()
      };
      tracks = []; latest = {}; nextTrack = 1; lastSample = 0;
      lowSince = null; lastBreak = Date.now();
      updateStoredSession();
      return {status: 'started', session_id: active.id};
    } catch (error) {
      active = null;
      releaseCamera();
      throw error;
    }
  }

  function center(box) { return [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]; }
  function boxDistance(a, b) {
    const ac = center(a), bc = center(b);
    return Math.hypot(ac[0] - bc[0], ac[1] - bc[1]);
  }
  function trackFaces(faces, now) {
    tracks = tracks.filter(track => now - track.seen < 2200);
    const candidates = [];
    for (let i = 0; i < faces.length; i++) {
      for (const track of tracks) {
        const distance = boxDistance(faces[i].box, track.box);
        const threshold = Math.max(0.065, (track.box[2] - track.box[0]) * 0.7);
        if (distance < threshold) candidates.push({i, track, distance});
      }
    }
    candidates.sort((a,b) => a.distance - b.distance);
    const assigned = new Map(), used = new Set();
    for (const {i, track} of candidates) {
      if (assigned.has(i) || used.has(track.id)) continue;
      assigned.set(i, track); used.add(track.id);
    }
    return faces.map((face, i) => {
      const track = assigned.get(i) || {id: nextTrack++, score: null};
      if (!assigned.has(i)) tracks.push(track);
      track.box = face.box; track.seen = now;
      return track;
    });
  }
  function facialExpression(values) {
    const mean = (...keys) => keys.reduce((sum,key) => sum + (values[key] || 0), 0) / keys.length;
    const signals = {
      happy: mean('mouthSmileLeft','mouthSmileRight'),
      sad: mean('mouthFrownLeft','mouthFrownRight'),
      angry: mean('browDownLeft','browDownRight'),
      surprise: Math.min(mean('eyeWideLeft','eyeWideRight'), values.jawOpen || 0),
      fear: Math.min(mean('eyeWideLeft','eyeWideRight'), mean('mouthStretchLeft','mouthStretchRight')),
      disgust: mean('noseSneerLeft','noseSneerRight')
    };
    const highest = Object.entries(signals).sort((a,b) => b[1]-a[1])[0];
    return highest[1] >= 0.42 ? highest[0] : 'neutral';
  }
  const expressionLabels = {neutral:'Neutral', happy:'Happy', sad:'Sad', angry:'Angry', surprise:'Surprise', fear:'Fear', disgust:'Disgust'};
  function headAngles(matrix) {
    if (!matrix || matrix.length !== 16) return {yaw: null, pitch: null};
    const degrees = 180 / Math.PI;
    return {yaw: Math.atan2(matrix[8], matrix[10]) * degrees,
            pitch: Math.atan2(-matrix[9], Math.hypot(matrix[8], matrix[10])) * degrees};
  }
  function contains(box, point) { return point[0] >= box[0] && point[0] <= box[2] && point[1] >= box[1] && point[1] <= box[3]; }
  function normalizeObjects(result) {
    return result.objects.map(({name, box}) => ({
      name, box: [box.originX/result.width, box.originY/result.height,
        (box.originX+box.width)/result.width, (box.originY+box.height)/result.height]
    }));
  }
  function matchPeople(result) {
    const detections = normalizeObjects(result);
    const bodies = detections.filter(d => d.name === 'person');
    const used = new Set();
    const candidates = result.faces.map(face => {
      const body = bodies.filter(b => !used.has(b) && contains(b.box, center(face.box)))
        .sort((a,b) => boxDistance(face.box, [a.box[0],a.box[1],a.box[2],a.box[1]+(a.box[3]-a.box[1])*.45]) -
          boxDistance(face.box, [b.box[0],b.box[1],b.box[2],b.box[1]+(b.box[3]-b.box[1])*.45]))[0];
      if (body) used.add(body);
      return {...face, body:body?.box};
    });
    for (const body of bodies) {
      if (used.has(body)) continue;
      const [x,y,right,bottom] = body.box;
      const width = right-x, height = bottom-y;
      const headBox = [x+width*.2,y,right-width*.2,y+height*.3];
      candidates.push({box:headBox, body:body.box, matrix:null, expression:{}, faceUnavailable:true});
    }
    return {candidates, phones:detections.filter(d => d.name === 'cell phone')};
  }
  function classify(face, angles, poses, phones) {
    const head = center(face.box);
    const faceHeight = face.box[3]-face.box[1];
    let bestPose = null, distance = Math.max(.055, faceHeight*.8);
    for (const landmarks of poses) {
      const nose = landmarks[0];
      if (!nose || nose.visibility < .4) continue;
      const d = Math.hypot(nose.x-head[0], nose.y-head[1]);
      if (d < distance || (!bestPose && face.faceUnavailable && face.body && contains(face.body,[nose.x,nose.y]))) {
        distance = d; bestPose = landmarks;
      }
    }

    // Scale pose thresholds to the person's region, as the Python crop-based classifier does.
    const bodyHeight = Math.max(.10, face.body ? face.body[3]-face.body[1] : faceHeight*4);
    const bodyWidth = Math.max(.08, face.body ? face.body[2]-face.body[0] : (face.box[2]-face.box[0])*2.5);
    const pitchDown = angles.pitch === null ? null : -angles.pitch;
    const visible = (point, confidence=.5) => point && point.visibility > confidence;
    const nearbyPhone = face.body && phones.some(phone => contains(face.body, center(phone.box)));

    if (bestPose) {
      const [nose, leftShoulder, rightShoulder, leftElbow, rightElbow, leftWrist, rightWrist] = [0,11,12,13,14,15,16].map(index => bestPose[index]);
      for (const [wrist, shoulder] of [[leftWrist,leftShoulder],[rightWrist,rightShoulder]]) {
        if (visible(wrist) && visible(shoulder) && wrist.y < shoulder.y-.10*bodyHeight) return 'raised_hand';
      }
      const shouldersVisible = visible(leftShoulder,.4) && visible(rightShoulder,.4);
      const shoulderY = shouldersVisible ? (leftShoulder.y+rightShoulder.y)/2 : head[1]+faceHeight;
      const wrists = [leftWrist,rightWrist].filter(wrist => visible(wrist,.35));
      const normDistance = (a,b) => Math.hypot((a.x-b.x)/bodyWidth,(a.y-b.y)/bodyHeight);
      const wristNearFace = visible(nose,.35) && wrists.some(wrist => normDistance(wrist,nose)<.30);
      const wristInPhoneZone = visible(nose,.35) && wrists.some(wrist => wrist.y>nose.y && wrist.y<shoulderY+.15*bodyHeight);
      const twoHandsTogether = wrists.length===2 && normDistance(wrists[0],wrists[1])<.20;
      const armBent = [[leftElbow,leftWrist],[rightElbow,rightWrist]].some(([elbow,wrist]) => visible(elbow,.35)&&visible(wrist,.35)&&wrist.y<elbow.y);
      const lookingDown = pitchDown !== null && pitchDown>10;
      const phoneAtWrist = face.body && phones.some(phone => {
        const [x,y]=center(phone.box);
        return contains(face.body,[x,y]) && wrists.some(wrist => normDistance(wrist,{x,y})<.22);
      });
      if (phoneAtWrist || (nearbyPhone && lookingDown) ||
          (lookingDown && (wristNearFace || twoHandsTogether || (wristInPhoneZone && armBent))) ||
          (wristInPhoneZone && twoHandsTogether)) return 'phone_usage';
      if ((pitchDown !== null && pitchDown>35) ||
          (visible(nose,.4) && shouldersVisible && nose.y>shoulderY-.05*bodyHeight)) return 'head_down';
      if ((angles.yaw !== null && Math.abs(angles.yaw)>40) ||
          (visible(bestPose[7],.3) && visible(bestPose[8],.3) && Math.abs(bestPose[7].visibility-bestPose[8].visibility)>.5)) return 'side_talk';
      return face.faceUnavailable ? 'unknown' : 'attentive';
    }
    if (nearbyPhone && pitchDown !== null && pitchDown>10) return 'phone_usage';
    if (pitchDown !== null && pitchDown>35) return 'head_down';
    if (angles.yaw !== null && Math.abs(angles.yaw)>40) return 'side_talk';
    return angles.yaw !== null && Math.abs(angles.yaw)<=30 && Math.abs(angles.pitch)<=25 ? 'attentive' : 'unknown';
  }

  function expressionWeight(scores) {
    if (!scores) return .5;
    const positive = scores.happy + .5*scores.surprise + .3*scores.neutral;
    const negative = scores.sad + scores.angry + scores.disgust + .7*scores.fear;
    return .2 + .8*(Math.max(-1,Math.min(1,positive-negative))+1)/2;
  }

  function faceStudents(result, now) {
    const {candidates, phones} = matchPeople(result);
    const assigned = trackFaces(candidates, now);
    const weight = {attentive:1, raised_hand:1, head_down:0, phone_usage:.1, side_talk:.3, unknown:.5};
    return candidates.map((face,i) => {
      const track = assigned[i], angles = headAngles(face.matrix);
      const behaviour = classify(face, angles, result.poses, phones);
      if (face.emotionScores) {
        track.emotionScores = face.emotionScores;
        track.emotionAt = now;
      }
      const scores = !face.faceUnavailable && now-(track.emotionAt || 0)<5500 ? track.emotionScores : null;
      const expression = face.faceUnavailable ? null : scores
        ? Object.entries(scores).sort((a,b)=>b[1]-a[1])[0][0]
        : facialExpression(face.expression);
      const gaze = angles.yaw === null ? .5 : Math.max(0,1-Math.max(0,Math.abs(angles.yaw)-25)*.012-Math.max(0,Math.abs(angles.pitch)-20)*.018);
      const raw = 100*(.45*gaze+.35*weight[behaviour]+.20*expressionWeight(scores));
      const available = !face.faceUnavailable || behaviour !== 'unknown';
      const score = available ? Math.round(track.score === null ? raw : .3*raw+.7*track.score) : null;
      track.score = score;
      const label = score === null ? 'Insufficient cues' : score>=80 ? 'Highly Attentive' : score>=60 ? 'Attentive' : score>=40 ? 'Partially Attentive' : score>=20 ? 'Distracted' : 'Not Attentive';
      const color = score === null ? '#94a3b8' : score>=80 ? '#22c55e' : score>=60 ? '#84cc16' : score>=40 ? '#f59e0b' : score>=20 ? '#f97316' : '#ef4444';
      return {track_id:track.id, bbox:face.body || face.box, attention_score:score, attention_label:label,
        attention_color:color, behaviour, dominant_emotion:expression, expression_label:expressionLabels[expression] || '',
        expression_source: scores ? 'DeepFace' : face.faceUnavailable ? null : 'landmarks'};
    });
  }
  function draw(students) {
    overlay.width = video.videoWidth;
    overlay.height = video.videoHeight;
    const ctx = overlay.getContext('2d'), w = overlay.width, h = overlay.height;
    ctx.font = 'bold ' + Math.max(12, Math.round(w/70)) + 'px system-ui';
    ctx.lineWidth = Math.max(2, w/480);
    for (const student of students) {
      const [x1,y1,x2,y2] = student.bbox;
      const x = x1*w, y = y1*h, width = (x2-x1)*w, height = (y2-y1)*h;
      ctx.strokeStyle = student.attention_color;
      ctx.strokeRect(x,y,width,height);
      const text = '#' + student.track_id + ' · ' + (student.attention_score === null ? '—' : student.attention_score + '%');
      ctx.fillStyle = '#122238';
      ctx.fillRect(x, Math.max(0,y-24), ctx.measureText(text).width+8,24);
      ctx.fillStyle = '#fff';
      ctx.fillText(text,x+4,Math.max(17,y-6));
    }
  }
  async function attach(onData, onEnd) {
    if (!active || !stream) return;
    video = document.getElementById('videoFeed');
    overlay = document.getElementById('visionOverlay');
    const status = document.getElementById('visionStatus');
    const id = ++generation;
    video.srcObject = stream;
    try { await video.play(); }
    catch (error) { endSession(); onEnd(error.message); return; }
    if (generation !== id) return;
    stream.getVideoTracks()[0].onended = () => {
      if (generation === id) { endSession(); onEnd('Camera disconnected.'); }
    };
    status.textContent = 'Camera active. Loading AI models…';
    lastFrameTime = performance.now();
    lastFrameCount = video.getVideoPlaybackQuality?.().totalVideoFrames || 0;
    worker = new Worker('/full/vision-worker.js');
    const existingWorker = worker;
    const fail = message => {
      if (generation !== id) return;
      clearInterval(captureTimer); clearTimeout(loadingTimer);
      existingWorker.terminate(); worker = null; busy = false;
      status.textContent = 'Analysis unavailable: ' + message + '. Stop and restart the session to retry.';
    };
    worker.onerror = event => fail(event.message || 'could not load vision worker');
    worker.onmessage = ({data}) => {
      if (generation !== id) return;
      if (data.type === 'error') { fail(data.message); return; }
      if (data.type === 'progress' || data.type === 'warning') { status.textContent = data.message; return; }
      if (data.type === 'ready') {
        clearTimeout(loadingTimer);
        const missing = [!data.pose && 'body pose', !data.objects && 'phone detection', !data.emotion && 'trained expression model'].filter(Boolean);
        status.textContent = missing.length ? 'Face analysis active. Unavailable: ' + missing.join(', ') : 'On-device face, body, object and DeepFace expression analysis active.';
        captureTimer = setInterval(async () => {
          if (busy || generation !== id || video.readyState < 2) return;
          busy = true;
          try {
            const width = Math.min(960, video.videoWidth);
            const bitmap = await createImageBitmap(video, {resizeWidth: width, resizeHeight: Math.round(video.videoHeight*width/video.videoWidth)});
            if (generation !== id || !worker) { bitmap.close(); return; }
            worker.postMessage({type:'frame', bitmap, timestamp:performance.now()}, [bitmap]);
          } catch (error) { fail(error.message); }
        }, 350);
        return;
      }
      busy = false;
      const now = Date.now(), t = performance.now(), count = video.getVideoPlaybackQuality?.().totalVideoFrames;
      if (Number.isFinite(count) && t > lastFrameTime) previewFps = (count - lastFrameCount)*1000/(t-lastFrameTime);
      lastFrameTime = t; lastFrameCount = count || 0;
      const students = faceStudents(data, now);
      const scored = students.filter(s => s.attention_score !== null);
      const average = scored.length ? scored.reduce((sum,s) => sum+s.attention_score,0)/scored.length : 0;
      latest = {students, student_count: students.length, class_attention: average, preview_fps: previewFps};
      draw(students);
      if (!BreakState.isOnBreak) {
        recordSample(students, now);
        if (scored.length && average < 45) lowSince ??= now; else lowSince = null;
        if (now-lastBreak >= 45*60000 || (lowSince && now-lowSince >= 5*60000 && now-lastBreak >= 20*60000)) {
          showAlert('Consider a short break based on the session duration and visual activity.');
          lastBreak = now; lowSince = null;
        }
      }
      onData(latest);
    };
    loadingTimer = setTimeout(() => fail('model loading timed out'), 120000);
    worker.postMessage({type:'init'});
  }

  function response(data, status = 200) {
    return new Response(JSON.stringify(data), {status, headers:{'Content-Type':'application/json'}});
  }
  async function request(path, options = {}) {
    const url = new URL(path, location.origin), method = options.method || 'GET';
    try {
      if (url.pathname === '/api/health') return response({device: 'Browser', camera_open: !!stream});
      if (url.pathname === '/api/session/status') return response({is_running: !!active, session_id: active?.id, data: latest});
      if (url.pathname === '/api/session/start' && method === 'POST') return response(await startSession(url.searchParams));
      if (url.pathname === '/api/session/stop' && method === 'POST') { endSession(); return response({status:'stopped'}); }
      if (url.pathname === '/api/sessions') return response(read('sessions').map(({analytics, ...record}) => record));
      if (url.pathname === '/api/analytics/current') {
        const row = active || read('sessions')[0];
        return response(row?.analytics || {error:'No sessions yet'});
      }
      if (url.pathname.startsWith('/api/analytics/session/')) {
        const row = read('sessions').find(item => String(item.id) === url.pathname.split('/').at(-1));
        return response(row?.analytics || {error:'Session not found'});
      }
      if (url.pathname.startsWith('/api/timetable')) {
        const entries = read('timetable');
        if (method === 'GET') return response(entries);
        const id = Number(url.pathname.split('/').at(-1));
        if (method === 'DELETE') { write('timetable', entries.filter(item => item.id !== id)); return response({status:'deleted'}); }
        const item = JSON.parse(options.body);
        if (!item.subject?.trim() || !item.start_time || !item.end_time || item.start_time >= item.end_time || item.day_of_week < 0 || item.day_of_week > 6) return response({error:'Check the class name and times'}, 400);
        if (method === 'PUT') {
          const index = entries.findIndex(entry => entry.id === id);
          if (index < 0) return response({error:'Class not found'},404);
          entries[index] = {...item, id};
        } else entries.push({...item, id:Date.now()});
        write('timetable', entries);
        return response({status:'saved'});
      }
      if (url.pathname === '/api/break/acknowledge') {
        lastBreak = Date.now(); lowSince = null;
        return response({status:'ok'});
      }
      return response({error:'Unavailable operation'},404);
    } catch (error) { return response({error:error.message},400); }
  }
  if (navigator.locks) navigator.locks.request('classvision.monitor', {ifAvailable: true}, lock => { if (lock) recoverSessions(); }).catch(() => {});
  else recoverSessions();
  window.addEventListener('pagehide', endSession);
  return {request, attach, endSession, expressionLabels};
})();
