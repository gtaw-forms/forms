import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Spinner } from 'react-bootstrap';

const FORM_LABELS = {
    autopsy: 'Autopsy Report',
    'coroner-report': 'Coroner Report',
    'death_record': 'Death Record',
    'mass-ftality-test': 'Mass Fatality Report',
    'coroner_email': 'Coroner Email',
};

const statusColor = (status) => {
    const s = String(status || '').toLowerCase();
    if (s === 'deployed' || s === 'edited') return 'var(--teal)';
    if (s === 'queued' || s === 'pending' || s === 'searching' || s === 'replying' || s === 'awaiting_audit') return 'var(--amber)';
    if (s === 'failed' || s === 'failed_permanent' || s === 'error' || s.includes('fail')) return 'var(--danger)';
    return 'var(--text-muted)';
};

/** Keep one row per report key, preferring the RTDB scheduled copy for edits. */
function normalizeReports(list = []) {
    const byKey = new Map();
    for (const r of list || []) {
        if (!r || !r.key) continue;
        const prev = byKey.get(r.key);
        if (!prev) { byKey.set(r.key, r); continue; }
        if (r._src === 'scheduled' && prev._src !== 'scheduled') { byKey.set(r.key, r); continue; }
        if (prev._src === r._src && (Number(r.timestamp) || 0) > (Number(prev.timestamp) || 0)) byKey.set(r.key, r);
    }
    return [...byKey.values()].sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
}

/**
 * DEBUG - Fix Broken Deploys.
 *
 * Lists reports for any employee (including autopsy reports, which the normal
 * Fix Deployed Report modal excludes) and loads the selected report into its
 * form. The caller then shows the DEPLOY DEBUG REPORT side action, which
 * queues an in-place edit of the report's existing forum BBCode.
 */
