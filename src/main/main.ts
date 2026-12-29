import { app, BrowserWindow, screen } from 'electron';
import path from 'node:path';

const WIDTH = 720;
const HEIGHT = 56;
const TOP_MARGIN = 12;

export function createOverlay(): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: Math.round(workArea.x + (workArea.width - WIDTH) / 2),
    y: workArea.y + TOP_MARGIN,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
    },
  });
  // Must come before the window is ever shown, so no frame can be captured.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.once('ready-to-show', () => {
    win.show();
    console.log('overlay shown', JSON.stringify({ visible: win.isVisible(), bounds: win.getBounds() }));
  });
  void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  return win;
}

void app.whenReady().then(() => {
  createOverlay();
});

app.on('window-all-closed', () => app.quit());
