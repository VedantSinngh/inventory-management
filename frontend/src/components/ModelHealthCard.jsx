import React, { useContext, useEffect, useState } from 'react';
import { InventoryContext } from '../context/InventoryContext';
import { AuthContext } from '../context/AuthContext';

/**
 * Model health + ML forecast demo panel (ADMIN / MANAGER).
 *
 * - Shows whether the Python ML service is configured and reachable, the model version,
 *   its training-time 1-week WAPE, service latency, and the latest drift check.
 * - ADMIN can trigger a drift check on demand.
 * - Any product can be forecast with the ML model; if the service is down the backend
 *   falls back to exponential smoothing and the reason is shown here.
 */
const STATUS_COLORS = {
  OK: '#2e7d32', WARN: '#b26a00', DRIFT: '#c62828', ERROR: '#c62828', INSUFFICIENT_DATA: 'var(--color-muted)'
};

const label = { fontSize: '11px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.96px', color: 'var(--color-muted)', marginBottom: '6px' };
const value = { fontSize: '15px', color: 'var(--color-ink)' };
const pct = (v) => (v === null || v === undefined ? '–' : `${(v * 100).toFixed(1)}%`);

const ModelHealthCard = () => {
  const { api, products } = useContext(InventoryContext);
  const { user } = useContext(AuthContext);
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [productId, setProductId] = useState('');
  const [forecast, setForecast] = useState(null);
  const [forecasting, setForecasting] = useState(false);

  const allowed = user && ['ADMIN', 'MANAGER'].includes(user.role);

  const load = async () => {
    try {
      setHealth(await api.get('/ml/health'));
      setError('');
    } catch (e) {
      setError(e.message);
    }
  };

  useEffect(() => { if (allowed && api) load(); }, [allowed, api]);

  if (!allowed) return null;

  const runDrift = async () => {
    setRunning(true);
    try {
      await api.post('/ml/drift/run', {});
    } catch (e) {
      setError(`Drift check failed: ${e.message}`);
    } finally {
      setRunning(false);
      load();
    }
  };

  const runForecast = async () => {
    if (!productId) return;
    setForecasting(true);
    setForecast(null);
    try {
      setForecast(await api.post('/forecasts/generate', { productId, method: 'ML_GRADIENT_BOOSTING', horizonWeeks: 4, confidence: 0.8 }));
    } catch (e) {
      setForecast({ error: e.message.includes('422') ? 'Not enough weekly sales history for this product.' : e.message });
    } finally {
      setForecasting(false);
    }
  };

  const drift = health?.latestDrift;
  const fc = forecast?.forecast;

  return (
    <div style={{ backgroundColor: 'var(--color-surface-card)', border: '1px solid var(--color-hairline)', borderRadius: 'var(--rounded-xl)', overflow: 'hidden' }}>
      <div style={{ padding: '22px 24px', borderBottom: '1px solid var(--color-hairline)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <div style={label}>Model health</div>
          <h3 style={{ fontFamily: 'var(--font-body)', fontSize: '16px', fontWeight: 500 }}>Demand-forecast model & drift monitor</h3>
        </div>
        {user.role === 'ADMIN' && health?.configured && (
          <button className="btn btn-secondary" onClick={runDrift} disabled={running}>
            {running ? 'Checking… (may take ~1 min if the service is waking up)' : 'Run drift check'}
          </button>
        )}
      </div>

      <div style={{ padding: '20px 24px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '20px' }}>
        {error && <div style={{ gridColumn: '1 / -1', color: '#c62828', fontSize: '14px' }}>{error}</div>}
        {!health ? (
          <div style={{ color: 'var(--color-muted)' }}>Loading…</div>
        ) : !health.configured ? (
          <div style={{ gridColumn: '1 / -1', color: 'var(--color-muted)', fontSize: '14px' }}>
            ML service not configured (ML_SERVICE_URL is empty). Forecasts use the statistical methods.
          </div>
        ) : (
          <>
            <div><div style={label}>Service</div><div style={{ ...value, color: health.reachable ? '#2e7d32' : '#c62828' }}>{health.reachable ? 'Reachable' : 'Unreachable'}</div></div>
            <div><div style={label}>Model version</div><div style={{ ...value, fontFamily: 'monospace', fontSize: '13px' }}>{health.model?.version || '–'}</div></div>
            <div><div style={label}>Backtest WAPE (1 wk)</div><div style={value}>{pct(health.model?.referenceWapeH1)}</div></div>
            <div><div style={label}>Latency p50 / p95</div><div style={value}>{health.metrics?.latency_ms?.p50 ?? '–'} / {health.metrics?.latency_ms?.p95 ?? '–'} ms</div></div>
            <div>
              <div style={label}>Latest drift check</div>
              <div style={{ ...value, color: STATUS_COLORS[drift?.status] || 'var(--color-muted)', fontWeight: 500 }}>{drift?.status || 'never run'}</div>
              {drift && <div style={{ fontSize: '12px', color: 'var(--color-muted)' }}>{new Date(drift.createdAt).toLocaleString()} · {drift.trigger}</div>}
            </div>
            {drift?.report?.performance?.ratio !== undefined && (
              <div><div style={label}>Live / backtest error</div><div style={value}>{drift.report.performance.ratio ?? '–'}×</div></div>
            )}
            {health.model?.dataSource && (
              <div style={{ gridColumn: '1 / -1', fontSize: '12px', color: 'var(--color-muted)' }}>
                Trained on: {health.model.dataSource}
              </div>
            )}
          </>
        )}
      </div>

      <div style={{ padding: '20px 24px', borderTop: '1px solid var(--color-hairline)' }}>
        <div style={label}>Try a 4-week ML forecast</div>
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={productId} onChange={(e) => setProductId(e.target.value)} style={{ minWidth: '260px' }}>
            <option value="">Select a product…</option>
            {(products || []).map((p) => <option key={p._id} value={p._id}>{p.name} ({p.sku})</option>)}
          </select>
          <button className="btn btn-primary" onClick={runForecast} disabled={!productId || forecasting}>
            {forecasting ? 'Forecasting…' : 'Forecast'}
          </button>
        </div>
        {forecast?.error && <div style={{ marginTop: '12px', color: '#c62828', fontSize: '14px' }}>{forecast.error}</div>}
        {fc && (
          <div style={{ marginTop: '14px', fontSize: '14px' }}>
            <div style={{ marginBottom: '8px', color: 'var(--color-muted)' }}>
              Method: <strong>{forecast.method}</strong>
              {fc.model?.version && <> · model {fc.model.version}</>}
              {fc.fallbackReason && <div style={{ color: '#b26a00', marginTop: '4px' }}>⚠ {fc.fallbackReason}</div>}
            </div>
            <table>
              <thead><tr><th>Week</th><th>Forecast</th><th>80% interval</th></tr></thead>
              <tbody>
                {(fc.model?.horizon || [fc.predictedDemand]).map((m, i) => (
                  <tr key={i}>
                    <td>{fc.model?.weeks?.[i] || `+${i + 1}`}</td>
                    <td>{Math.round(m)}</td>
                    <td>{fc.model?.lower?.length ? `${Math.round(fc.model.lower[i])} – ${Math.round(fc.model.upper[i])}`
                      : i === 0 && fc.confidenceInterval?.lower !== null && fc.confidenceInterval?.lower !== undefined
                        ? `${fc.confidenceInterval.lower} – ${fc.confidenceInterval.upper}` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default ModelHealthCard;
