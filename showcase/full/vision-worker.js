const runtime = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304';
const modelRoot = 'https://storage.googleapis.com/mediapipe-models';
let face, pose, objects, lastPose = [], lastObjects = [], lastSecondary = -Infinity;

async function initialize() {
  const {FilesetResolver, FaceLandmarker, PoseLandmarker, ObjectDetector} = await import(runtime + '/vision_bundle.mjs');
  const files = await FilesetResolver.forVisionTasks(runtime + '/wasm');
  face = await FaceLandmarker.createFromOptions(files, {
    baseOptions: {modelAssetPath: modelRoot + '/face_landmarker/face_landmarker/float16/1/face_landmarker.task'},
    runningMode: 'VIDEO', numFaces: 12, outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true
  });
  self.postMessage({type: 'progress', message: 'Face landmarks ready. Loading body and object models…'});
  const secondary = await Promise.allSettled([
    PoseLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: modelRoot + '/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task'},
      runningMode: 'VIDEO', numPoses: 8
    }),
    ObjectDetector.createFromOptions(files, {
      baseOptions: {modelAssetPath: modelRoot + '/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite'},
      runningMode: 'VIDEO', scoreThreshold: 0.35, categoryAllowlist: ['person', 'cell phone']
    })
  ]);
  pose = secondary[0].status === 'fulfilled' ? secondary[0].value : null;
  objects = secondary[1].status === 'fulfilled' ? secondary[1].value : null;
  self.postMessage({type: 'ready', pose: !!pose, objects: !!objects});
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
    self.postMessage({type: 'frame', faces, poses: lastPose, objects: lastObjects, width: bitmap.width, height: bitmap.height});
  } catch (error) {
    self.postMessage({type: 'error', message: String(error.message || error)});
  } finally { bitmap.close(); }
};
