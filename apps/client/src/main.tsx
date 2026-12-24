import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { initTheme } from './lib/themeStore.ts';
import './index.css';

initTheme();

// Host links carry a token in the hash and must open the workspace directly.
const showLanding = window.location.pathname === '/' && !new URLSearchParams(window.location.hash.slice(1)).has('token');

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {showLanding ? <LandingPage /> : <App />}
  </React.StrictMode>,
);
