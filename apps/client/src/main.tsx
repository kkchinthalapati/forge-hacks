import React, { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { initTheme } from './lib/themeStore.ts';
import './index.css';

const App = lazy(() => import('./App.tsx').then((m) => ({ default: m.App })));
const LandingPage = lazy(() => import('./components/LandingPage.tsx').then((m) => ({ default: m.LandingPage })));
const CollabJoinView = lazy(() => import('./components/CollabJoinView.tsx').then((m) => ({ default: m.CollabJoinView })));

initTheme();

function Root() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  // The #token= on this page is a room invite. App would store it as the owner token, so it must never mount here.
  if (path === '/collab/join') return <CollabJoinView />;
  // Host links carry a token in the hash and must open the workspace directly.
  if (path === '/' && !new URLSearchParams(window.location.hash.slice(1)).has('token')) return <LandingPage />;
  return <App />;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Suspense fallback={<div className="p-6 text-[14px] text-fg-subtle" role="status">Loading FORGE…</div>}>
      <Root />
    </Suspense>
  </React.StrictMode>,
);
