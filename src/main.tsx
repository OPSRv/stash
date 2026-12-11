import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import App from './App';
import { installContextMenuGuard } from './shared/contextMenuGuard';

installContextMenuGuard(window);

// Outside Tauri (plain `npm run dev`, e2e) there is no vibrancy layer behind
// the translucent popup, so the page background shows through as white and
// washes the dark theme out. Mark the root so tokens.css can paint a stand-in.
if (!('__TAURI_INTERNALS__' in window)) {
  document.documentElement.classList.add('no-tauri');
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />);
