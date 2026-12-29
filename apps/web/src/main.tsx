import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './app/App';
import { installUpdateRecovery } from './app/update-recovery';
import './app/update-recovery.css';
import './styles.css';
import './music/listening.css';

installUpdateRecovery();
createRoot(document.getElementById('root')!).render(
  <StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>,
);
