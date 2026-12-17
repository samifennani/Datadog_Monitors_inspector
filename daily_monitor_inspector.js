/**
 * Unified CE Daily Monitor Inspector, Historical Timeline & Time-Travel Investigation Engine
 * Target Monitors:
 *   - 130051572: [CE][CORE] Layer 1: Kubernetes Deployment & Pod Availability
 *   - 130054040: [CE][CORE] Layer 2: Service API & Connectivity Telemetry
 *   - 130056976: [CE][CORE] Layer 3: Unified Checkout Business SLA
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

// Load environment configuration (local .env first, optional fallback to parent ../.env)
for (const envPath of [path.join(__dirname, '.env'), path.join(__dirname, '..', '.env')]) {
  if (!fs.existsSync(envPath)) continue;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[trimmed.slice(0, eq).trim()] === undefined) {
        process.env[trimmed.slice(0, eq).trim()] = val;
      }
    }
  }
}

const DATADOG_SITE = process.env.DATADOG_SITE || 'datadoghq.eu';
const API_HOST = `https://api.${DATADOG_SITE}`;
const APP_HOST = `https://app.${DATADOG_SITE}`;
const TOKEN = process.env.DATADOG_ACCESS_TOKEN || process.env.DATADOG_PAT;
const SNAPSHOT_FILE = path.join(__dirname, 'monitor_history.json');
const CUSTOM_MONITORS_FILE = path.join(__dirname, 'custom_monitors.json');

const TARGET_MONITORS = [
  { id: 130051572, layer: 'Layer 1: Infra & Pod Availability', code: 'L1-INFRA', type: 'metric', isCustom: false },
  { id: 130054040, layer: 'Layer 2: API & Connectivity Telemetry', code: 'L2-SERVICE', type: 'log', isCustom: false },
  { id: 130056976, layer: 'Layer 3: Checkout Business SLA', code: 'L3-BUSINESS', type: 'formula', isCustom: false }
];

function loadCustomMonitors() {
  try {
    if (!fs.existsSync(CUSTOM_MONITORS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(CUSTOM_MONITORS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(m => m && Number.isFinite(Number(m.id))) : [];
  } catch {
    return [];
  }
}

function saveCustomMonitors(list) {
  fs.writeFileSync(CUSTOM_MONITORS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function getWatchedMonitors() {
  const seen = new Set(TARGET_MONITORS.map(m => m.id));
  const customs = loadCustomMonitors()
    .filter(c => !seen.has(Number(c.id)))
    .map(c => ({
      id: Number(c.id),
      layer: c.layer || 'Custom Monitor',
      code: c.code || `MON-${c.id}`,
      type: c.type || 'custom',
      isCustom: true,
      addedAt: c.addedAt || null,
      addedBy: c.addedBy || null
    }));
  return [...TARGET_MONITORS, ...customs];
}

function parseMonitorIdInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{4,}$/.test(s)) return Number(s);
  const m = s.match(/\/monitors[/#](\d+)/);
  if (m) return Number(m[1]);
  return null;
}

const { createAlertRouting } = require('./lib/alert-routing');
const sharedRouting = createAlertRouting({ API_HOST, APP_HOST, getHeaders });

function getHeaders() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
}

async function fetchMonitorDetails(id) {
  const url = `${API_HOST}/api/v1/monitor/${id}?group_states=all`;
  const res = await fetch(url, { headers: getHeaders() });
  if (!res.ok) {
    throw new Error(`Monitor ${id} returned HTTP ${res.status}: ${await res.text()}`);
  }
  return await res.json();
}

function buildErrorLogQuery(service) {
  const svcClause = (!service || service === 'all')
    ? '(service:ce-order OR service:ce-shipping OR service:ce-payment)'
    : `service:${service}`;
  return `env:prd ${svcClause} ((status:error -"[ddprof]" -"Picked up JAVA_TOOL_OPTIONS" -"OpenJDK 64-Bit Server VM warning" -"No fulfilment option" -"Status is error for payment id" -"ErrorCode: 10010") OR @response_code:[500 TO 599] OR (@response_code:0 -@response_flags:"-"))`;
}

async function fetchLogsInWindow({ service = 'all', fromIso, toIso, limit = 50, query: customQuery = null }) {
  const query = customQuery || buildErrorLogQuery(service);
  const body = {
    filter: { query, from: fromIso, to: toIso },
    page: { limit },
    sort: '-timestamp'
  };

  const res = await fetch(`${API_HOST}/api/v2/logs/events/search`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    throw new Error(`Datadog logs search failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const json = await res.json();
  return (json.data || []).map(item => {
    const a = item.attributes || {};
    const custom = a.attributes || {};
    return {
      timestamp: a.timestamp,
      service: a.service || service,
      status: a.status || 'info',
      response_code: custom.response_code || custom.http?.status_code || null,
      response_flags: custom.response_flags || null,
      method: custom.method || custom.http?.method || null,
      path: custom.path || custom.http?.url || null,
      message: a.message || (custom.path ? `${custom.method || 'HTTP'} ${custom.path} (status ${custom.response_code || 'N/A'})` : 'No message body'),
      details: custom
    };
  });
}

async function fetchRecentServiceErrors(service, minutes = 120) {
  const fromIso = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const toIso = new Date().toISOString();
  try {
    return await fetchLogsInWindow({ service, fromIso, toIso, limit: 15 });
  } catch {
    return [];
  }
}

function extractSummaryFromEventText(text) {
  if (!text) return '';
  const lines = text.replace(/%%%/g, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const meaningful = lines.find(l => /Detected|More than|threshold|dropped|below|replica|recovered/i.test(l))
    || lines[0]
    || '';
  return meaningful.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '').slice(0, 220);
}

function extractServiceFromEvent(ev) {
  if (Array.isArray(ev.monitor_groups) && ev.monitor_groups.length > 0) {
    return ev.monitor_groups[0].replace(/^kube_deployment:/, '');
  }
  const m = String(ev.title || '').match(/kube_deployment:([a-zA-Z0-9_.-]+)/);
  if (m) return m[1];
  const tag = (ev.tags || []).find(t => t.startsWith('kube_deployment:'));
  if (tag) return tag.replace('kube_deployment:', '');
  return 'all';
}

function pairEventsIntoIncidents(events) {
  // Sort chronologically ascending to pair start -> recovery
  const asc = [...events].sort((a, b) => a.tsMs - b.tsMs);
  const openMap = new Map();
  const incidents = [];

  for (const ev of asc) {
    const key = `${ev.monitorId}|${ev.service}`;
    if (ev.severity === 'ALERT' || ev.severity === 'WARN') {
      const existing = openMap.get(key);
      if (!existing) {
        openMap.set(key, {
          id: `inc_${ev.id}`,
          monitorId: ev.monitorId,
          layer: ev.layer,
          service: ev.service,
          startTime: ev.timestamp,
          startTsMs: ev.tsMs,
          endTime: null,
          endTsMs: null,
          durationMin: null,
          status: 'ONGOING',
          peakSeverity: ev.severity,
          summary: ev.summary,
          eventsCount: 1,
          monitorStatusUrl: ev.monitorStatusUrl
        });
      } else {
        existing.eventsCount += 1;
        if (ev.severity === 'ALERT') {
          existing.peakSeverity = 'ALERT';
          existing.summary = ev.summary || existing.summary;
        }
      }
    } else if (ev.severity === 'RECOVERED') {
      const existing = openMap.get(key);
      if (existing) {
        existing.endTime = ev.timestamp;
        existing.endTsMs = ev.tsMs;
        existing.durationMin = Math.max(1, Math.round((ev.tsMs - existing.startTsMs) / 60000));
        existing.status = 'RECOVERED';
        existing.eventsCount += 1;
        incidents.push(existing);
        openMap.delete(key);
      } else {
        // Standalone recovery (incident started before query window)
        incidents.push({
          id: `inc_${ev.id}`,
          monitorId: ev.monitorId,
          layer: ev.layer,
          service: ev.service,
          startTime: ev.timestamp,
          startTsMs: ev.tsMs,
          endTime: ev.timestamp,
          endTsMs: ev.tsMs,
          durationMin: null,
          status: 'RECOVERED',
          peakSeverity: 'RECOVERED',
          summary: ev.summary || 'Recovered from earlier alert before selected time window',
          eventsCount: 1,
          monitorStatusUrl: ev.monitorStatusUrl
        });
      }
    }
  }

  for (const open of openMap.values()) {
    open.durationMin = Math.max(1, Math.round((Date.now() - open.startTsMs) / 60000));
    incidents.push(open);
  }

  return incidents.sort((a, b) => b.startTsMs - a.startTsMs);
}

async function fetchMonitorHistory({ fromMs, toMs, days = 7 } = {}) {
  const endMs = toMs || Date.now();
  const startMs = fromMs || (endMs - days * 24 * 3600 * 1000);
  const startSec = Math.floor(startMs / 1000);
  const endSec = Math.floor(endMs / 1000);

  // Chunk into 7-day slices so long ranges (14d/30d) don't hit Datadog per-call event limits
  const watchedMap = new Map(getWatchedMonitors().map(m => [m.id, m]));
  const chunkSec = 7 * 86400;
  const rawEvents = [];
  const seenIds = new Set();

  for (let curStart = startSec; curStart < endSec; curStart += chunkSec) {
    const curEnd = Math.min(endSec, curStart + chunkSec);
    const url = `${API_HOST}/api/v1/events?start=${curStart}&end=${curEnd}&sources=alert&tags=service:commerce-engine`;
    const res = await fetch(url, { headers: getHeaders() });
    if (!res.ok) {
      throw new Error(`Datadog events API returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const json = await res.json();
    for (const ev of (json.events || [])) {
      if (!watchedMap.has(ev.monitor_id)) continue;
      const eid = String(ev.id_str || ev.id);
      if (seenIds.has(eid)) continue;
      seenIds.add(eid);
      rawEvents.push(ev);
    }
  }

  const events = rawEvents.map(ev => {
    const meta = watchedMap.get(ev.monitor_id);
    const tsMs = ev.date_happened * 1000;
    const service = extractServiceFromEvent(ev);
    const severity = ev.alert_type === 'error' ? 'ALERT'
      : ev.alert_type === 'warning' ? 'WARN'
      : ev.alert_type === 'ok' || ev.alert_type === 'success' ? 'RECOVERED'
      : 'INFO';
    const winFrom = tsMs - 15 * 60 * 1000;
    const winTo = tsMs + 10 * 60 * 1000;
    return {
      id: String(ev.id_str || ev.id),
      timestamp: new Date(tsMs).toISOString(),
      tsMs,
      monitorId: ev.monitor_id,
      layer: meta.code,
      layerName: meta.layer,
      service,
      alertType: ev.alert_type,
      severity,
      title: ev.title,
      summary: extractSummaryFromEventText(ev.text),
      monitorStatusUrl: `${APP_HOST}/monitors/${ev.monitor_id}?group=${encodeURIComponent('kube_deployment:' + service)}&from_ts=${winFrom}&to_ts=${winTo}`
    };
  }).sort((a, b) => b.tsMs - a.tsMs);

  const incidents = pairEventsIntoIncidents(events);

  return {
    from: new Date(startMs).toISOString(),
    to: new Date(endMs).toISOString(),
    totalEvents: events.length,
    totalIncidents: incidents.length,
    alertCount: events.filter(e => e.severity === 'ALERT').length,
    warnCount: events.filter(e => e.severity === 'WARN').length,
    incidents,
    events
  };
}

function normalizeSignature(msg) {
  return String(msg || 'Unknown error')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/@[0-9a-f]{6,10}/gi, '@<HEX>')
    .replace(/\b\d{5,}\b/g, '<ID>')
    .slice(0, 160);
}

async function investigateTimestamp({ timestamp, service = 'all', windowMin = 20, monitorId = null, logQuery = null }) {
  const centerMs = !timestamp ? Date.now()
    : /^\d{10,13}$/.test(String(timestamp)) ? Number(String(timestamp).length === 10 ? Number(timestamp) * 1000 : timestamp)
    : new Date(timestamp).getTime();
  if (Number.isNaN(centerMs)) {
    throw new Error('Invalid timestamp provided.');
  }
  const fromMs = centerMs - windowMin * 60 * 1000;
  const toMs = centerMs + 5 * 60 * 1000;
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();

  const logs = await fetchLogsInWindow({ service, fromIso, toIso, limit: 50, query: logQuery });

  // Cluster error signatures, HTTP codes, paths, and known root-cause patterns
  const sigCounts = new Map();
  const codeCounts = new Map();
  const pathCounts = new Map();
  const brands = new Set();

  let adyenHits = 0;
  let kafkaStreamHits = 0;
  let envoyDropHits = 0;
  let http5xxHits = 0;
  let timeoutHits = 0;

  for (const l of logs) {
    const sig = normalizeSignature(l.message);
    sigCounts.set(sig, (sigCounts.get(sig) || 0) + 1);

    if (l.response_code != null) {
      codeCounts.set(String(l.response_code), (codeCounts.get(String(l.response_code)) || 0) + 1);
      if (l.response_code >= 500) http5xxHits++;
      if (l.response_code === 0) envoyDropHits++;
    }

    if (l.path) {
      const cleanPath = l.path.split('?')[0];
      pathCounts.set(cleanPath, (pathCounts.get(cleanPath) || 0) + 1);
      const brandMatch = cleanPath.match(/\/v\d+\/([a-z]{2,5})\//i);
      if (brandMatch) brands.add(brandMatch[1].toUpperCase());
    }

    const low = String(l.message || '').toLowerCase();
    if (low.includes('adyen')) adyenHits++;
    if (low.includes('messagehandlingexception') || low.includes('cloud.stream')) kafkaStreamHits++;
    if (low.includes('timeout') || low.includes('timed out') || low.includes('connection refused')) timeoutHits++;
  }

  const topSignatures = [...sigCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([signature, count]) => ({ signature, count }));

  const topPaths = [...pathCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([pathStr, count]) => ({ path: pathStr, count }));

  const statusCodes = Object.fromEntries([...codeCounts.entries()].sort((a, b) => b[1] - a[1]));

  // Automated Root Cause Synthesis for this historical window
  let diagnosis = '';
  let rootCauseCategory = 'General Application / API Error';
  let recommendedAction = 'Inspect the sampled logs below and open Datadog Log Explorer for full stack traces.';

  if (logs.length === 0) {
    rootCauseCategory = 'No Technical Error Logs Found in Window';
    diagnosis = Number(monitorId) === 130056976
      ? `No technical 5xx/error logs matched for ${service} around ${new Date(centerMs).toISOString()}. Because this is a Layer 3 Business SLA monitor, the drop was likely caused by business-level rejections (e.g. payment declines, fraud checks, or low traffic volume) rather than an application crash.`
      : `No matching error logs were returned in the ${windowMin}m window before ${new Date(centerMs).toISOString()}. Try widening the inspection window or checking Layer 1 pod metrics.`;
    recommendedAction = Number(monitorId) === 130056976
      ? 'Check payment authorisation refusal reasons or cart-to-order drop-off in Datadog for this window.'
      : 'Expand the window to 60 minutes or open the Datadog Monitor Status link for the exact metric graph.';
  } else if (adyenHits > 0 || kafkaStreamHits > 0) {
    rootCauseCategory = 'Payment Provider (Adyen) / Event Stream Failure';
    diagnosis = `Found ${logs.length} error logs in window (${adyenHits} Adyen API errors, ${kafkaStreamHits} Spring Cloud Stream MessageHandlingExceptions, ${http5xxHits} HTTP 5xx). This points to downstream Adyen API errors or webhook/Kafka consumer processing failures on ${service}.`;
    recommendedAction = 'Verify Adyen gateway status for that timestamp, inspect failed Kafka consumer messages / DLQ, and check impacted payment UUIDs in the logs below.';
  } else if (envoyDropHits > 0) {
    rootCauseCategory = 'Envoy Proxy / Mesh Connectivity Drop';
    diagnosis = `Detected ${envoyDropHits} Envoy connectivity drops (@response_code:0) out of ${logs.length} events. Upstream pods were unreachable or reset connections mid-flight.`;
    recommendedAction = 'Check Istio/Envoy response flags (UH, UF, DC, UO) and verify Kubernetes pod restarts/OOMs during this window.';
  } else if (http5xxHits > 0) {
    rootCauseCategory = 'HTTP 5xx Upstream Server Errors';
    diagnosis = `Captured ${http5xxHits} HTTP 5xx responses across ${logs.length} logs${brands.size ? ` (Brands seen: ${[...brands].join(', ')})` : ''}${topPaths.length ? ` impacting ${topPaths[0].path}` : ''}.`;
    recommendedAction = 'Check the top impacted API endpoint and trace the request_id in Datadog APM/Logs to pinpoint the throwing controller or downstream adapter.';
  } else if (timeoutHits > 0) {
    rootCauseCategory = 'Downstream Timeout / Network Latency';
    diagnosis = `Captured ${timeoutHits} timeout/connection errors out of ${logs.length} logs around ${new Date(centerMs).toISOString()}.`;
    recommendedAction = 'Correlate with downstream partner latency (Commercetools, AvaTax, Fluent, Adyen) for the exact same timeframe.';
  } else {
    diagnosis = `Captured ${logs.length} application error logs for ${service}. Top recurring signature (${topSignatures[0]?.count || 0}x): "${topSignatures[0]?.signature || 'N/A'}".`;
  }

  const ddLogsQuery = encodeURIComponent(logQuery || buildErrorLogQuery(service));
  const datadogLogsUrl = `${APP_HOST}/logs?query=${ddLogsQuery}&from_ts=${fromMs}&to_ts=${toMs}&live=false`;

  return {
    timestamp: new Date(centerMs).toISOString(),
    from: fromIso,
    to: toIso,
    windowMin,
    service,
    monitorId: monitorId ? Number(monitorId) : null,
    totalSampledLogs: logs.length,
    rootCauseCategory,
    diagnosis,
    recommendedAction,
    brands: [...brands],
    statusCodes,
    topSignatures,
    topPaths,
    datadogLogsUrl,
    logs
  };
}

function loadSnapshots() {
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt file
  }
  return [];
}

function saveSnapshot(report) {
  try {
    const list = loadSnapshots();
    const compact = {
      timestamp: report.timestamp,
      systemHealth: report.systemHealth,
      monitors: (report.monitors || []).map(m => ({
        id: m.id,
        code: m.code,
        state: m.state,
        nonOkGroups: (m.groups || []).filter(g => g.status !== 'OK').map(g => ({ group: g.group, status: g.status }))
      })),
      topFinding: report.findings?.[0]?.title || 'Healthy'
    };
    const last = list[0];
    if (!last || (new Date(compact.timestamp).getTime() - new Date(last.timestamp).getTime()) > 120000 || last.systemHealth !== compact.systemHealth) {
      list.unshift(compact);
      fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(list.slice(0, 100), null, 2), 'utf8');
    }
    return list.slice(0, 100);
  } catch {
    return [];
  }
}

async function runDailyHealthCheck({ historyDays = 7 } = {}) {
  console.log(`[${new Date().toISOString()}] Gathering Daily Monitor Status & ${historyDays}d History from Datadog (${DATADOG_SITE})...`);
  const watched = getWatchedMonitors();
  const watchedMap = new Map(watched.map(m => [m.id, m]));
  const monitorData = [];

  for (const t of watched) {
    try {
      const mon = await fetchMonitorDetails(t.id);
      const analysis = sharedRouting.analyzeMonitor(mon);
      const groups = Object.entries(mon.state?.groups || {}).map(([gKey, gVal]) => ({
        group: gKey.replace(/^[^:]+:/, ''),
        rawKey: gKey,
        status: gVal.status,
        last_triggered_ts: gVal.last_triggered_ts ? new Date(gVal.last_triggered_ts * 1000).toISOString() : null,
        last_nodata_ts: gVal.last_nodata_ts ? new Date(gVal.last_nodata_ts * 1000).toISOString() : null
      }));

      monitorData.push({
        id: mon.id,
        name: mon.name,
        code: t.isCustom ? (analysis.category || 'custom').toUpperCase() : t.code,
        layer: t.isCustom ? `Custom (${analysis.signal})` : t.layer,
        isCustom: Boolean(t.isCustom),
        monitorType: mon.type,
        state: mon.overall_state,
        query: mon.query,
        thresholds: mon.options?.thresholds || {},
        groups,
        interpretation: analysis,
        lastModified: mon.modified,
        appUrl: `${APP_HOST}/monitors/${mon.id}`
      });
    } catch (err) {
      console.error(`Error loading monitor ${t.id}:`, err.message);
      monitorData.push({
        id: t.id,
        name: `Monitor #${t.id}`,
        code: t.code,
        layer: t.layer,
        isCustom: Boolean(t.isCustom),
        state: 'ERROR',
        error: err.message,
        appUrl: `${APP_HOST}/monitors/${t.id}`
      });
    }
  }

  // Cross-layer Correlation & Automated Root Cause Analysis
  const l1 = monitorData.find(m => m.id === 130051572);
  const l2 = monitorData.find(m => m.id === 130054040);
  const l3 = monitorData.find(m => m.id === 130056976);

  const findings = [];
  let systemHealth = 'HEALTHY';

  const l1Alerting = (l1?.groups || []).filter(g => g.status === 'Alert' || g.status === 'Warn');
  const l2Alerting = (l2?.groups || []).filter(g => g.status === 'Alert' || g.status === 'Warn');
  const l3Alerting = (l3?.groups || []).filter(g => g.status === 'Alert' || g.status === 'Warn');

  const nowTs = Date.now();
  const dayAgo = nowTs - 24 * 3600 * 1000;
  const recentTriggers = [];

  [l1, l2, l3].forEach(m => {
    (m?.groups || []).forEach(g => {
      if (g.last_triggered_ts) {
        const trigTime = new Date(g.last_triggered_ts).getTime();
        if (trigTime > dayAgo) {
          recentTriggers.push({
            monitorId: m.id,
            layer: m.code,
            service: g.group,
            triggeredAt: g.last_triggered_ts,
            ageHours: ((nowTs - trigTime) / 3600000).toFixed(1)
          });
        }
      }
    });
  });

  if (l1Alerting.length > 0) {
    systemHealth = 'CRITICAL';
    findings.push({
      severity: 'CRITICAL',
      title: 'Infrastructure / Kubernetes Pod Outage Detected',
      service: l1Alerting.map(g => g.group).join(', '),
      description: `Deployment pod replicas are < 1 for: ${l1Alerting.map(g => g.group).join(', ')}. Traffic cannot be served.`,
      rootCause: 'Kubernetes CrashLoopBackOff, OOMKilled pod, or node capacity failure.',
      recommendedAction: 'Check `kubectl get pods -n ric-ce-prd` and describe failing deployments. Check Datadog container memory/OOM events.'
    });
  }

  if (l2Alerting.length > 0) {
    if (systemHealth !== 'CRITICAL') systemHealth = 'WARNING';
    findings.push({
      severity: 'HIGH',
      title: 'Service API Error Rate Spike (>20/30 errors in 15m)',
      service: l2Alerting.map(g => g.group).join(', '),
      description: `Layer 2 triggered for: ${l2Alerting.map(g => g.group).join(', ')}. Services experiencing 5xx errors or connection failures.`,
      rootCause: 'Application runtime exception, downstream partner timeout (e.g. Adyen, Tax, Carrier), or Envoy proxy routing error.',
      recommendedAction: 'Inspect service logs filtering on @response_code:500 and stack traces. Check downstream integration latency.'
    });
  }

  if (l3Alerting.length > 0) {
    if (systemHealth !== 'CRITICAL') systemHealth = 'WARNING';
    findings.push({
      severity: 'HIGH',
      title: 'Business Checkout SLA Degradation (<50% success)',
      service: l3Alerting.map(g => g.group).join(', '),
      description: `Business transaction conversion dropped below threshold for ${l3Alerting.map(g => g.group).join(', ')}.`,
      rootCause: 'Payment authorisation rejection spike, missing shipping methods, or order creation validation failures.',
      recommendedAction: 'Review order drop-off funnel in Datadog and verify external payment gateway / inventory availability.'
    });
  }

  // Also evaluate custom added monitors for active alerts & interpretation
  for (const cm of monitorData.filter(m => m.isCustom)) {
    const alertingGroups = (cm.groups || []).filter(g => g.status === 'Alert' || g.status === 'Warn');
    if (cm.state === 'Alert' || cm.state === 'Warn' || alertingGroups.length > 0) {
      const isCrit = cm.state === 'Alert' || alertingGroups.some(g => g.status === 'Alert');
      if (isCrit) systemHealth = 'CRITICAL';
      else if (systemHealth !== 'CRITICAL') systemHealth = 'WARNING';
      const interp = cm.interpretation || {};
      findings.push({
        severity: isCrit ? 'CRITICAL' : 'HIGH',
        title: `Custom Monitor #${cm.id} (${cm.state}): ${cm.name}`,
        service: alertingGroups.length ? alertingGroups.map(g => g.group).join(', ') : (interp.services?.join(', ') || 'Monitored scope'),
        description: interp.what || `Monitor #${cm.id} is currently in ${cm.state} state.`,
        rootCause: (interp.probableCauses || []).slice(0, 2).join(' | ') || 'Inspect monitor query and recent logs.',
        recommendedAction: (interp.firstChecks || []).slice(0, 2).join(' | ') || `Open Automated RCA for monitor #${cm.id}.`
      });
    }
  }

  if (recentTriggers.length > 0 && findings.length === 0) {
    findings.push({
      severity: 'INFO',
      title: 'Transient Incidents in Last 24 Hours (Now Recovered)',
      service: recentTriggers.map(t => `${t.service} (${t.layer}, ${t.ageHours}h ago)`).join(', '),
      description: 'Monitors recorded transient alerts within the past 24 hours that have since self-healed or been resolved.',
      rootCause: 'Transient downstream partner latency (e.g. Adyen API errors) or short-lived upstream rate limits.',
      recommendedAction: 'Use the Timestamp History tab to time-travel to any past incident and inspect the exact logs from that moment.'
    });
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'OK',
      title: 'All Core Checkout Services Operating Within SLA',
      service: 'ce-order, ce-shipping, ce-payment, ce-stock, ce-avatax-adapter',
      description: 'Zero pod downtime, error rate below operational threshold (<30/15m), business SLA > 50%.',
      rootCause: 'Normal operational health.',
      recommendedAction: 'No action required. Standard daily monitoring maintained.'
    });
  }

  const logSamples = {};
  for (const s of ['ce-payment', 'ce-shipping', 'ce-order']) {
    logSamples[s] = await fetchRecentServiceErrors(s, 120);
  }

  let history = { from: null, to: null, totalEvents: 0, totalIncidents: 0, alertCount: 0, warnCount: 0, incidents: [], events: [] };
  try {
    history = await fetchMonitorHistory({ days: historyDays });
  } catch (err) {
    console.warn('Could not load monitor history:', err.message);
  }

  const report = {
    timestamp: new Date().toISOString(),
    datadogSite: DATADOG_SITE,
    systemHealth,
    monitors: monitorData,
    recentTriggers,
    findings,
    logSamples,
    history
  };

  report.snapshots = saveSnapshot(report);
  return report;
}

// CLI / Standalone execution
if (require.main === module) {
  const args = process.argv.slice(2);
  const isServe = args.includes('--serve');
  const port = Number(process.env.PORT || 8888);

  if (isServe) {
    const { exec } = require('child_process');
    const { createAlertRouting } = require('./lib/alert-routing');
    const { createAuthManager } = require('./lib/auth');
    const routing = createAlertRouting({ API_HOST, APP_HOST, getHeaders });
    const auth = createAuthManager({ baseDir: __dirname, adminName: process.env.ADMIN_NAME || 'Admin (sfennani)' });
    const shouldOpen = args.includes('--open');

    const sendJson = (res, code, obj, extraHeaders = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj, null, 2));
    };
    const readBody = req => new Promise((resolve, reject) => {
      let data = '';
      req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Invalid JSON body')); } });
      req.on('error', reject);
    });
    const serveHtml = (res, file, statusCode = 200) => {
      const p = path.join(__dirname, file);
      if (!fs.existsSync(p)) return sendJson(res, 404, { error: `${file} not found` });
      res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(p, 'utf8'));
    };
    const redirectToLogin = (res, reqUrl) => {
      const next = reqUrl && reqUrl.startsWith('/') ? reqUrl : '/';
      res.writeHead(302, { Location: `/login?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store' });
      res.end();
    };

    // Generic RCA for any monitor at a given moment (used by the email "Automated RCA" link)
    async function rcaForMonitor({ monitorId, ts, group, windowMin }) {
      const mon = await routing.getMonitor(monitorId);
      const analysis = routing.analyzeMonitor(mon);
      let logQuery = analysis.logQuery;
      const groupVal = group && !/\{\{/.test(group) ? group : null;
      const groupKey = analysis.groupVars[0];
      if (logQuery && groupVal && groupKey) {
        logQuery = `${logQuery} ${groupKey}:${groupVal}`;
      }
      let service = 'all';
      if (!logQuery) {
        // Non-log monitor: look at error logs for the affected service / scope
        const svc = groupVal || (analysis.services.length === 1 ? analysis.services[0] : null);
        if (svc) {
          service = svc;
          logQuery = `(service:${svc} OR kube_deployment:${svc}) (status:error OR @http.status_code:[500 TO 599] OR @response_code:[500 TO 599])`;
        } else if (analysis.services.length) {
          logQuery = `(${analysis.services.map(s => `service:${s}`).join(' OR ')}) (status:error OR @http.status_code:[500 TO 599] OR @response_code:[500 TO 599])`;
        }
      }
      const inv = await investigateTimestamp({ timestamp: ts, service: groupVal || service, windowMin, monitorId, logQuery });
      return {
        monitor: { id: mon.id, name: mon.name, type: mon.type, state: mon.overall_state, url: `${APP_HOST}/monitors/${mon.id}`, query: mon.query },
        group: groupVal,
        preAnalysis: analysis,
        investigation: inv
      };
    }

    let cachedReport = null;
    let lastFetch = 0;

    async function getOrUpdateReport(force = false) {
      if (!cachedReport || force || Date.now() - lastFetch > 60000) {
        cachedReport = await runDailyHealthCheck();
        lastFetch = Date.now();
      }
      return cachedReport;
    }

    const server = http.createServer(async (req, res) => {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      // ───── Public Auth Endpoints ─────
      if (pathname === '/login' || pathname === '/login/') {
        return serveHtml(res, 'login.html');
      }

      if (pathname === '/api/auth/setup' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const result = auth.setupAdmin({
            label: body.label,
            token: body.token,
            remember: body.remember !== false
          });
          if (!result.ok) {
            return sendJson(res, 400, { ok: false, error: result.error });
          }
          return sendJson(res, 201, { ok: true, user: result.user }, { 'Set-Cookie': result.cookie });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/auth/login' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const result = auth.loginWithToken(body.token, { remember: body.remember !== false });
          if (!result.ok) {
            return sendJson(res, 401, { ok: false, error: result.error });
          }
          return sendJson(res, 200, { ok: true, user: result.user }, { 'Set-Cookie': result.cookie });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.logoutCookie() });
      }

      if (pathname === '/api/auth/me' && req.method === 'GET') {
        const me = auth.authenticateRequest(req);
        if (!me) return sendJson(res, 200, { authenticated: false, needsSetup: auth.needsSetup() });
        return sendJson(res, 200, { authenticated: true, needsSetup: false, ...me });
      }

      // ───── Authentication Gate (All Other Routes) ─────
      const authUser = auth.authenticateRequest(req);
      if (!authUser) {
        if (pathname.startsWith('/api/')) {
          return sendJson(res, 401, { error: 'Authentication required. Please sign in with a valid access token.' });
        }
        return redirectToLogin(res, req.url);
      }

      // ───── Admin Token Management ─────
      if (pathname === '/admin' || pathname === '/admin/') {
        if (authUser.role !== 'admin') {
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!DOCTYPE html><html><body style="background:#0b0f19;color:#f3f4f6;font-family:sans-serif;padding:3rem;text-align:center;"><h2>403 - Admin Access Required</h2><p>Your access token does not have admin privileges.</p><a href="/" style="color:#60a5fa;">Back to Monitor Inspector</a></body></html>');
          return;
        }
        return serveHtml(res, 'admin_tokens.html');
      }

      if (pathname.startsWith('/api/admin/')) {
        if (authUser.role !== 'admin') {
          return sendJson(res, 403, { error: 'Admin access required.' });
        }
        try {
          if (pathname === '/api/admin/tokens' && req.method === 'GET') {
            return sendJson(res, 200, { tokens: auth.listTokens() });
          }
          if (pathname === '/api/admin/tokens' && req.method === 'POST') {
            const body = await readBody(req);
            const created = auth.createTeamToken({
              label: body.label,
              role: body.role,
              expiresInDays: body.expiresInDays,
              createdBy: authUser.label
            });
            return sendJson(res, 201, created);
          }
          if (pathname === '/api/admin/tokens/revoke' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, auth.revokeToken(body.id, authUser.id));
          }
          if (pathname === '/api/admin/tokens/delete' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, auth.deleteToken(body.id, authUser.id));
          }
          return sendJson(res, 404, { error: 'Unknown admin endpoint' });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (pathname === '/api/status' || pathname === '/api/health') {
        try {
          const report = await getOrUpdateReport(parsedUrl.searchParams.get('refresh') === 'true');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(report, null, 2));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (pathname === '/api/refresh') {
        try {
          const report = await getOrUpdateReport(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(report, null, 2));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (pathname === '/api/history') {
        try {
          const days = Number(parsedUrl.searchParams.get('days') || 7);
          const fromParam = parsedUrl.searchParams.get('from');
          const toParam = parsedUrl.searchParams.get('to');
          const fromMs = fromParam ? new Date(fromParam).getTime() : undefined;
          const toMs = toParam ? new Date(toParam).getTime() : undefined;
          const hist = await fetchMonitorHistory({ fromMs, toMs, days });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(hist, null, 2));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (pathname === '/api/investigate') {
        try {
          const timestamp = parsedUrl.searchParams.get('timestamp');
          const service = parsedUrl.searchParams.get('service') || 'all';
          const windowMin = Math.min(180, Math.max(5, Number(parsedUrl.searchParams.get('windowMin') || 20)));
          const monitorId = parsedUrl.searchParams.get('monitorId') || null;
          const analysis = await investigateTimestamp({ timestamp, service, windowMin, monitorId });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(analysis, null, 2));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ───── Alert Routing ─────
      if (pathname === '/alerts' || pathname === '/alerts/') return serveHtml(res, 'alert_routing.html');
      if (pathname === '/rca' || pathname === '/rca/') return serveHtml(res, 'rca_report.html');

      if (pathname.startsWith('/api/routing') || pathname === '/api/rca') {
        try {
          if (pathname === '/api/routing/list' && req.method === 'GET') {
            return sendJson(res, 200, { routings: routing.getRoutings(), appHost: APP_HOST });
          }
          if (pathname === '/api/routing/resolve' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, await routing.resolveLinks(body.links || []));
          }
          if (pathname === '/api/routing/preview' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, await routing.preview(body));
          }
          if (pathname === '/api/routing/apply' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, await routing.apply(body));
          }
          if (pathname === '/api/routing/remove' && req.method === 'POST') {
            const body = await readBody(req);
            return sendJson(res, 200, await routing.remove(body.id));
          }
          if (pathname === '/api/rca' && req.method === 'GET') {
            const sp = parsedUrl.searchParams;
            const monitorId = Number(sp.get('monitorId'));
            if (!monitorId) return sendJson(res, 400, { error: 'monitorId is required' });
            const windowMin = Math.min(180, Math.max(5, Number(sp.get('windowMin') || 20)));
            return sendJson(res, 200, await rcaForMonitor({ monitorId, ts: sp.get('ts'), group: sp.get('group'), windowMin }));
          }
          return sendJson(res, 404, { error: 'Unknown routing endpoint' });
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      }

      if (pathname === '/api/monitors/add' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const rawInput = String(body.input || body.id || '').trim();
          const parts = rawInput.split(/[\s,;]+/).filter(Boolean);
          const ids = [...new Set(parts.map(parseMonitorIdInput).filter(Boolean))];
          if (!ids.length) {
            return sendJson(res, 400, { error: 'Enter a valid Datadog Monitor ID (e.g. 130054040) or monitor URL.' });
          }

          const existing = loadCustomMonitors();
          const coreIds = new Set(TARGET_MONITORS.map(m => m.id));
          const added = [];
          const errors = [];

          for (const id of ids) {
            try {
              const mon = await fetchMonitorDetails(id);
              const interpretation = sharedRouting.analyzeMonitor(mon);
              if (!coreIds.has(id) && !existing.some(e => Number(e.id) === id)) {
                existing.push({
                  id,
                  layer: `Custom (${interpretation.signal})`,
                  code: (interpretation.category || 'custom').toUpperCase(),
                  type: mon.type || 'custom',
                  addedAt: new Date().toISOString(),
                  addedBy: authUser.label
                });
              }
              added.push({
                id: mon.id,
                name: mon.name,
                state: mon.overall_state,
                interpretation
              });
            } catch (e) {
              errors.push({ id, error: e.message });
            }
          }

          if (!added.length) {
            return sendJson(res, 400, { error: errors.map(e => `Monitor ${e.id}: ${e.error}`).join(' | ') });
          }

          saveCustomMonitors(existing);
          const report = await getOrUpdateReport(true);
          return sendJson(res, 200, { ok: true, added, errors, report });
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      }

      if (pathname === '/api/monitors/remove' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const id = Number(body.id);
          if (!Number.isFinite(id)) return sendJson(res, 400, { error: 'Valid monitor id is required.' });
          const next = loadCustomMonitors().filter(m => Number(m.id) !== id);
          saveCustomMonitors(next);
          const report = await getOrUpdateReport(true);
          return sendJson(res, 200, { ok: true, removedId: id, report });
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      }

      if (pathname === '/api/monitors/interpret' && req.method === 'GET') {
        try {
          const id = parseMonitorIdInput(parsedUrl.searchParams.get('id'));
          if (!id) return sendJson(res, 400, { error: 'Valid monitor id or URL is required.' });
          const mon = await fetchMonitorDetails(id);
          const interpretation = sharedRouting.analyzeMonitor(mon);
          const groups = Object.entries(mon.state?.groups || {}).map(([gKey, gVal]) => ({
            group: gKey.replace(/^[^:]+:/, ''),
            rawKey: gKey,
            status: gVal.status,
            last_triggered_ts: gVal.last_triggered_ts ? new Date(gVal.last_triggered_ts * 1000).toISOString() : null
          }));
          return sendJson(res, 200, {
            id: mon.id,
            name: mon.name,
            type: mon.type,
            state: mon.overall_state,
            query: mon.query,
            thresholds: mon.options?.thresholds || {},
            groups,
            appUrl: `${APP_HOST}/monitors/${mon.id}`,
            interpretation
          });
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      }

      if (pathname === '/api/snapshots') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(loadSnapshots(), null, 2));
        return;
      }

      const htmlPath = path.join(__dirname, 'daily_monitor_dashboard.html');
      if (fs.existsSync(htmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(htmlPath, 'utf8'));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Dashboard HTML not found. Run builder first.');
    });

    server.listen(port, () => {
      const url = `http://localhost:${port}`;
      console.log(`\n======================================================`);
      console.log(`Monitor Inspector listening on:`);
      console.log(`  ${url}`);
      console.log(`  Token Authentication: ENABLED`);
      if (auth.needsSetup()) {
        console.log(`------------------------------------------------------`);
        console.log(`FIRST-TIME SETUP: Open ${url} to configure your Admin token.`);
      } else {
        console.log(`  Admin Token Store: auth_tokens.json (active)`);
      }
      console.log(`======================================================\n`);

      if (shouldOpen) {
        const cmd = process.platform === 'win32'
          ? `start "" "${url}"`
          : process.platform === 'darwin'
            ? `open "${url}"`
            : `xdg-open "${url}"`;
        exec(cmd, () => {});
      }
    });
  } else {
    runDailyHealthCheck().then(report => {
      console.log('\n======================================================');
      console.log(`MONITOR HEALTH STATUS: [${report.systemHealth}] at ${report.timestamp}`);
      console.log('======================================================');
      for (const m of report.monitors) {
        console.log(`[${m.code}] ${m.name}`);
        console.log(`  State: ${m.state} | URL: ${m.appUrl}`);
        for (const g of m.groups || []) {
          console.log(`    - ${g.group.padEnd(25)} : ${g.status.padEnd(8)} (Last trigger: ${g.last_triggered_ts || 'Never'})`);
        }
      }
      console.log(`\n=== RECENT INCIDENT HISTORY (Last 7 Days: ${report.history.totalIncidents} incidents) ===`);
      for (const inc of (report.history.incidents || []).slice(0, 10)) {
        console.log(`  [${inc.peakSeverity.padEnd(5)}] ${inc.startTime} (${inc.durationMin ?? '?'}m) | ${inc.layer} | ${inc.service} -> ${inc.status}`);
      }
      console.log('\n=== INVESTIGATION & ROOT CAUSE FINDINGS ===');
      for (const f of report.findings) {
        console.log(`[${f.severity}] ${f.title}`);
        console.log(`  Service: ${f.service}`);
        console.log(`  Details: ${f.description}`);
        console.log(`  Root Cause: ${f.rootCause}`);
        console.log(`  Action: ${f.recommendedAction}`);
        console.log('------------------------------------------------------');
      }
    }).catch(err => {
      console.error('Fatal error:', err);
    });
  }
}

module.exports = {
  fetchMonitorDetails,
  fetchRecentServiceErrors,
  fetchMonitorHistory,
  investigateTimestamp,
  runDailyHealthCheck,
  TARGET_MONITORS
};
