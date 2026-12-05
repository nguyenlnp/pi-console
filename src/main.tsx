import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Plus Jakarta Sans with the Vietnamese subset, weights 300-700 (used only by the optional nguyenlnp theme; the browser fetches it only then)
import '@fontsource/plus-jakarta-sans/vietnamese-300.css';
import '@fontsource/plus-jakarta-sans/vietnamese-400.css';
import '@fontsource/plus-jakarta-sans/vietnamese-500.css';
import '@fontsource/plus-jakarta-sans/vietnamese-600.css';
import '@fontsource/plus-jakarta-sans/vietnamese-700.css';
import '@fontsource/plus-jakarta-sans/latin-300.css';
import '@fontsource/plus-jakarta-sans/latin-400.css';
import '@fontsource/plus-jakarta-sans/latin-500.css';
import '@fontsource/plus-jakarta-sans/latin-600.css';
import '@fontsource/plus-jakarta-sans/latin-700.css';
import '@fontsource/plus-jakarta-sans/latin-ext-400.css';
import '@fontsource/plus-jakarta-sans/latin-ext-600.css';
import './styles/tokens.css';
import './styles/app.css';
import App from './App';
import { Locked } from './components/Locked';
import { hasToken, takeTokenFromLink, UNAUTHORIZED } from './api';

const root = createRoot(document.getElementById('root')!);
const showLocked = () => root.render(<Locked />);
window.addEventListener(UNAUTHORIZED, showLocked, { once: true });
// a link pasted into an open tab changes only the hash, so start over with the new token
window.addEventListener('hashchange', () => void takeTokenFromLink().then((ok) => ok && location.reload()));
void takeTokenFromLink().then(() => {
  if (!hasToken()) return showLocked();
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