const DebugFixDeployedModal = ({
    show,
    onHide,
    employeeOptions = [],
    currentPhmcEmployee = '',
    currentCoronerEmployee = '',
    loadReports,
    onLoadReport,
    showNotification,
}) => {
    const [selectedEmployee, setSelectedEmployee] = useState('');
    const [reports, setReports] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    const [search, setSearch] = useState('');
    const [loadingKey, setLoadingKey] = useState(null);
    const loadSeq = useRef(0);

    const flatEmployees = useMemo(
        () => (employeeOptions || []).flatMap((g) => g.options || []).filter((o) => o && o.value),
        [employeeOptions],
    );

    useEffect(() => {
        if (!show) return;
        setSearch('');
        setLoadingKey(null);
        setReports([]);
        const initial = [currentPhmcEmployee, currentCoronerEmployee]
            .find((name) => name && flatEmployees.some((o) => o.value === name))
            || flatEmployees[0]?.value
            || '';
        setSelectedEmployee(initial);
    }, [show, currentPhmcEmployee, currentCoronerEmployee, flatEmployees]);

    useEffect(() => {
        if (!show || !selectedEmployee || typeof loadReports !== 'function') return;
        const seq = ++loadSeq.current;
        setIsLoading(true);
        (async () => {
            try {
                const res = await loadReports(selectedEmployee);
                if (seq !== loadSeq.current) return;
                setReports(normalizeReports(Array.isArray(res) ? res : []));
            } catch (err) {
                if (seq !== loadSeq.current) return;
                setReports([]);
                showNotification?.(`Failed to load reports for ${selectedEmployee}: ${err?.message || err}`, 'error');
            } finally {
                if (seq === loadSeq.current) setIsLoading(false);
            }
        })();
    }, [show, selectedEmployee, loadReports, showNotification]);

    const visible = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return reports;
        return reports.filter((r) => {
            const hay = `${r.originalKey || ''} ${r.key || ''} ${FORM_LABELS[r.formId] || r.formId || ''} ${r.deployUrl || ''}`.toLowerCase();
            return hay.includes(q);
        });
    }, [reports, search]);

    if (!show) return null;

    const handleLoad = async (report) => {
        if (!selectedEmployee || !onLoadReport) return;
        setLoadingKey(report.key);
        try {
            const ok = await onLoadReport(report, selectedEmployee);
            if (ok === false) {
                showNotification?.(`Failed to load ${report.originalKey || report.key}.`, 'error');
                return;
            }
            onHide();
        } catch (err) {
            showNotification?.(`Failed to load report: ${err?.message || err}`, 'error');
        } finally {
            setLoadingKey(null);
        }
    };

    return (
        <div className="modal-overlay open" onClick={onHide} style={{ display: 'flex', zIndex: 1060 }}>
            <div className="modal-box" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 920 }}>
                <div className="modal-head">
                    <h3><i className="fas fa-bug" style={{ color: 'var(--warning, #f0b429)' }} /> DEBUG - Fix Broken Deploys</h3>
                    <button className="modal-close" onClick={onHide} aria-label="Close">✕</button>
                </div>
                <div className="modal-body">
                    <p style={{ color: 'var(--text-muted)', fontSize: 12.5, marginBottom: 14, lineHeight: 1.5 }}>
                        Load any report (including <strong>autopsy</strong> reports from any employee) into its form,
                        fix the fields, then use <strong>DEPLOY DEBUG REPORT</strong> to edit the existing forum BBCode in place.
                    </p>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 14 }}>
                        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                            Employee / Author
                            <select
                                value={selectedEmployee}
                                onChange={(e) => setSelectedEmployee(e.target.value)}
                                style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--bg-surface)', color: 'var(--text)', border: '1px solid var(--border)' }}
                            >
                                {employeeOptions.map((group) => (
                                    <optgroup key={group.label || 'group'} label={group.label || 'Employees'}>
                                        {(group.options || []).map((o) => (
                                            <option key={o.value} value={o.value}>{o.label || o.value}</option>
                                        ))}
                                    </optgroup>
                                ))}
                            </select>
                        </label>
                        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                            Search reports
                            <input
                                type="text"
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="Filter by name / case / key..."
                                style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--bg-surface)', color: 'var(--text)', border: '1px solid var(--border)' }}
                            />
                        </label>
                    </div>

                    {isLoading ? (
                        <div style={{ padding: 36, textAlign: 'center' }}>
                            <Spinner animation="border" variant="primary" />
                            <p style={{ marginTop: 8, color: 'var(--text-muted)', fontSize: 12 }}>Loading reports for {selectedEmployee}...</p>
                        </div>
                    ) : visible.length === 0 ? (
                        <div style={{ padding: 36, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                            <i className="fas fa-file-alt fa-2x mb-2" style={{ opacity: 0.4 }} />
                            <p style={{ margin: 0 }}>{search ? 'No reports match your search.' : 'No saved reports found for this employee.'}</p>
                        </div>
                    ) : (
                        <div style={{ maxHeight: '52vh', overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                <thead>
                                    <tr style={{ background: 'var(--bg-surface)', borderBottom: '1px solid var(--border)' }}>
                                        <th style={{ padding: 10, textAlign: 'left', fontSize: 11, color: 'var(--text-muted)' }}>Report</th>
                                        <th style={{ padding: 10, textAlign: 'left', fontSize: 11, color: 'var(--text-muted)' }}>Form</th>
                                        <th style={{ padding: 10, textAlign: 'left', fontSize: 11, color: 'var(--text-muted)' }}>Deploy Status</th>
                                        <th style={{ padding: 10, textAlign: 'left', fontSize: 11, color: 'var(--text-muted)' }}>Saved</th>
                                        <th style={{ padding: 10, textAlign: 'right', fontSize: 11, color: 'var(--text-muted)' }}>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visible.map((report) => (
                                        <tr key={`${report._src || 'r'}:${report.key}`} style={{ borderBottom: '1px solid var(--border)' }}>
                                            <td style={{ padding: 10, fontSize: 12 }}>
                                                <div>{report.originalKey || report.key}</div>
                                                {report.deployUrl && (
                                                    <a href={report.deployUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--teal)', fontSize: 10.5 }}>
                                                        View post ↗
                                                    </a>
                                                )}
                                            </td>
                                            <td style={{ padding: 10, fontSize: 11.5, color: 'var(--text-muted)' }}>
                                                {FORM_LABELS[report.formId] || report.formId || '—'}
                                            </td>
                                            <td style={{ padding: 10, fontSize: 11.5, color: statusColor(report.deployStatus) }}>
                                                {report.deployStatus || (report.hasdeployed ? 'deployed' : '—')}
                                            </td>
                                            <td style={{ padding: 10, fontSize: 11, color: 'var(--text-muted)' }}>
                                                {report.timestamp ? new Date(report.timestamp).toLocaleString() : '—'}
                                            </td>
                                            <td style={{ padding: 10, textAlign: 'right' }}>
                                                <Button
                                                    variant="warning"
                                                    size="sm"
                                                    style={{ fontWeight: 600, fontSize: 11.5 }}
                                                    disabled={loadingKey === report.key}
                                                    onClick={() => handleLoad(report)}
                                                >
                                                    {loadingKey === report.key
                                                        ? <Spinner animation="border" size="sm" />
                                                        : <><i className="fas fa-pen me-1" /> Load &amp; Fix</>}
                                                </Button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                    <p style={{ color: 'var(--text-faint)', fontSize: 11, marginTop: 10 }}>
                        DEBUG: this bypasses the normal Fix Deployed Report form allowlist. Use only for broken deployments.
                    </p>
                </div>
                <div className="modal-foot">
                    <Button variant="secondary" onClick={onHide}>Close</Button>
                </div>
            </div>
        </div>
    );
};

export default DebugFixDeployedModal;
