import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import wildfireBanner from '../../public/wildfire-banner.jpg';

const labels = {
  DEPLOY_RESOURCE: 'Deploy resource', SURVEY_ZONE: 'Survey zone',
  'RES-001': 'Engine 01', 'DRONE-01': 'Drone 01',
  'ZONE-001': 'Zone 01', 'ZONE-002': 'Zone 02'
};
const modes = {
  success: 'Normal operation', 'lost-ack': 'Lost acknowledgment · recoverable',
  unknown: 'Delivery unknown · no status', rejected: 'FireSim rejects command', failed: 'Command fails after acceptance'
};
const inFlight = new Set(['SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'RUNNING']);
const label = value => labels[value] ?? value;
const time = value => new Date(value).toLocaleTimeString();
const readable = value => value.toLowerCase().replaceAll('_', ' ');
const statusVariant = value => value.toLowerCase().replaceAll('_', '-');

async function request(path, payload) {
  const response = await fetch('/api/' + path, payload === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function Badge({ value }) {
  return <span className={'badge status-' + statusVariant(value)}>{readable(value)}</span>;
}

function CommandEditor({ editor, setEditor, snapshot, save, busy }) {
  const available = (snapshot.resources ?? []).filter(resource => resource.available);
  const fields = {
    actionType: ['Action', ['DEPLOY_RESOURCE', 'SURVEY_ZONE']],
    resourceId: ['Resource', available.map(resource => resource.resourceId)],
    zoneId: ['Zone', snapshot.zones.map(zone => zone.zoneId)],
    priority: ['Priority', ['NORMAL', 'HIGH']]
  };

  function add() {
    setEditor({ ...editor, rows: [...editor.rows, {
      actionType: 'DEPLOY_RESOURCE', priority: 'NORMAL', resourceId: available[0]?.resourceId ?? '',
      zoneId: snapshot.zones[0]?.zoneId ?? ''
    }] });
  }

  return <form onSubmit={event => { event.preventDefault(); save(); }}>
    <h3>{editor.revision ? 'Edit as revision ' + (editor.revision + 1) : 'New response plan'}</h3>
    {editor.rows.map((row, index) => <fieldset key={index} className="editor-row" disabled={busy}>
      <legend>Command {index + 1}</legend>
      {Object.entries(fields).map(([field, [name, options]]) => <label key={field}>{name}
        <select required value={row[field]} onChange={event => setEditor({
          ...editor,
          rows: editor.rows.map((entry, position) => position === index ? { ...entry, [field]: event.target.value } : entry)
        })}>
          {!options.includes(row[field]) && <option value={row[field]}>{row[field] ? label(row[field]) + ' · unavailable' : 'Select'}</option>}
          {options.map(option => <option key={option} value={option}>{label(option)}</option>)}
        </select>
      </label>)}
      <button type="button" onClick={() => setEditor({ ...editor, rows: editor.rows.filter((_, i) => i !== index) })}>Remove</button>
    </fieldset>)}
    <div className="actions">
      <button type="button" onClick={add} disabled={busy || editor.rows.length >= 20}>Add command</button>
      <button type="submit" className="primary" disabled={busy || editor.rows.length === 0}>Save draft</button>
      <button type="button" onClick={() => setEditor(null)} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

function CommandList({ commands }) {
  return <ol className="commands" aria-label="Commands in execution order">{commands.map((command, index) =>
    <li className="command" key={command.commandId}>
      <span className="command-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
      <div className="command-body">
        <strong>{label(command.actionType)}</strong>
        <span>{label(command.resourceId)} · {label(command.zoneId)} · {readable(command.priority)} priority</span>
        {command.message && <small>{command.message}</small>}
        {command.lastLookupError && command.lastLookupError !== command.message && <small>{command.lastLookupError}</small>}
        {command.confirmedStatus && <small>FireSim {readable(command.confirmedStatus.state)} at{' '}
          <time dateTime={command.confirmedStatus.occurredAt}>{time(command.confirmedStatus.occurredAt)}</time>
        </small>}
      </div>
      <div className="command-status">
        <Badge value={command.status}/>
        {command.requestId && <details className="request-details">
          <summary>Request ID</summary>
          <code>{command.requestId}</code>
        </details>}
      </div>
    </li>
  )}</ol>;
}

function PlanProgress({ plan }) {
  const completed = plan.commands.filter(command => command.status === 'COMPLETED').length;
  return <div className="plan-progress">
    <span>{completed} of {plan.commands.length} commands completed</span>
    <progress aria-label="Commands completed" value={completed} max={plan.commands.length}/>
  </div>;
}

function Incident({ snapshot, refresh, disabled }) {
  return <section className="panel incident-panel">
    <div className="section-title">
      <h2>FireWatch incident</h2>
      <Badge value={snapshot.severity}/>
    </div>
    <dl className="weather">
      <div><dt>Wind speed</dt><dd>{snapshot.weather?.windSpeedKph ?? '—'}<span> km/h</span></dd></div>
      <div><dt>Temperature</dt><dd>{snapshot.weather?.temperatureC ?? '—'}<span> °C</span></dd></div>
    </dl>
    <dl className="facts">
      <div><dt>Snapshot</dt><dd className="data">{snapshot.snapshotId}</dd></div>
      <div><dt>Observed</dt><dd className="data">{time(snapshot.observedAt)}</dd></div>
      <div><dt>Zones</dt><dd>{snapshot.zones.map(zone => label(zone.zoneId)).join(', ')}</dd></div>
    </dl>
    <button className="refresh-incident" disabled={disabled} onClick={refresh}>Refresh snapshot</button>
    <h3>Resources</h3>
    <ul className="resources">{(snapshot.resources ?? []).map(resource => <li key={resource.resourceId}>
      <span>{label(resource.resourceId)}</span><Badge value={resource.available ? 'AVAILABLE' : 'UNAVAILABLE'}/>
    </li>)}</ul>
  </section>;
}

function History({ revisions, audit }) {
  return <section className="panel history-panel">
    <div className="section-title">
      <h2>History & audit</h2>
      {audit.length > 0 && <span className="data event-count">{audit.length} events</span>}
    </div>
    {revisions.slice().reverse().map(prior => <details className="archived-revision" key={prior.revision}>
      <summary>Revision {prior.revision} <Badge value={prior.stage}/></summary>
      {prior.reason && <p className="notice">{prior.reason}</p>}
      {prior.approval && <p className="metadata">Approved by {prior.approval.operator} at {time(prior.approval.at)}</p>}
      <CommandList commands={prior.commands}/>
    </details>)}
    {audit.length ? <ol className="audit" aria-label="Audit events" tabIndex={0}>
      {audit.slice().reverse().map(entry => <li key={entry.sequence} className={'audit-' + statusVariant(entry.event)}>
        <time dateTime={entry.at}>{time(entry.at)}</time>
        <div>
          <strong>{readable(entry.event)}{entry.revision && ' · revision ' + entry.revision}</strong>
          {entry.actor && <span className="audit-actor">{entry.operator ?? entry.actor}</span>}
          <span>{entry.detail}</span>
          {entry.requestId && <code>{entry.requestId}</code>}
          {entry.event === 'INTERRUPTED' && entry.snapshotId && <code>{entry.snapshotId}</code>}
        </div>
      </li>)}
    </ol> : <p className="metadata">Plan and command activity will appear here.</p>}
  </section>;
}

function App() {
  const [state, setState] = useState(null);
  const [editor, setEditor] = useState(null);
  const [operator, setOperator] = useState('');
  const [mode, setMode] = useState('success');
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [busy, setBusy] = useState(false);
  const mutation = useRef({ active: false, generation: 0 });

  useEffect(() => {
    let active = true;
    let pending = false;
    async function refresh() {
      if (pending || mutation.current.active) return;
      const generation = mutation.current.generation;
      pending = true;
      try {
        const update = await request('state');
        if (active && generation === mutation.current.generation) {
          setState(update);
          setConnectionError('');
        }
      } catch (failure) {
        if (active) setConnectionError(failure.message);
      } finally {
        pending = false;
      }
    }
    refresh();
    const timer = setInterval(refresh, 750);
    return () => { active = false; clearInterval(timer); };
  }, []);

  async function act(path, body) {
    if (mutation.current.active) return false;
    mutation.current.active = true;
    mutation.current.generation += 1;
    setBusy(true);
    setError('');
    try {
      setState(await request(path, body));
      return true;
    } catch (failure) {
      setError(failure.message);
      return false;
    } finally {
      mutation.current.active = false;
      setBusy(false);
    }
  }

  const snapshot = state?.snapshot;
  const plan = state?.plan;
  const revision = plan?.revision ?? 0;
  const tracking = plan?.commands.some(row => inFlight.has(row.status));
  const watchError = connectionError || state?.feedError;
  const controlsDisabled = busy || Boolean(state?.storageError);
  const planningDisabled = controlsDisabled || !snapshot || Boolean(watchError);
  const showWorkspace = snapshot || plan || state?.audit.length;
  const isDemo = state?.integrationMode !== 'real';
  const drone = snapshot?.resources?.find(resource => resource.resourceId === 'DRONE-01');
  const edit = () => {
    const retain = plan?.commands.filter(row => plan.stage !== 'COMPLETED' && row.status !== 'COMPLETED');
    setError('');
    setEditor({ revision, rows: retain?.length ? retain : isDemo ? [
      { actionType: 'DEPLOY_RESOURCE', resourceId: 'RES-001', zoneId: 'ZONE-001', priority: 'HIGH' },
      ...(drone?.available ? [{ actionType: 'SURVEY_ZONE', resourceId: 'DRONE-01', zoneId: 'ZONE-002', priority: 'NORMAL' }] : [])
    ] : [] });
  };

  return <>
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand"><span className="mark" aria-hidden="true"><i/></span>FireControl</div>
        <span className="environment">{isDemo ? 'Local simulation' : 'Configured integrations'}</span>
      </div>
    </header>
    <main>
      <div className="page-title" style={{ '--incident-image': 'url("' + wildfireBanner + '")' }}>
        <div className="hero-content">
          {snapshot && <p className="incident-id data">{snapshot.incidentId}</p>}
          <h1>Incident response</h1>
          {snapshot && <span className={'feed' + (watchError ? ' feed-error' : '')}>
            {watchError ? 'Feed unavailable' : 'FireWatch live'}
          </span>}
        </div>
      </div>
      {watchError && <p className="notice" role="alert">{watchError}</p>}
      {state?.storageError && <p className="notice" role="alert">{state.storageError}</p>}
      {!snapshot && <div className="panel">
        <p role="status">Waiting for the FireWatch incident…</p>
        <button disabled={controlsDisabled} onClick={() => act('incident/refresh', {})}>Refresh snapshot</button>
      </div>}
      {Boolean(showWorkspace) && <div className="workspace">
        <section className="panel plan-panel">
          <div className="section-title">
            <div className="plan-title">
              <h2>Response plan</h2>
              {plan && <span className="data revision">REV {revision}</span>}
            </div>
            {plan && <Badge value={plan.stage}/>}
          </div>
          {error && <p className="notice" role="alert">{error}</p>}
          {plan?.reason && <p className="notice" role={plan.stage === 'INTERRUPTED' ? 'alert' : 'status'}>{plan.reason}</p>}
          {plan && <>
            {(plan.draftSnapshotId || plan.validation || plan.approval) && <p className="metadata plan-metadata">
              {plan.draftSnapshotId && <span>Drafted on <strong>{plan.draftSnapshotId}</strong></span>}
              {plan.validation && <span>Validated on <strong>{plan.validation.snapshotId}</strong></span>}
              {plan.approval && <span>Approved by <strong>{plan.approval.operator}</strong></span>}
            </p>}
            <CommandList commands={plan.commands}/>
            {['EXECUTING', 'RECONCILING', 'INTERRUPTED', 'COMPLETED'].includes(plan.stage) && <PlanProgress plan={plan}/>}
            {plan.stage === 'INTERRUPTED' && tracking && <p className="metadata">
              FireSim is still being checked for the in-flight request. Queued commands are held.
            </p>}
          </>}
          {!plan && !editor && <div className="plan-empty">
            <span className="plan-sheet" aria-hidden="true"><i/></span>
            <strong>No response plan yet</strong>
            <p className="metadata">Create a plan to queue commands for this incident.</p>
          </div>}
          {!editor && <div className={'actions plan-actions' + (!plan ? ' empty-actions' : '')}>
            {!['EXECUTING', 'RECONCILING'].includes(plan?.stage) && <button disabled={planningDisabled || tracking} onClick={edit}
              className={!plan || ['INTERRUPTED', 'COMPLETED'].includes(plan.stage) ? 'primary' : ''}>
              {!plan ? 'Create plan' : ['INTERRUPTED', 'COMPLETED'].includes(plan.stage) ? 'Create revised plan' : 'Edit commands'}
            </button>}
            {['DRAFT', 'VALIDATED'].includes(plan?.stage) &&
              <button className={plan.stage === 'DRAFT' ? 'primary' : ''} disabled={planningDisabled}
                onClick={() => act('plan/validate', { revision })}>Validate</button>}
            {plan?.stage === 'VALIDATED' && <form className="approval" onSubmit={event => {
              event.preventDefault(); act('plan/approve', { revision, operator });
            }}><label>Operator<input required maxLength={80} value={operator} onChange={event => setOperator(event.target.value)} /></label>
              <button className="primary" disabled={planningDisabled}>Approve revision {revision}</button>
            </form>}
            {plan?.stage === 'APPROVED' && <button className="primary" disabled={planningDisabled} onClick={() =>
              act('plan/start', { revision, mode })}>Execute revision {revision}</button>}
          </div>}
          {editor && snapshot && <CommandEditor editor={editor} setEditor={setEditor} snapshot={snapshot} busy={planningDisabled} save={async () => {
            if (await act('plan/save', { revision: editor.revision, commands: editor.rows })) setEditor(null);
          }}/>}
        </section>
        {snapshot && <aside className="incident-sidebar" aria-label="Incident and demo controls">
          <Incident snapshot={snapshot} disabled={controlsDisabled} refresh={() => act('incident/refresh', {})}/>
          {isDemo && <section className="panel demo-panel">
            <h2>Demo controls</h2>
            <label>FireSim scenario<select value={mode} onChange={event => setMode(event.target.value)}>
              {Object.entries(modes).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
            </select></label>
            <div className="actions">
              <button disabled={controlsDisabled || !drone} onClick={() => act('demo/situation', { droneAvailable: !drone.available })}>
                {drone?.available ? 'Take drone offline' : 'Restore drone'}
              </button>
              <button disabled={controlsDisabled} onClick={() => act('demo/situation', { elevated: snapshot.severity !== 'EXTREME' })}>
                {snapshot.severity === 'EXTREME' ? 'Restore severity' : 'Raise severity'}
              </button>
            </div>
          </section>}
        </aside>}
        <History revisions={state.revisions} audit={state.audit}/>
      </div>}
    </main>
  </>;
}

createRoot(document.getElementById('root')).render(<App/>);
