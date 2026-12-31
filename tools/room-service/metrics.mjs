const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']);
const STATUSES = ['ready', 'starting', 'sleeping', 'saving', 'error', 'stopped'];
const safeNumber = (value) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };

export function createMetricsRegistry({ startedAt = Date.now() } = {}) {
    const requests = new Map();
    function recordHttpRequest(method, statusCode) {
        const normalizedMethod = METHODS.has(String(method || '').toUpperCase()) ? String(method).toUpperCase() : 'OTHER';
        const code = Number(statusCode);
        const statusClass = code >= 200 && code < 300 ? '2xx' : code >= 300 && code < 400 ? '3xx' : code >= 400 && code < 500 ? '4xx' : '5xx';
        const key = `${normalizedMethod}\0${statusClass}`;
        requests.set(key, (requests.get(key) || 0) + 1);
    }
    function renderPrometheus({ storeMetrics = {}, gatewayStats = {}, cloudMetrics = {}, processMemory = process.memoryUsage(), now = Date.now() } = {}) {
        const lines = [];
        const gauge = (name, help, value) => { lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${safeNumber(value)}`); };
        const counter = (name, help, value) => { lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${safeNumber(value)}`); };
        gauge('openttd_process_uptime_seconds', 'Process uptime in seconds.', Math.max(0, (now - startedAt) / 1000));
        gauge('openttd_process_rss_bytes', 'Resident memory size in bytes.', processMemory.rss);
        lines.push('# HELP openttd_rooms Rooms by status.', '# TYPE openttd_rooms gauge');
        for (const status of STATUSES) lines.push(`openttd_rooms{status="${status}"} ${safeNumber(storeMetrics.rooms_by_status?.[status])}`);
        gauge('openttd_active_clients', 'Active room clients.', storeMetrics.active_clients);
        gauge('openttd_snapshots_verified', 'Verified snapshots.', storeMetrics.verified_snapshots);
        gauge('openttd_ws_connections_active', 'Active WebSocket connections.', gatewayStats.activeConnections);
        gauge('openttd_ws_connections_inflight', 'In-flight WebSocket connections.', gatewayStats.inFlightConnections);
        counter('openttd_ws_connections_total', 'Total WebSocket connections.', gatewayStats.totalConnections);
        counter('openttd_ws_upgrades_rejected_total', 'Rejected WebSocket upgrades.', gatewayStats.rejectedUpgrades);
        lines.push('# HELP openttd_ws_bytes_relayed_total WebSocket bytes relayed by direction.', '# TYPE openttd_ws_bytes_relayed_total counter', `openttd_ws_bytes_relayed_total{direction="in"} ${safeNumber(gatewayStats.bytesClientToTarget)}`, `openttd_ws_bytes_relayed_total{direction="out"} ${safeNumber(gatewayStats.bytesTargetToClient)}`);
        gauge('openttd_cloud_saves_bytes_used', 'Cloud save bytes in use.', cloudMetrics.used_bytes);
        gauge('openttd_cloud_saves_bytes_cap', 'Cloud save global byte cap.', cloudMetrics.global_cap_bytes);
        lines.push('# HELP openttd_cloud_saves_revisions Cloud save revisions by status.', '# TYPE openttd_cloud_saves_revisions gauge');
        for (const status of ['current', 'backup', 'conflict']) lines.push(`openttd_cloud_saves_revisions{status="${status}"} ${safeNumber(cloudMetrics.revision_counts?.[status])}`);
        counter('openttd_cloud_saves_gc_runs_total', 'Cloud save garbage collection runs.', cloudMetrics.gc_runs);
        counter('openttd_cloud_saves_gc_deleted_files_total', 'Cloud save files deleted by garbage collection.', cloudMetrics.gc_deleted_files);
        counter('openttd_cloud_saves_gc_freed_bytes_total', 'Cloud save bytes freed by garbage collection.', cloudMetrics.gc_freed_bytes);
        lines.push('# HELP openttd_http_requests_total API HTTP requests (/api/*) by method and status class.', '# TYPE openttd_http_requests_total counter');
        for (const [key, value] of requests) { const [method, statusClass] = key.split('\0'); lines.push(`openttd_http_requests_total{method="${method}",status_class="${statusClass}"} ${safeNumber(value)}`); }
        return `${lines.join('\n')}\n`;
    }
    return { recordHttpRequest, renderPrometheus };
}
