import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <App place={{ call: (path, init) => fetch(path, init), base: `${location.origin}/v1`, simulated: false }} />,
);
