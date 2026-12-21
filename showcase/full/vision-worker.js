const runtime = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304';
const modelRoot = 'https://storage.googleapis.com/mediapipe-models';
const onnxRuntime = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const expressionModel = 'https://huggingface.co/serengil/deepface/resolve/main/facial_expression_model_weights.onnx';
const emotionClasses = ['angry', 'disgust', 'fear', 'happy', 'sad', 'surprise', 'neutral'];
let face, pose, objects, emotionSession, lastPose = [], lastObjects = [];
let lastSecondary = -Infinity, lastEmotion = -Infinity;
const emotionCanvas = new OffscreenCanvas(48, 48);
const emotionContext = emotionCanvas.getContext('2d', {willReadFrequently: true});

async function loadExpressionModel() {
  importScripts(onnxRuntime + 'ort.wasm.min.js');
  ort.env.wasm.wasmPaths = onnxRuntime;
  ort.env.wasm.numThreads = 1;
  return ort.InferenceSession.create(expressionModel, {executionProviders: ['wasm']});
}

async function predictExpressions(bitmap, faces) {
  const input = new Float32Array(faces.length * 48 * 48);
  for (let i = 0; i < faces.length; i++) {
    const [left, top, right, bottom] = faces[i].box;
    const mx = (right - left) * 0.12, my = (bottom - top) * 0.12;
    const x = Math.max(0, left - mx) * bitmap.width;
    const y = Math.max(0, top - my) * bitmap.height;
    const width = Math.max(1, Math.min(1, right + mx) * bitmap.width - x);
    const height = Math.max(1, Math.min(1, bottom + my) * bitmap.height - y);
    emotionContext.drawImage(bitmap, x, y, width, height, 0, 0, 48, 48);
    const pixels = emotionContext.getImageData(0, 0, 48, 48).data;
    for (let pixel = 0; pixel < 48 * 48; pixel++) {
      const k = pixel * 4;
      input[i * 48 * 48 + pixel] = (0.299*pixels[k] + 0.587*pixels[k+1] + 0.114*pixels[k+2]) / 255;
    }
  }
  const tensor = new ort.Tensor('float32', input, [faces.length, 48, 48, 1]);
  const output = await emotionSession.run({[emotionSession.inputNames[0]]: tensor});
  const values = output[emotionSession.outputNames[0]].data;
  faces.forEach((face, i) => {
    face.emotionScores = Object.fromEntries(emotionClasses.map((name, j) => [name, values[i*7+j]]));
  });
}

async function initialize() {
  const {FilesetResolver, FaceLandmarker, PoseLandmarker, ObjectDetector} = await import(runtime + '/vision_bundle.mjs');
  const files = await FilesetResolver.forVisionTasks(runtime + '/wasm');
  face = await FaceLandmarker.createFromOptions(files, {
    baseOptions: {modelAssetPath: modelRoot + '/face_landmarker/face_landmarker/float16/1/face_landmarker.task'},
    runningMode: 'VIDEO', numFaces: 12, outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true
  });
  self.postMessage({type: 'progress', message: 'Face landmarks ready. Loading behaviour and expression models…'});
  const secondary = await Promise.allSettled([
    PoseLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: modelRoot + '/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task'},
      runningMode: 'VIDEO', numPoses: 8
    }),
    ObjectDetector.createFromOptions(files, {
      baseOptions: {modelAssetPath: modelRoot + '/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite'},
      runningMode: 'VIDEO', scoreThreshold: 0.35, categoryAllowlist: ['person', 'cell phone']
    }),
    loadExpressionModel()
  ]);
  pose = secondary[0].status === 'fulfilled' ? secondary[0].value : null;
  objects = secondary[1].status === 'fulfilled' ? secondary[1].value : null;
  emotionSession = secondary[2].status === 'fulfilled' ? secondary[2].value : null;
  if (!emotionSession) console.warn('Expression model unavailable:', secondary[2].reason);
  self.postMessage({type: 'ready', pose: !!pose, objects: !!objects, emotion: !!emotionSession});
}

self.onmessage = async ({data}) => {
  if (data.type === 'init') {
    try { await initialize(); }
    catch (error) { self.postMessage({type: 'error', message: String(error.message || error)}); }
    return;
  }
  const {bitmap, timestamp} = data;
  try {
    const result = face.detectForVideo(bitmap, timestamp);
    if (timestamp - lastSecondary >= 1200) {
      lastSecondary = timestamp;
      if (pose) lastPose = pose.detectForVideo(bitmap, timestamp).landmarks;
      if (objects) {
        lastObjects = objects.detectForVideo(bitmap, timestamp).detections.map(detection => ({
          name: detection.categories[0].categoryName,
          box: detection.boundingBox
        }));
      }
    }
    const faces = result.faceLandmarks.map((points, index) => {
      const xs = points.map(p => p.x), ys = points.map(p => p.y);
      return {
        box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        matrix: result.facialTransformationMatrixes[index]?.data,
        expression: Object.fromEntries((result.faceBlendshapes[index]?.categories || []).map(c => [c.categoryName, c.score]))
      };
    });
    if (emotionSession && faces.length && timestamp - lastEmotion >= 2500) {
      lastEmotion = timestamp;
      try { await predictExpressions(bitmap, faces); }
      catch (error) {
        console.warn('Expression inference failed:', error);
        emotionSession = null;
        self.postMessage({type: 'warning', message: 'Trained expression model unavailable. Facial landmark estimates are being used.'});
      }
    }
    self.postMessage({type: 'frame', faces, poses: lastPose, objects: lastObjects, width: bitmap.width, height: bitmap.height});
  } catch (error) {
    self.postMessage({type: 'error', message: String(error.message || error)});
  } finally { bitmap.close(); }
};
