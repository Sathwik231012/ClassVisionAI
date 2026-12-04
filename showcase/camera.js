'use strict';

(() => {
  const button = document.getElementById('cameraToggle');
  const status = document.getElementById('cameraStatus');
  const video = document.getElementById('cameraPreview');
  const frame = document.getElementById('cameraFrame');
  let request = 0;
  let active = false;

  function stop(message) {
    request++;
    active = false;
    video.srcObject?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    frame.hidden = true;
    button.textContent = 'Start camera';
    status.textContent = message;
  }

  button.addEventListener('click', async () => {
    if (active) {
      stop('Camera is off.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = 'Open this page over HTTPS or localhost in a browser with camera support.';
      return;
    }

    const id = ++request;
    active = true;
    button.textContent = 'Cancel';
    status.textContent = 'Waiting for camera access…';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (id !== request) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      video.srcObject = stream;
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (id === request) stop('Camera disconnected. Reconnect it and try again.');
      });
      frame.hidden = false;
      await video.play();
      if (id !== request) return;
      button.textContent = 'Stop camera';
      status.textContent = 'Camera is on.';
    } catch (error) {
      if (id !== request) return;
      const messages = {
        NotAllowedError: 'Camera access was blocked. Allow camera access in the site or device settings and try again.',
        NotFoundError: 'No camera found. Connect a camera and try again.',
        NotReadableError: 'Camera could not start. Close other apps using it and try again.',
      };
      stop(messages[error.name] || 'Camera could not start. Check your camera and try again.');
    }
  });

  window.addEventListener('pagehide', () => stop('Camera is off.'));
})();
