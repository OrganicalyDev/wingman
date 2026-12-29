// Static bar for now: the buttons are wired up by later tasks.
import { startCapture, stopCapture } from './audio';

window.wingman.on('capture-start', () => {
  startCapture().catch((error: unknown) => console.error('audio capture failed:', error));
});
window.wingman.on('capture-stop', () => stopCapture());
