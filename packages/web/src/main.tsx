import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, leaveForStart } from './App.js';
import { Broke } from './components/Broke.js';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Broke onLeave={leaveForStart}>
      <App />
    </Broke>
  </StrictMode>,
);
