import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CalendarPage } from './CalendarPage';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('missing #root element');

createRoot(root).render(
  <StrictMode>
    <CalendarPage />
  </StrictMode>,
);
