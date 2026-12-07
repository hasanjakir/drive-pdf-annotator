import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { applyTheme } from './theme';

applyTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// Stop iPad Safari from zooming the whole app; the viewer handles pinch itself.
document.addEventListener('gesturestart', (e) => e.preventDefault());

// Show unexpected errors on screen so problems can be reported with a screenshot.
function showError(msg: string) {
  let box = document.getElementById('error-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'error-box';
    box.style.cssText =
      'position:fixed;left:12px;right:12px;bottom:12px;z-index:99;background:#fff5f5;color:#a51111;border:1px solid #ffc9c9;border-radius:10px;padding:10px 14px;font:13px system-ui;white-space:pre-wrap;box-shadow:0 4px 16px rgba(0,0,0,.15)';
    box.onclick = () => box!.remove();
    document.body.appendChild(box);
  }
  box.textContent = 'Something went wrong (tap to dismiss):\n' + msg;
}
window.addEventListener('error', (e) => showError(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => {
  const msg = String(e.reason?.message ?? e.reason);
  if (!/cancel/i.test(msg)) showError(msg);
});
