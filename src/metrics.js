'use strict';

/**
 * Minimal Prometheus metrics registry (no dependencies): counters, gauges, histograms,
 * plus scrape-time collectors for values that are cheapest to read when asked.
 * Text output follows the Prometheus exposition format 0.0.4.
 */
const { monitorEventLoopDelay } = require('perf_hooks');

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escLabel(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
function labelKey(names, labels) {
  return names.map((n) => `${n}="${escLabel(labels && labels[n] !== undefined ? labels[n] : '')}"`).join(',');
}
function line(name, key, extra, value) {
  const inner = [key, extra].filter(Boolean).join(',');
  return `${name}${inner ? '{' + inner + '}' : ''} ${value}`;
}

class Registry {
  constructor() {
    this.metrics = [];
    this.collectors = [];
  }

  _add(m) {
    this.metrics.push(m);
    return m;
  }

  counter(name, help, labelNames = []) {
    const values = new Map();
    return this._add({
      name,
      help,
      type: 'counter',
      inc(labels, n = 1) {
        const k = labelKey(labelNames, labels);
        values.set(k, (values.get(k) || 0) + n);
      },
      render: () => [...values].map(([k, v]) => line(name, k, '', v)),
    });
  }

  gauge(name, help, labelNames = []) {
    const values = new Map();
    return this._add({
      name,
      help,
      type: 'gauge',
      set(labels, v) {
        values.set(labelKey(labelNames, labels), v);
      },
      inc(labels, n = 1) {
        const k = labelKey(labelNames, labels);
        values.set(k, (values.get(k) || 0) + n);
      },
      dec(labels, n = 1) {
        const k = labelKey(labelNames, labels);
        values.set(k, (values.get(k) || 0) - n);
      },
      reset: () => values.clear(),
      render: () => [...values].map(([k, v]) => line(name, k, '', v)),
    });
  }

  histogram(name, help, labelNames = [], buckets = DEFAULT_BUCKETS) {
    const series = new Map(); // key -> { counts[], sum, count }
    return this._add({
      name,
      help,
      type: 'histogram',
      observe(labels, v) {
        const k = labelKey(labelNames, labels);
        let s = series.get(k);
        if (!s) series.set(k, (s = { counts: new Array(buckets.length).fill(0), sum: 0, count: 0 }));
        for (let i = 0; i < buckets.length; i++) if (v <= buckets[i]) s.counts[i]++;
        s.sum += v;
        s.count++;
      },
      render() {
        const out = [];
        for (const [k, s] of series) {
          buckets.forEach((b, i) => out.push(line(`${name}_bucket`, k, `le="${b}"`, s.counts[i])));
          out.push(line(`${name}_bucket`, k, 'le="+Inf"', s.count));
          out.push(line(`${name}_sum`, k, '', s.sum));
          out.push(line(`${name}_count`, k, '', s.count));
        }
        return out;
      },
    });
  }

  /** fn runs on every scrape, just before rendering (use it to refresh gauges). */
  onCollect(fn) {
    this.collectors.push(fn);
  }

  render() {
    for (const fn of this.collectors) {
      try {
        fn();
      } catch (_) {
        /* a failing collector must never break the scrape */
      }
    }
    const out = [];
    for (const m of this.metrics) {
      const rows = m.render();
      if (!rows.length) continue;
      out.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...rows);
    }
    return out.join('\n') + '\n';
  }
}

const registry = new Registry();

// ------------------------------------------------------------------ HTTP metrics (filled by observability.js)
const httpRequests = registry.counter('http_requests_total', 'HTTP requests completed', ['method', 'route', 'status']);
const httpDuration = registry.histogram('http_request_duration_seconds', 'HTTP request latency (excludes live SSE streams)', [
  'method',
  'route',
]);
const httpInFlight = registry.gauge('http_requests_in_flight', 'HTTP requests currently being served');

// ------------------------------------------------------------------ process metrics
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const startedAt = Date.now() / 1000;
const procGauge = {
  start: registry.gauge('process_start_time_seconds', 'Process start time, unix seconds'),
  uptime: registry.gauge('process_uptime_seconds', 'Process uptime in seconds'),
  rss: registry.gauge('process_resident_memory_bytes', 'Resident memory'),
  heap: registry.gauge('nodejs_heap_used_bytes', 'V8 heap in use'),
  cpu: registry.gauge('process_cpu_seconds_total', 'User+system CPU time (gauge of cumulative seconds)'),
  loopP99: registry.gauge('nodejs_eventloop_delay_p99_seconds', 'Event loop delay, 99th percentile since last scrape'),
};
registry.onCollect(() => {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  procGauge.start.set({}, startedAt);
  procGauge.uptime.set({}, process.uptime());
  procGauge.rss.set({}, mem.rss);
  procGauge.heap.set({}, mem.heapUsed);
  procGauge.cpu.set({}, (cpu.user + cpu.system) / 1e6);
  procGauge.loopP99.set({}, loopDelay.percentile(99) / 1e9);
  loopDelay.reset();
});

module.exports = { registry, Registry, httpRequests, httpDuration, httpInFlight };
