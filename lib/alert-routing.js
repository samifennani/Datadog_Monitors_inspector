'use strict';
/**
 * Alert Routing engine
 * ====================
 * - Resolves any Datadog link (monitor, dashboard, monitor-search) into a list of monitors
 * - Builds a clean, Datadog-native notification block (status headline, pre-analysis,
 *   probable root causes, first checks, links, @email handles)
 * - Writes / removes that block in the monitor message (Datadog then sends the emails itself)
 * - Persists routings in alert_routings.json and backs up original messages before any change
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ROUTINGS_FILE = path.join(ROOT, 'alert_routings.json');
const BACKUP_FILE = path.join(ROOT, 'monitor_message_backups.json');

const BLOCK_START = '**CE Alert Routing · automated pre-analysis**';
const BLOCK_END = '_Managed by CE Monitor Inspector (Alert Routing) · edit it from the Inspector, not here_';
const MAX_MONITORS_PER_SEARCH = 50;

function createAlertRouting({ API_HOST, APP_HOST, getHeaders }) {
  // ───────────────────────── Datadog API helpers ─────────────────────────
  async function ddFetch(urlPath, options = {}) {
    const res = await fetch(`${API_HOST}${urlPath}`, { ...options, headers: getHeaders() });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
    if (!res.ok) {
      const msg = json?.errors ? [].concat(json.errors).join('; ') : text.slice(0, 300);
      const err = new Error(`HTTP ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  const getMonitor = id => ddFetch(`/api/v1/monitor/${id}?group_states=all`);
  const getDashboard = id => ddFetch(`/api/v1/dashboard/${encodeURIComponent(id)}`);
  const searchMonitors = q => ddFetch(`/api/v1/monitor/search?query=${encodeURIComponent(q)}&per_page=${MAX_MONITORS_PER_SEARCH}`);

  // ───────────────────────── Link parsing ─────────────────────────
  function parseLink(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^\d{4,}$/.test(s)) return { kind: 'monitor', id: Number(s), raw: s, url: `${APP_HOST}/monitors/${s}` };
    let u;
    try { u = new URL(s); } catch { return { kind: 'invalid', raw: s, reason: 'Not a URL or monitor ID' }; }
    const full = u.pathname + u.hash;
    let m = full.match(/\/monitors[/#](\d+)/);
    if (m) return { kind: 'monitor', id: Number(m[1]), raw: s, url: s };
    m = u.pathname.match(/\/dashboard\/([a-z0-9]{3}-[a-z0-9]{3}-[a-z0-9]{3})/i);
    if (m) return { kind: 'dashboard', id: m[1].toLowerCase(), raw: s, url: s };
    if (/\/monitors\/manage/.test(u.pathname) && u.searchParams.get('q')) {
      return { kind: 'search', query: u.searchParams.get('q'), raw: s, url: s };
    }
    return { kind: 'reference', raw: s, url: s };
  }

  function collectDashboardMonitorRefs(widgets, acc) {
    for (const w of widgets || []) {
      const d = w.definition || {};
      if (d.alert_id) acc.ids.add(Number(d.alert_id));
      if (d.type === 'manage_status' && d.query) acc.searches.add(d.query);
      if (Array.isArray(d.widgets)) collectDashboardMonitorRefs(d.widgets, acc);
    }
    return acc;
  }

  // Resolve a list of links into { monitors, dashboards, references, errors }
  async function resolveLinks(links) {
    const parsed = (links || []).map(parseLink).filter(Boolean);
    const monitorSources = new Map(); // id -> Set(source labels)
    const dashboards = [];
    const references = [];
    const errors = [];
    const addId = (id, source) => {
      if (!Number.isFinite(id)) return;
      if (!monitorSources.has(id)) monitorSources.set(id, new Set());
      monitorSources.get(id).add(source);
    };

    for (const p of parsed) {
      try {
        if (p.kind === 'invalid') {
          errors.push({ link: p.raw, error: p.reason });
        } else if (p.kind === 'monitor') {
          addId(p.id, 'Direct monitor link');
        } else if (p.kind === 'reference') {
          references.push({ url: p.url });
        } else if (p.kind === 'search') {
          const r = await searchMonitors(p.query);
          (r.monitors || []).forEach(mm => addId(mm.id, `Monitor search: ${p.query}`));
          if ((r.metadata?.total_count || 0) > MAX_MONITORS_PER_SEARCH) {
            errors.push({ link: p.raw, error: `Search matched ${r.metadata.total_count} monitors; only the first ${MAX_MONITORS_PER_SEARCH} are used. Narrow the search.` });
          }
        } else if (p.kind === 'dashboard') {
          const dash = await getDashboard(p.id);
          const refs = collectDashboardMonitorRefs(dash.widgets, { ids: new Set(), searches: new Set() });
          const label = `Dashboard: ${dash.title}`;
          refs.ids.forEach(id => addId(id, label));
          for (const q of refs.searches) {
            try {
              const r = await searchMonitors(q);
              (r.monitors || []).forEach(mm => addId(mm.id, label));
            } catch (e) {
              errors.push({ link: p.raw, error: `Monitor-summary widget "${q}" could not be resolved: ${e.message}` });
            }
          }
          const dashUrl = `${APP_HOST}/dashboard/${p.id}`;
          dashboards.push({ id: p.id, title: dash.title, url: dashUrl, monitorCount: refs.ids.size + refs.searches.size });
          if (refs.ids.size === 0 && refs.searches.size === 0) {
            errors.push({ link: p.raw, error: `Dashboard "${dash.title}" has no monitor widgets (Alert Graph, Alert Value or Monitor Summary). Paste the monitor links directly; the dashboard is still added to the email as a link.` });
          }
        }
      } catch (e) {
        errors.push({ link: p.raw, error: e.message });
      }
    }

    const monitors = [];
    const ids = [...monitorSources.keys()];
    // small concurrency pool
    let idx = 0;
    async function worker() {
      while (idx < ids.length) {
        const id = ids[idx++];
        try {
          const mon = await getMonitor(id);
          monitors.push(summarizeMonitor(mon, [...monitorSources.get(id)]));
        } catch (e) {
          errors.push({ link: `monitor ${id}`, error: e.message });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(5, ids.length) }, worker));
    monitors.sort((a, b) => a.name.localeCompare(b.name));
    return { monitors, dashboards, references, errors };
  }

  function summarizeMonitor(mon, sources = []) {
    const groups = Object.entries(mon.state?.groups || {}).map(([k, v]) => ({ group: k, status: v.status }));
    const local = getRoutings();
    const routing = [
      ...local.filter(r => (r.monitorIds || []).includes(mon.id)).map(r => r.name),
      ...parseForeignRoutings(mon.message, new Set(local.map(r => r.id))).map(r => `${r.name} (teammate)`)
    ];
    return {
      id: mon.id,
      name: mon.name,
      type: mon.type,
      state: mon.overall_state,
      query: mon.query,
      url: `${APP_HOST}/monitors/${mon.id}`,
      sources,
      alertingGroups: groups.filter(g => g.status !== 'OK').length,
      totalGroups: groups.length,
      hasManagedBlock: String(mon.message || '').includes(BLOCK_START),
      existingRoutings: routing,
      analysis: analyzeMonitor(mon),
      _raw: mon
    };
  }

  // ───────────────────────── Pre-analysis / RCA heuristics ─────────────────────────
  function extractLogQuery(query) {
    const m = String(query || '').match(/logs\("((?:[^"\\]|\\.)*)"\)/);
    return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : null;
  }

  function analyzeMonitor(mon) {
    const q = String(mon.query || '');
    const ql = q.toLowerCase();
    const name = String(mon.name || '').toLowerCase();
    const type = String(mon.type || '');
    const thresholds = mon.options?.thresholds || {};

    // Group-by template variables (only safe, tag-like names)
    const groupVars = new Set();
    const byMetric = q.match(/\bby\s*\{([^}]+)\}/);
    if (byMetric) byMetric[1].split(',').forEach(t => groupVars.add(t.trim()));
    for (const mm of q.matchAll(/\.by\("([^"]+)"\)/g)) mm[1].split(',').forEach(t => groupVars.add(t.trim()));
    const safeGroupVars = [...groupVars].filter(v => /^[a-z_][a-z0-9_.-]*$/i.test(v));

    // Services in scope
    const services = new Set();
    for (const mm of q.matchAll(/service:([a-z0-9_.-]+)/gi)) services.add(mm[1]);
    for (const mm of q.matchAll(/kube_deployment:([a-z0-9_.-]+)/gi)) services.add(mm[1]);
    const inList = q.match(/kube_deployment\s+IN\s*\(([^)]+)\)/i);
    if (inList) inList[1].split(',').forEach(s => services.add(s.trim()));

    const windowMatch = q.match(/last_(\d+[smhdw])/) || q.match(/\.last\("(\d+[smhdw])"\)/);
    const window = windowMatch ? windowMatch[1] : null;
    const cmp = q.match(/([<>]=?)\s*(-?[\d.]+)\s*$/);
    const comparator = cmp ? cmp[1] : null;
    const cmpWord = comparator ? (comparator.startsWith('<') ? 'drops below' : 'goes above') : 'crosses';

    let category = 'generic';
    if (type === 'composite') category = 'composite';
    else if (type.startsWith('synthetics')) category = 'synthetics';
    else if (/replicas_available|replicas_desired|kubernetes_state\.(deployment|pod)|pods\.running|crashloop|container\.restarts|oom/.test(ql)) category = 'k8s';
    else if (/cpu|memory|mem\.|disk|filesystem|jvm\.heap/.test(ql) && type !== 'log alert') category = 'resources';
    else if (type === 'log alert' || ql.startsWith('logs(')) category = 'logs';
    else if (/trace\.|apm/.test(ql) || type === 'trace-analytics alert') category = 'apm';
    else if (ql.startsWith('formula(') || /checkout|conversion|order|payment success|sla|business/.test(name)) category = 'business';

    const svcList = [...services];
    const svcText = svcList.length ? svcList.join(', ') : 'the monitored scope';
    const thr = thresholds.critical != null
      ? `${thresholds.critical}${thresholds.warning != null ? ` (warning at ${thresholds.warning})` : ''}`
      : 'its threshold';
    const win = window ? ` over the last ${window}` : '';

    const catalog = {
      k8s: {
        signal: 'Kubernetes deployment / pod availability (metric)',
        what: `Fires when available pod replicas for ${svcText} ${cmpWord} ${thr}${win}. If it is red, the service cannot serve traffic.`,
        causes: [
          'Pods in CrashLoopBackOff right after a deployment or config/secret change',
          'Container OOMKilled (memory limit too low or a memory leak)',
          'Node pressure, eviction or failed scheduling (not enough cluster capacity)',
          'Readiness probe failing because a dependency (DB, Kafka/Solace, IdP) is unreachable'
        ],
        checks: [
          '`kubectl get pods -n <namespace>` and `kubectl describe pod <pod>` for the affected deployment',
          '`kubectl logs <pod> --previous` to read the crash reason',
          'Check Datadog Events for a deployment or config change just before the alert',
          'Compare container memory usage with its limit (OOM events)'
        ]
      },
      resources: {
        signal: 'Resource saturation (CPU / memory / disk metric)',
        what: `Fires when resource usage for ${svcText} ${cmpWord} ${thr}${win}.`,
        causes: [
          'Traffic spike or a batch job running beyond normal load',
          'Memory leak or runaway thread after a recent release',
          'Limits/requests too low for current load',
          'Noisy neighbour on the same node'
        ],
        checks: [
          'Compare the metric with request rate over the same window',
          'Check the latest deployment time against the start of the increase',
          'Inspect top containers / processes on the affected host',
          'Scale out temporarily if users are impacted'
        ]
      },
      logs: {
        signal: 'Error log volume (log monitor)',
        what: `Fires when the number of matching error logs for ${svcText} ${cmpWord} ${thr}${win}.`,
        causes: [
          'Application exception introduced by a recent release',
          'Downstream partner failing or timing out (payment, tax, carrier, commercetools)',
          'Service-mesh / Envoy connectivity drops (HTTP 503 or response_code 0)',
          'Bad or unexpected payloads on event consumers (Kafka/Solace message handling errors)'
        ],
        checks: [
          'Open the logs link and group by message / error.kind to find the top error signature',
          'Check whether the spike started right after a deployment',
          'Check the status of the downstream partner involved in the top error',
          'Look for Envoy response_flags (UH, UF, UO, DC) when response_code is 0 or 503'
        ]
      },
      apm: {
        signal: 'APM latency / error rate (trace metric)',
        what: `Fires when the APM signal for ${svcText} ${cmpWord} ${thr}${win}.`,
        causes: [
          'A slow downstream dependency (database, external API)',
          'Code regression from a recent release',
          'Resource saturation (CPU throttling, GC pauses, connection pool exhaustion)',
          'Upstream retry storm amplifying the load'
        ],
        checks: [
          'Open APM for the service and sort endpoints by error rate / p95 latency',
          'Open a slow or failed trace and find the span that takes the time or throws',
          'Correlate with deployment events and infrastructure metrics'
        ]
      },
      business: {
        signal: 'Business KPI / success ratio (formula)',
        what: `Fires when the business success ratio for ${svcText} ${cmpWord} ${thr}${win}. Customers may be failing to complete checkout.`,
        causes: [
          'Spike of payment refusals or fraud declines at the PSP (e.g. Adyen)',
          'Technical errors upstream (check the API / error-rate monitors at the same time)',
          'Shipping options or stock not available for some markets',
          'Low traffic window: few transactions make the ratio volatile (possible false positive)'
        ],
        checks: [
          'Check whether technical error monitors are also red; if not, it is likely business-side',
          'Review payment refusal reasons and PSP status for the window',
          'Check order volume: if very low, confirm before escalating'
        ]
      },
      synthetics: {
        signal: 'Synthetic test (endpoint / user journey)',
        what: 'Fires when the synthetic test fails from one or more locations.',
        causes: [
          'Endpoint down or returning 5xx',
          'DNS, CDN or TLS certificate issue',
          'Authentication or test-data change breaking the scenario',
          'Regional network issue (only some locations failing)'
        ],
        checks: [
          'Open the failed test result and read the failing step / assertion',
          'Check whether all locations fail or only some',
          'Try the endpoint manually from a browser or curl'
        ]
      },
      composite: {
        signal: 'Composite monitor (combination of other monitors)',
        what: 'Fires when the combination of underlying monitors is true.',
        causes: [
          'One or more child monitors are alerting; the first child to fire is usually the origin'
        ],
        checks: [
          'Open the composite monitor and check which child monitor turned red first',
          'Follow that child monitor\'s own runbook'
        ]
      },
      generic: {
        signal: `Datadog ${type || 'monitor'}`,
        what: `Fires when the monitored value ${cmpWord} ${thr}${win}.`,
        causes: [
          'Recent deployment or configuration change',
          'Downstream dependency degradation',
          'Unusual traffic pattern'
        ],
        checks: [
          'Open the monitor and look at the graph around the trigger time',
          'Check Datadog Events for deployments or changes just before',
          'Check related logs and APM for the same scope'
        ]
      }
    };

    const base = catalog[category];
    const causes = [...base.causes];
    // Service-specific hints, inserted as most probable when relevant
    const hints = [];
    const has = s => svcList.some(x => x.includes(s)) || ql.includes(s) || name.includes(s);
    if (has('payment')) hints.push('ce-payment: Adyen PSP errors or webhook / Solace consumer failures (e.g. MessageHandlingException, cart not found)');
    if (has('shipping')) hints.push('ce-shipping: carrier quote APIs (DHL / FedEx / Colissimo) or missing fulfilment options');
    if (has('avatax')) hints.push('ce-avatax-adapter: Avalara AvaTax latency or authentication errors');
    if (has('stock')) hints.push('ce-stock: inventory reservation / stock service timeouts');
    if (has('order')) hints.push('ce-order: commercetools API errors or order validation failures');
    if (has('token-introspection')) hints.push('ce-token-introspection: identity provider unreachable or token validation errors');

    return {
      category,
      signal: base.signal,
      what: base.what,
      probableCauses: causes,
      serviceHints: hints,
      firstChecks: base.checks,
      services: svcList,
      groupVars: safeGroupVars,
      window,
      thresholds,
      logQuery: extractLogQuery(q)
    };
  }

  // ───────────────────────── Message builder ─────────────────────────
  function normalizeRecipients(list) {
    const out = [];
    const invalid = [];
    const flat = [].concat(list || []).flatMap(x => String(x || '').split(/[\s,;]+/));
    for (const raw of flat) {
      const s = String(raw || '').trim().replace(/^mailto:/i, '').replace(/^<|>$/g, '');
      if (!s) continue;
      if (/^@?[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) out.push(s.startsWith('@') ? s : `@${s}`);
      else if (/^@[a-z0-9][\w.-]*(-[\w.-]+)*$/i.test(s)) out.push(s); // other Datadog handles (@teams-x, @slack-x, @pagerduty-x)
      else invalid.push(s);
    }
    return { handles: [...new Set(out.map(h => h.toLowerCase()))], invalid };
  }

  function wrapHandles(handles, notifyOn) {
    const states = notifyOn && notifyOn.length ? notifyOn : ['alert', 'warning', 'recovery', 'no_data'];
    const line = handles.join(' ');
    if (!line) return '';
    if (['alert', 'warning', 'recovery', 'no_data'].every(s => states.includes(s))) return line;
    const map = { alert: 'is_alert', warning: 'is_warning', recovery: 'is_recovery', no_data: 'is_no_data' };
    const missing = Object.keys(map).filter(s => !states.includes(s));
    if (missing.length === 1) return `{{^${map[missing[0]]}}}${line}{{/${map[missing[0]]}}}`;
    return states.filter(s => map[s]).map(s => `{{#${map[s]}}}${line}{{/${map[s]}}}`).join('');
  }

  /**
   * Build the managed block for one monitor from all routings that include it.
   */
  function buildBlock(mon, routings) {
    const a = analyzeMonitor(mon);
    const gv = a.groupVars.length ? a.groupVars.map(v => `{{${v}.name}}`).join(' / ') : null;
    const scopeTxt = gv ? ` on **${gv}**` : '';
    const thr = a.thresholds || {};
    const isComposite = mon.type === 'composite';
    const valueTxt = isComposite ? '' : ` · value **{{value}}** (threshold {{threshold}})`;
    const warnTxt = isComposite ? '' : ` · value **{{value}}** (warning threshold ${thr.warning != null ? '{{warn_threshold}}' : '{{threshold}}'})`;

    const linkMap = new Map(); // url -> { label, ids:Set }
    const addLink = (url, label, id) => {
      if (!url) return;
      if (!linkMap.has(url)) linkMap.set(url, { label, ids: new Set() });
      if (id) linkMap.get(url).ids.add(id);
    };
    routings.forEach(r => {
      (r.dashboards || []).forEach(d => addLink(d.url, `Dashboard: ${mdLabel(d.title || d.url)}`, r.id));
      (r.references || []).forEach(x => addLink(x.url, mdLabel(x.label || shortUrl(x.url)), r.id));
    });
    const notes = [];
    routings.forEach(r => {
      const n = String(r.note || '').replace(/\s+/g, ' ').trim();
      if (n) notes.push(`${n} _(${cleanName(r.name)})_`);
    });
    const inspectorUrl = (routings.map(r => r.inspectorUrl).filter(Boolean).pop() || '').replace(/\/+$/, '');

    const L = [];
    L.push(BLOCK_START);
    L.push('');
    L.push(`{{#is_alert}}🔴 **ALERT**${scopeTxt}${valueTxt} · since {{last_triggered_at}} UTC{{/is_alert}}`);
    L.push(`{{#is_warning}}🟠 **WARNING**${scopeTxt}${warnTxt} · since {{last_triggered_at}} UTC{{/is_warning}}`);
    L.push(`{{#is_recovery}}🟢 **RECOVERED**${scopeTxt} · the monitor is back to normal. No action needed unless it fires again.{{/is_recovery}}`);
    L.push(`{{#is_no_data}}⚪ **NO DATA**${scopeTxt} · the signal stopped reporting. Check the agent / integration or whether the service was scaled to zero.{{/is_no_data}}`);
    L.push('');
    L.push('{{^is_recovery}}');
    L.push('**What this monitor checks**');
    L.push(a.what);
    L.push('');
    L.push('**Pre-analysis**');
    L.push(`- Signal: ${a.signal}`);
    if (a.services.length) L.push(`- Scope: ${a.services.join(', ')}`);
    if (a.window) L.push(`- Evaluation window: last ${a.window}`);
    if (thr.critical != null) L.push(`- Thresholds: critical ${thr.critical}${thr.warning != null ? ` · warning ${thr.warning}` : ''}`);
    L.push('');
    L.push('**Probable root cause (most likely first)**');
    const causes = [...a.serviceHints, ...a.probableCauses].slice(0, 5);
    causes.forEach((c, i) => L.push(`${i + 1}. ${c}`));
    L.push('');
    L.push('**First checks (5 minutes)**');
    a.firstChecks.forEach((c, i) => L.push(`${i + 1}. ${c}`));
    if (notes.length) {
      L.push('');
      L.push('**Team notes**');
      notes.forEach(n => L.push(`- ${n}`));
    }
    L.push('');
    L.push('**Links**');
    L.push(`- [Open monitor in Datadog](${APP_HOST}/monitors/${mon.id})`);
    if (a.logQuery) L.push(`- [Open matching logs](${APP_HOST}/logs?query=${encodeURIComponent(a.logQuery)}&live=true)`);
    if (inspectorUrl) {
      const gParam = a.groupVars[0] ? `&group={{${a.groupVars[0]}.name}}` : '';
      L.push(`- [Automated RCA for this exact moment](${inspectorUrl}/rca?monitorId=${mon.id}&ts={{last_triggered_at_epoch}}${gParam})`);
    }
    for (const [url, l] of linkMap) L.push(`- [${l.label}](${url} "${[...l.ids].join(' ')}")`);
    L.push('{{/is_recovery}}');
    L.push('');

    // One line per routing so teammates' recipients are preserved when someone else saves
    for (const r of routings) {
      const seg = r.foreign ? r.segment : wrapHandles(normalizeRecipients(r.emails).handles, r.notifyOn);
      if (seg) L.push(`Notify · ${cleanName(r.name)} [${r.id}]: ${seg}`);
    }
    L.push('');
    L.push(BLOCK_END);
    return L.join('\n');
  }

  /**
   * Read routings written into a monitor message by other people (not in `knownIds`),
   * so they are kept intact when this instance rewrites the block.
   */
  function parseForeignRoutings(message, knownIds = new Set()) {
    const msg = String(message || '');
    const s = msg.indexOf(BLOCK_START);
    if (s === -1) return [];
    const e = msg.indexOf(BLOCK_END, s);
    if (e === -1) return [];
    const lines = msg.slice(s, e).split(/\r?\n/);
    const byId = new Map();
    for (const line of lines) {
      const m = line.match(/^Notify · (.+?) \[(rt_[a-z0-9]+)\]: (.+)$/);
      if (m && !knownIds.has(m[2])) {
        byId.set(m[2], { id: m[2], name: m[1], segment: m[3].trim(), foreign: true, dashboards: [], references: [], note: '' });
      }
    }
    if (!byId.size) return [];
    const byName = new Map([...byId.values()].map(r => [r.name, r]));
    for (const line of lines) {
      let m = line.match(/^- \[(.+?)\]\((\S+) "([^"]*)"\)$/);
      if (m) {
        for (const id of m[3].split(/\s+/)) {
          const r = byId.get(id);
          if (!r) continue;
          if (m[1].startsWith('Dashboard: ')) r.dashboards.push({ title: m[1].slice(11), url: m[2] });
          else r.references.push({ label: m[1], url: m[2] });
        }
        continue;
      }
      m = line.match(/^- (.+) _\((.+)\)_$/);
      if (m && byName.has(m[2])) byName.get(m[2]).note = m[1];
    }
    return [...byId.values()];
  }

  function stripBlock(message) {
    const msg = String(message || '');
    const s = msg.indexOf(BLOCK_START);
    if (s === -1) return msg;
    const e = msg.indexOf(BLOCK_END, s);
    if (e === -1) return msg; // malformed; leave untouched
    const before = msg.slice(0, s).replace(/\s+$/, '');
    const after = msg.slice(e + BLOCK_END.length).replace(/^\s+/, '');
    return [before, after].filter(Boolean).join('\n\n');
  }

  function composeMessage(originalMessage, block) {
    const rest = stripBlock(originalMessage).trim();
    if (!block) return rest;
    return rest ? `${block}\n\n${rest}` : block;
  }

  // Render a Datadog message for a given state with sample values (for the preview)
  function renderForState(message, state, sample = {}) {
    const active = {
      is_alert: state === 'alert',
      is_warning: state === 'warning',
      is_recovery: state === 'recovery',
      is_no_data: state === 'no_data',
      is_alert_recovery: state === 'recovery',
      is_warning_recovery: false,
      is_renotify: false,
      is_alert_to_warning: false,
      is_no_data_recovery: false,
      is_priority: false,
      is_exact_match: false,
      is_match: false
    };
    let out = String(message || '');
    const re = /\{\{([#^])(is_[a-z_]+)(?:\s+[^}]*)?\}\}([\s\S]*?)\{\{\/\2\}\}/;
    let guard = 0;
    while (re.test(out) && guard++ < 500) {
      out = out.replace(re, (_, sign, key, body) => {
        const on = !!active[key];
        return (sign === '#' ? on : !on) ? body : '';
      });
    }
    const vals = {
      value: sample.value ?? '42',
      threshold: sample.threshold ?? '30',
      warn_threshold: sample.warn_threshold ?? '20',
      last_triggered_at: sample.last_triggered_at ?? new Date().toISOString().replace('T', ' ').slice(0, 19),
      last_triggered_at_epoch: String(Date.now())
    };
    out = out.replace(/\{\{\{?\s*([a-z0-9_.@-]+)\s*\}?\}\}/gi, (m, key) => {
      if (vals[key] != null) return vals[key];
      if (key.endsWith('.name')) return sample.group || 'ce-payment';
      return m;
    });
    return out.replace(/\n{3,}/g, '\n\n').trim();
  }

  // ───────────────────────── Persistence ─────────────────────────
  function readJson(file, fallback) {
    try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback; } catch { return fallback; }
  }
  function writeJson(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8'); }
  function getRoutings() { return readJson(ROUTINGS_FILE, []); }
  function saveRoutings(list) { writeJson(ROUTINGS_FILE, list); }

  function backupMessage(mon) {
    const list = readJson(BACKUP_FILE, []);
    list.unshift({ monitorId: mon.id, name: mon.name, savedAt: new Date().toISOString(), message: mon.message });
    writeJson(BACKUP_FILE, list.slice(0, 500));
  }

  // ───────────────────────── Preview / apply / remove ─────────────────────────
  function buildRoutingDraft(input, resolved) {
    const { handles, invalid } = normalizeRecipients(input.emails);
    return {
      id: input.id || `rt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: (input.name || '').trim() || `Routing ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
      links: input.links || [],
      emails: handles.map(h => h.replace(/^@/, '')),
      invalidEmails: invalid,
      notifyOn: input.notifyOn && input.notifyOn.length ? input.notifyOn : ['alert', 'warning', 'recovery', 'no_data'],
      note: input.note || '',
      inspectorUrl: input.inspectorUrl || '',
      dashboards: resolved.dashboards,
      references: resolved.references,
      monitorIds: resolved.monitors
        .filter(m => !input.monitorIds || input.monitorIds.map(Number).includes(m.id))
        .map(m => m.id)
    };
  }

  async function validateMessage(mon, message) {
    try {
      await ddFetch(`/api/v1/monitor/${mon.id}/validate`, {
        method: 'POST',
        body: JSON.stringify({ name: mon.name, type: mon.type, query: mon.query, message, options: mon.options, tags: mon.tags, priority: mon.priority })
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message, status: e.status };
    }
  }

  async function preview(input) {
    const resolved = await resolveLinks(input.links);
    const draft = buildRoutingDraft(input, resolved);
    const others = getRoutings().filter(r => r.id !== draft.id);
    const knownIds = new Set([...getRoutings().map(r => r.id), draft.id]);
    const items = [];
    for (const m of resolved.monitors) {
      if (!draft.monitorIds.includes(m.id)) continue;
      const foreign = parseForeignRoutings(m._raw.message, knownIds);
      const routings = [...others.filter(r => (r.monitorIds || []).includes(m.id)), ...foreign, draft];
      const block = buildBlock(m._raw, routings);
      const message = composeMessage(m._raw.message, block);
      const validation = input.validate === false ? null : await validateMessage(m._raw, message);
      items.push({
        id: m.id,
        name: m.name,
        url: m.url,
        teammateRoutings: foreign.map(f => f.name),
        block,
        message,
        validation,
        rendered: {
          alert: renderForState(message, 'alert'),
          warning: renderForState(message, 'warning'),
          recovery: renderForState(message, 'recovery')
        }
      });
    }
    return { draft, resolved: stripRaw(resolved), items };
  }

  async function writeMonitorFromRoutings(monitorId, routingsList, knownIds) {
    const mon = await getMonitor(monitorId);
    const known = new Set([...(knownIds || []), ...routingsList.map(r => r.id)]);
    const foreign = parseForeignRoutings(mon.message, known);
    const relevant = [...routingsList.filter(r => (r.monitorIds || []).includes(monitorId)), ...foreign];
    const block = relevant.length ? buildBlock(mon, relevant) : '';
    const message = composeMessage(mon.message, block);
    if (message === mon.message) return { id: monitorId, name: mon.name, ok: true, unchanged: true };
    backupMessage(mon);
    await ddFetch(`/api/v1/monitor/${monitorId}`, { method: 'PUT', body: JSON.stringify({ message }) });
    return { id: monitorId, name: mon.name, ok: true, url: `${APP_HOST}/monitors/${monitorId}` };
  }

  async function apply(input) {
    const resolved = await resolveLinks(input.links);
    const draft = buildRoutingDraft(input, resolved);
    if (!draft.emails.length) throw new Error('Add at least one valid email address.');
    if (!draft.monitorIds.length) throw new Error('No monitor selected.');
    const existing = getRoutings();
    const previous = existing.find(r => r.id === draft.id);
    const now = new Date().toISOString();
    const saved = { ...draft, createdAt: previous?.createdAt || now, updatedAt: now };
    delete saved.invalidEmails;
    const next = [saved, ...existing.filter(r => r.id !== draft.id)];
    const affected = new Set([...draft.monitorIds, ...(previous?.monitorIds || [])]);
    const results = [];
    for (const id of affected) {
      try { results.push(await writeMonitorFromRoutings(id, next, existing.map(r => r.id))); } catch (e) { results.push({ id, ok: false, error: e.message }); }
    }
    saved.lastApply = { at: now, results };
    saveRoutings(next);
    return { routing: saved, results };
  }

  async function remove(routingId) {
    const existing = getRoutings();
    const target = existing.find(r => r.id === routingId);
    if (!target) throw new Error('Routing not found.');
    const next = existing.filter(r => r.id !== routingId);
    const results = [];
    for (const id of target.monitorIds || []) {
      try { results.push(await writeMonitorFromRoutings(id, next, [routingId])); } catch (e) { results.push({ id, ok: false, error: e.message }); }
    }
    const failed = results.filter(r => !r.ok);
    if (!failed.length) saveRoutings(next);
    return { removed: !failed.length, results };
  }

  function stripRaw(resolved) {
    return { ...resolved, monitors: resolved.monitors.map(({ _raw, ...rest }) => rest) };
  }

  return {
    parseLink,
    resolveLinks: async links => stripRaw(await resolveLinks(links)),
    analyzeMonitor,
    buildBlock,
    parseForeignRoutings,
    stripBlock,
    composeMessage,
    renderForState,
    normalizeRecipients,
    preview,
    apply,
    remove,
    getRoutings,
    getMonitor,
    extractLogQuery,
    BLOCK_START,
    BLOCK_END
  };
}

function uniqBy(arr, key) {
  const seen = new Set();
  return arr.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; });
}
function mdLabel(s) {
  return String(s).replace(/\[/g, '(').replace(/\]/g, ')').replace(/"/g, "'");
}
function cleanName(s) {
  return String(s || 'Routing').replace(/[\[\]:\r\n()_*`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Routing';
}
function shortUrl(u) {
  try { const x = new URL(u); return `${x.hostname}${x.pathname}`.slice(0, 60); } catch { return u; }
}

module.exports = { createAlertRouting };
