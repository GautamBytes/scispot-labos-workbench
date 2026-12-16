import React, { useEffect, useRef, useState } from 'react';
import type { CalibrationStateResponse, JazzStateResponse, ScibotStateResponse } from '../shared/types';
import { api } from './api';
import { CalibrationDemo } from './components/CalibrationDemo';
import { JazzDemo } from './components/JazzDemo';
import { ScibotDemo } from './components/ScibotDemo';

type TabId = 'jazz' | 'scibot' | 'calibration';

export const App: React.FC = () => {
  const revision = useRef(0);
  const [activeTab, setActiveTab] = useState<TabId>('jazz');
  const [jazzState, setJazzState] = useState<JazzStateResponse | null>(null);
  const [scibotState, setScibotState] = useState<ScibotStateResponse | null>(null);
  const [calState, setCalState] = useState<CalibrationStateResponse | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadAll() {
    const current = ++revision.current;
    try {
      const [j, s, c] = await Promise.all([
        api.getJazzState(),
        api.getScibotState(),
        api.getCalibrationState(),
      ]);
      if (current !== revision.current) return;
      setJazzState(j);
      setScibotState(s);
      setCalState(c);
      setError(null);
    } catch (err) {
      if (current === revision.current) setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleReset() {
    ++revision.current;
    setBusy(true);
    setError(null);
    try {
      const res = await api.resetAll();
      setJazzState(res.jazz);
      setScibotState(res.scibot);
      setCalState(res.calibration);
      setResetNonce((n) => n + 1);
      setActiveTab('jazz');
      window.scrollTo(0, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function switchTab(next: TabId) {
    setActiveTab(next);
    window.scrollTo(0, 0);
    void loadAll();
  }

  return (
    <div className="app-shell">
      <header className="spot-nav">
        <h1>
          <svg width="31" height="31" viewBox="0 0 32 32" aria-hidden="true">
            <circle cx="8" cy="11" r="6" fill="#7952ed" />
            <circle cx="23" cy="8" r="4" fill="#4cbff2" />
            <circle cx="17" cy="23" r="7" fill="#c596f7" />
            <circle cx="29" cy="21" r="3" fill="#f598be" />
          </svg>
          Scispot <span>LabOS</span>
        </h1>
        <nav aria-label="Workspace">
          {(['jazz', 'scibot', 'calibration'] as const).map((tab, i) => (
            <button
              key={tab}
              data-testid={'tab-' + tab}
              disabled={busy}
              aria-current={activeTab === tab ? 'page' : undefined}
              onClick={() => switchTab(tab)}
            >
              {['Jazz', 'Scibot', 'Evidence'][i]}
            </button>
          ))}
        </nav>
        <div>
          <small>Sample data</small>
          <button className="btn btn-sm" data-testid="btn-reset-demo" disabled={busy} onClick={handleReset}>
            Reset demo
          </button>
        </div>
      </header>

      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <main>
        {activeTab === 'jazz' && jazzState && (
          <JazzDemo
            key={`jazz-${resetNonce}`}
            state={jazzState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setJazzState}
            onError={setError}
          />
        )}
        {activeTab === 'scibot' && scibotState && (
          <ScibotDemo
            key={`scibot-${resetNonce}`}
            state={scibotState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setScibotState}
            onError={setError}
          />
        )}
        {activeTab === 'calibration' && calState && (
          <CalibrationDemo
            key={`calibration-${resetNonce}`}
            state={calState}
            busy={busy}
            setBusy={setBusy}
            onUpdate={setCalState}
            onError={setError}
          />
        )}
        {(!jazzState || !scibotState || !calState) && !error && (
          <div className="card">Loading synthetic materials-testing workspace…</div>
        )}
      </main>
      <footer className="spot-footer" data-testid="prototype-label">
        Independent Scispot-inspired prototype · Fictional materials records · Local actions only
      </footer>
    </div>
  );
};
