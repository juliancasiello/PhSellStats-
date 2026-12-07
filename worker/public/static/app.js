const state = {
  platform: 'all',
  event_name: 'all',
  days: 7,
  month: 'all',
  date_mode: 'sale_date',
  granularity: 'hour',
  metric: 'revenue',
  seriesMode: 'normal',
  rollingWindow: 24,
  currency: 'ARS',
  lastSyncAt: null,
  lastSyncDurationMs: null,
  autoSyncEnabled: true,
  pushSubscriptionsCount: 0,
  swRegistration: null,
  deferredInstallPrompt: null,
  lastAlertId: 0,
  timeseriesChart: null,
  eventsChart: null,
};

function fmtMoney(val) {
  const num = Number(val || 0);
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: state.currency || 'ARS',
    maximumFractionDigits: 0,
  }).format(num);
}

function fmtMoneyCompact(val) {
  const num = Number(val || 0);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(abs < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${sign}$${Math.round(abs)}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtRelativeAgo(rawTs) {
  if (!rawTs) return 'sin sincronizar';
  const s = String(rawTs).trim();
  const normalized = (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s))
    ? s
    : `${s.replace(' ', 'T')}-03:00`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return s;
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return 'hace instantes';
  if (diffSec < 3600) return `hace ${Math.floor(diffSec / 60)} min`;
  if (diffSec < 86400) return `hace ${Math.floor(diffSec / 3600)} h`;
  return `hace ${Math.floor(diffSec / 86400)} d`;
}

function fmtDuration(ms) {
  if (ms == null || ms === '') return '';
  const n = Number(ms);
  if (Number.isNaN(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

function renderLastSyncAgo() {
  const el = document.getElementById('lastSyncAgo');
  if (!el) return;
  if (!state.lastSyncAt) {
    el.textContent = 'Sin sincronizar';
    el.title = '';
    return;
  }
  const dur = fmtDuration(state.lastSyncDurationMs);
  el.textContent = `Últ. sync: ${fmtRelativeAgo(state.lastSyncAt)}${dur ? ` (${dur})` : ''}`;
  el.title = `${fmtDate(state.lastSyncAt)}${dur ? ` · Duración: ${dur}` : ''}`;
}

function platformBadge(plat) {
  if (plat === 'lumepic') {
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">Lumepic</span>';
  }
  if (plat === 'momentia') {
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Momentia</span>';
  }
  if (plat === 'canon') {
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30">Canon Fijo</span>';
  }
  return `<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-700 text-slate-300">${plat}</span>`;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (res.status === 401 && !url.startsWith('/api/connect/')) {
    window.location.href = '/login';
    throw new Error('No autenticado');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `Error HTTP ${res.status}`);
  }
  return res.json();
}

function fmtMonthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, (m || 1) - 1, 1);
  const name = d.toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
  return name.charAt(0).toUpperCase() + name.slice(1);
}

async function loadMonths() {
  const data = await apiFetch('/api/months');
  const sel = document.getElementById('filterMonth');
  if (!sel) return;
  const cur = state.month;
  sel.innerHTML = '<option value="all">Por período</option>';
  (data.months || []).forEach((ym) => {
    const opt = document.createElement('option');
    opt.value = ym;
    opt.textContent = fmtMonthLabel(ym);
    if (ym === cur) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function loadAll() {
  await Promise.all([
    loadMonths(),
    loadSummary(),
    loadTimeseries(),
    loadEvents(),
    loadSales(),
    loadSyncStatus(),
  ]);
}

async function loadSummary() {
  const q = new URLSearchParams({
    platform: state.platform,
    event_name: state.event_name,
    days: state.days,
    month: state.month,
    date_mode: state.date_mode,
  });
  const data = await apiFetch(`/api/summary?${q}`);

  document.getElementById('kpiRevenue').textContent = fmtMoney(data.total_revenue);
  document.getElementById('kpiItems').textContent = data.total_items.toLocaleString('es-AR');
  document.getElementById('kpiSales').textContent = `${data.total_sales.toLocaleString('es-AR')} operaciones`;
  document.getElementById('kpiAvgTicket').textContent = fmtMoney(data.avg_ticket);
  document.getElementById('kpiVelocity').textContent = `${data.velocity_24h_per_hour} / h`;
  document.getElementById('kpiVelocitySub').textContent = `Última hora: ${data.sales_last_1h} ventas · 24h: ${data.sales_last_24h}`;

  const lume = data.by_platform.find((p) => p.platform === 'lumepic');
  const mom = data.by_platform.find((p) => p.platform === 'momentia');
  const canon = data.by_platform.find((p) => p.platform === 'canon');
  document.getElementById('kpiRevenueSplit').innerHTML = `
    <span class="text-indigo-300">Lumepic: ${fmtMoney(lume ? lume.revenue : 0)}</span>
    <span class="text-emerald-300">Momentia: ${fmtMoney(mom ? mom.revenue : 0)}</span>
    ${canon && canon.revenue > 0 ? `<span class="text-amber-300">Canon: ${fmtMoney(canon.revenue)}</span>` : ''}
  `;

  const demoBadge = document.getElementById('demoBadge');
  const clearQuick = document.getElementById('btnClearDemoQuick');
  if (data.has_demo_data) {
    demoBadge?.classList.remove('hidden');
    clearQuick?.classList.remove('hidden');
  } else {
    demoBadge?.classList.add('hidden');
    clearQuick?.classList.add('hidden');
  }
}

async function loadTimeseries() {
  const q = new URLSearchParams({
    granularity: state.granularity,
    platform: state.platform,
    event_name: state.event_name,
    days: state.days,
    month: state.month,
    date_mode: state.date_mode,
  });
  const rows = await apiFetch(`/api/timeseries?${q}`);

  const labels = rows.map((r) => {
    if (state.granularity === 'hour') return r.bucket.slice(5);
    if (state.granularity === 'month') return fmtMonthLabel(r.bucket);
    return r.bucket;
  });
  let lumeSeries = rows.map((r) =>
    state.metric === 'revenue' ? r.lumepic_revenue : (r.lumepic_items ?? r.lumepic_sales)
  );
  let momSeries = rows.map((r) =>
    state.metric === 'revenue' ? r.momentia_revenue : (r.momentia_items ?? r.momentia_sales)
  );

  if (state.seriesMode === 'cumulative') {
    let accL = 0;
    let accM = 0;
    lumeSeries = lumeSeries.map((v) => (accL += v));
    momSeries = momSeries.map((v) => (accM += v));
  } else if (state.seriesMode === 'rolling') {
    const win = Math.max(Number(state.rollingWindow) || 2, 2);
    const rollingSum = (arr) =>
      arr.map((_, i) => {
        let s = 0;
        const start = Math.max(0, i - win + 1);
        for (let j = start; j <= i; j += 1) s += arr[j];
        return s;
      });
    lumeSeries = rollingSum(lumeSeries);
    momSeries = rollingSum(momSeries);
  }

  const isLine = state.seriesMode !== 'normal';
  const isMobile = window.innerWidth < 640;
  const ctx = document.getElementById('timeseriesChart').getContext('2d');
  if (state.timeseriesChart) state.timeseriesChart.destroy();

  state.timeseriesChart = new Chart(ctx, {
    type: isLine ? 'line' : 'bar',
    data: {
      labels,
      datasets: [
        {
          label: 'Lumepic',
          data: lumeSeries,
          borderColor: '#818cf8',
          backgroundColor: isLine ? 'rgba(129, 140, 248, 0.15)' : 'rgba(129, 140, 248, 0.75)',
          fill: isLine,
          tension: 0.3,
          pointRadius: isLine ? 0 : undefined,
          pointHitRadius: 8,
          borderRadius: 4,
        },
        {
          label: 'Momentia',
          data: momSeries,
          borderColor: '#34d399',
          backgroundColor: isLine ? 'rgba(52, 211, 153, 0.15)' : 'rgba(52, 211, 153, 0.75)',
          fill: isLine,
          tension: 0.3,
          pointRadius: isLine ? 0 : undefined,
          pointHitRadius: 8,
          borderRadius: 4,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#cbd5e1', font: { size: 11 } } },
        tooltip: {
          callbacks: {
            label: (ctxItem) => {
              const v = ctxItem.parsed.y;
              return `${ctxItem.dataset.label}: ${state.metric === 'revenue' ? fmtMoney(v) : v + ' fotos'}`;
            },
            footer: (items) => {
              const sum = items.reduce((acc, it) => acc + (it.parsed.y || 0), 0);
              return `Total: ${state.metric === 'revenue' ? fmtMoney(sum) : sum + ' fotos'}`;
            },
          },
        },
      },
      scales: {
        x: {
          stacked: !isLine,
          ticks: { color: '#94a3b8', maxTicksLimit: isMobile ? 6 : 12, font: { size: 10 } },
          grid: { color: 'rgba(148, 163, 184, 0.08)' },
        },
        y: {
          stacked: !isLine,
          beginAtZero: true,
          min: 0,
          ticks: {
            color: '#94a3b8',
            font: { size: 10 },
            callback: (val) => (state.metric === 'revenue' ? (isMobile ? fmtMoneyCompact(val) : fmtMoney(val)) : val),
          },
          grid: { color: 'rgba(148, 163, 184, 0.08)' },
        },
      },
    },
  });
}

async function loadEvents() {
  const q = new URLSearchParams({ days: state.days, month: state.month, platform: state.platform, date_mode: state.date_mode });
  const data = await apiFetch(`/api/events?${q}`);

  // Update event dropdown preserving current selection
  const select = document.getElementById('filterEvent');
  const current = state.event_name;
  select.innerHTML = '<option value="all">Todos los eventos</option>';
  data.event_names.forEach((name) => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    if (name === current) opt.selected = true;
    select.appendChild(opt);
  });

  // Table & Mobile Cards: 1 single row per event (combining paired platforms), sorted by total revenue DESC
  const tbody = document.getElementById('eventsTableBody');
  const mobileList = document.getElementById('eventsMobileList');
  if (!data.events.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="py-4 text-center text-slate-500">Sin eventos en este período</td></tr>';
    if (mobileList) mobileList.innerHTML = '<p class="py-3 text-center text-xs text-slate-500">Sin eventos en este período</p>';
  } else {
    const byEvent = {};
    data.events.forEach((ev) => {
      if (!byEvent[ev.event_name]) {
        byEvent[ev.event_name] = {
          name: ev.event_name,
          totalRev: 0,
          totalItems: 0,
          totalSales: 0,
          maxVel: 0,
          platforms: new Set(),
          paired: false,
        };
      }
      const g = byEvent[ev.event_name];
      g.totalRev += ev.revenue;
      g.totalItems += ev.items_count;
      g.totalSales += ev.sales_count;
      g.maxVel = Math.max(g.maxVel, ev.velocity_per_hour || 0);
      g.platforms.add(ev.platform);
      if (ev.paired) g.paired = true;
    });
    const sortedGroups = Object.values(byEvent).sort((a, b) => b.totalRev - a.totalRev);

    tbody.innerHTML = sortedGroups
      .map((g) => {
        const avgTicket = g.totalSales > 0 ? g.totalRev / g.totalSales : 0;
        const badges = Array.from(g.platforms).map((p) => platformBadge(p)).join(' ');
        return `
          <tr class="hover:bg-slate-800/40">
            <td class="py-2.5 pr-3 font-medium text-slate-200">
              ${g.name}
              ${g.paired ? '<span class="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">🔗 Hermanado</span>' : ''}
            </td>
            <td class="py-2.5 pr-3 whitespace-nowrap">${badges}</td>
            <td class="py-2.5 pr-3 text-right font-semibold text-slate-200">${g.totalItems} <span class="text-[10px] font-normal text-slate-500">(${g.totalSales} op.)</span></td>
            <td class="py-2.5 pr-3 text-right font-semibold text-white">${fmtMoney(g.totalRev)}</td>
            <td class="py-2.5 pr-3 text-right text-slate-300">${fmtMoney(avgTicket)}</td>
            <td class="py-2.5 text-right text-emerald-400">${g.maxVel}</td>
          </tr>`;
      })
      .join('');

    if (mobileList) {
      mobileList.innerHTML = sortedGroups
        .map((g) => {
          const avgTicket = g.totalSales > 0 ? g.totalRev / g.totalSales : 0;
          const badges = Array.from(g.platforms).map((p) => platformBadge(p)).join(' ');
          return `
            <div class="p-3 rounded-xl bg-slatebg border border-borderdark space-y-1.5">
              <div class="flex items-start justify-between gap-2">
                <div class="text-xs font-semibold text-slate-100 leading-snug min-w-0">
                  ${g.name}
                  ${g.paired ? '<span class="inline-block ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">🔗</span>' : ''}
                </div>
                <div class="text-sm font-bold text-white whitespace-nowrap shrink-0">${fmtMoney(g.totalRev)}</div>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-slate-400">
                <div class="flex flex-wrap items-center gap-1">${badges}</div>
                <div class="text-right">
                  <span class="text-slate-200 font-medium">${g.totalItems} fotos</span>
                  <span class="text-slate-500">(${g.totalSales} op.)</span>
                  · <span>Ticket ${fmtMoneyCompact(avgTicket)}</span>
                  · <span class="text-emerald-400">${g.maxVel}/h</span>
                </div>
              </div>
            </div>`;
        })
        .join('');
    }
  }

  // Paired events summary cards (events published on both Lumepic & Momentia)
  const pairedMap = {};
  data.events.forEach((ev) => {
    if (!ev.paired) return;
    if (!pairedMap[ev.event_name]) {
      pairedMap[ev.event_name] = {
        name: ev.event_name,
        lumepic_rev: 0,
        lumepic_cnt: 0,
        momentia_rev: 0,
        momentia_cnt: 0,
      };
    }
    if (ev.platform === 'lumepic') {
      pairedMap[ev.event_name].lumepic_rev += ev.revenue;
      pairedMap[ev.event_name].lumepic_cnt += ev.items_count;
    } else if (ev.platform === 'momentia') {
      pairedMap[ev.event_name].momentia_rev += ev.revenue;
      pairedMap[ev.event_name].momentia_cnt += ev.items_count;
    }
  });
  const pairedList = Object.values(pairedMap);
  const pairedSec = document.getElementById('pairedEventsSection');
  const pairedGrid = document.getElementById('pairedEventsGrid');
  if (pairedSec && pairedGrid) {
    if (pairedList.length > 0) {
      pairedSec.classList.remove('hidden');
      pairedGrid.innerHTML = pairedList
        .map((p) => {
          const total = p.lumepic_rev + p.momentia_rev;
          return `
          <div class="p-3.5 rounded-xl bg-slatebg border border-amber-500/30 space-y-1.5">
            <div class="text-xs font-semibold text-slate-200 truncate" title="${p.name}">${p.name}</div>
            <div class="text-lg font-bold text-white">${fmtMoney(total)} <span class="text-xs font-normal text-slate-400">· ${p.lumepic_cnt + p.momentia_cnt} fotos</span></div>
            <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 text-[11px] text-slate-400">
              <span class="text-indigo-300">Lumepic: ${fmtMoney(p.lumepic_rev)} (${p.lumepic_cnt} f.)</span>
              <span class="text-emerald-300">Momentia: ${fmtMoney(p.momentia_rev)} (${p.momentia_cnt} f.)</span>
            </div>
          </div>`;
        })
        .join('');
    } else {
      pairedSec.classList.add('hidden');
    }
  }

  // Horizontal bar chart comparing events
  const grouped = {};
  data.events.forEach((ev) => {
    if (!grouped[ev.event_name]) grouped[ev.event_name] = { lumepic: 0, momentia: 0, canon: 0 };
    grouped[ev.event_name][ev.platform] = (grouped[ev.event_name][ev.platform] || 0) + ev.revenue;
  });
  const evLabels = Object.keys(grouped).sort((a, b) => {
    const totA = grouped[a].lumepic + grouped[a].momentia + grouped[a].canon;
    const totB = grouped[b].lumepic + grouped[b].momentia + grouped[b].canon;
    return totB - totA;
  });
  const container = document.getElementById('eventsChartContainer');
  if (container) {
    container.style.height = `${Math.max(280, evLabels.length * 32)}px`;
  }
  const isMobile = window.innerWidth < 640;
  const ctx = document.getElementById('eventsChart').getContext('2d');
  if (state.eventsChart) state.eventsChart.destroy();

  state.eventsChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: evLabels,
      datasets: [
        {
          label: 'Lumepic',
          data: evLabels.map((l) => grouped[l].lumepic),
          backgroundColor: 'rgba(129, 140, 248, 0.85)',
          borderRadius: 4,
        },
        {
          label: 'Momentia',
          data: evLabels.map((l) => grouped[l].momentia),
          backgroundColor: 'rgba(52, 211, 153, 0.85)',
          borderRadius: 4,
        },
        {
          label: 'Canon Fijo',
          data: evLabels.map((l) => grouped[l].canon),
          backgroundColor: 'rgba(251, 191, 36, 0.85)',
          borderRadius: 4,
        },
      ],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', axis: 'y', intersect: false },
      plugins: {
        legend: { labels: { color: '#cbd5e1', font: { size: 11 } } },
        tooltip: {
          callbacks: {
            title: (items) => (items.length ? evLabels[items[0].dataIndex] : ''),
            label: (c) => `${c.dataset.label}: ${fmtMoney(c.parsed.x)}`,
            footer: (items) => {
              const sum = items.reduce((acc, it) => acc + (it.parsed.x || 0), 0);
              return `Total: ${fmtMoney(sum)}`;
            },
          },
        },
      },
      scales: {
        x: {
          stacked: true,
          ticks: {
            color: '#94a3b8',
            font: { size: 10 },
            maxTicksLimit: isMobile ? 5 : 8,
            callback: (v) => (isMobile ? fmtMoneyCompact(v) : fmtMoney(v)),
          },
          grid: { color: 'rgba(148, 163, 184, 0.08)' },
        },
        y: {
          stacked: true,
          ticks: {
            color: '#cbd5e1',
            autoSkip: false,
            font: { size: isMobile ? 10 : 11 },
            callback: function (_, idx) {
              const lbl = evLabels[idx] || '';
              const maxLen = isMobile ? 16 : 26;
              return lbl.length > maxLen ? lbl.slice(0, maxLen - 1) + '…' : lbl;
            },
          },
          grid: { display: false },
        },
      },
    },
  });
}

async function loadSales() {
  const q = new URLSearchParams({
    platform: state.platform,
    event_name: state.event_name,
    limit: 40,
  });
  const rows = await apiFetch(`/api/sales?${q}`);
  document.getElementById('salesCountLabel').textContent = `Mostrando ${rows.length} ventas recientes`;
  const tbody = document.getElementById('salesTableBody');
  const mobileList = document.getElementById('salesMobileList');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="py-4 text-center text-slate-500">No hay ventas registradas</td></tr>';
    if (mobileList) mobileList.innerHTML = '<p class="py-3 text-center text-xs text-slate-500">No hay ventas registradas</p>';
    return;
  }
  tbody.innerHTML = rows
    .map(
      (s) => `
    <tr class="hover:bg-slate-800/40">
      <td class="py-2 pr-3 text-slate-400 whitespace-nowrap">${fmtDate(s.sold_at)}</td>
      <td class="py-2 pr-3">${platformBadge(s.platform)}</td>
      <td class="py-2 pr-3 text-slate-200">${s.event_name}</td>
      <td class="py-2 pr-3 text-slate-400">${s.buyer_name || '—'}</td>
      <td class="py-2 pr-3 text-right">${s.items_count}</td>
      <td class="py-2 text-right font-semibold text-white">${fmtMoney(s.amount)}</td>
    </tr>`
    )
    .join('');

  if (mobileList) {
    mobileList.innerHTML = rows
      .map(
        (s) => `
      <div class="p-3 rounded-xl bg-slatebg border border-borderdark flex items-start justify-between gap-2.5">
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            ${platformBadge(s.platform)}
            <span class="text-xs font-medium text-slate-100 truncate">${s.event_name}</span>
          </div>
          <div class="text-[11px] text-slate-400 truncate">
            ${fmtDate(s.sold_at)}${s.buyer_name ? ` · ${s.buyer_name}` : ''}
          </div>
        </div>
        <div class="text-right shrink-0">
          <div class="text-sm font-bold text-white whitespace-nowrap">${fmtMoney(s.amount)}</div>
          <div class="text-[10px] text-slate-400">${s.items_count} ${Number(s.items_count) === 1 ? 'foto' : 'fotos'}</div>
        </div>
      </div>`
      )
      .join('');
  }
}

// Goals & Alerts removed from UI

async function loadSyncStatus() {
  const data = await apiFetch('/api/sync/status');
  const cfg = data.config;
  state.currency = cfg.currency || 'ARS';

  document.getElementById('cfgActiveInterval').value = Math.max(20, Number(cfg.active_sync_interval_minutes ?? 20));
  document.getElementById('cfgIdleInterval').value = Math.max(20, Number(cfg.idle_sync_interval_minutes ?? 360));
  document.getElementById('cfgCurrency').value = cfg.currency;
  const ntfyEl = document.getElementById('cfgNtfyTopic');
  const tgTokEl = document.getElementById('cfgTgToken');
  const tgChatEl = document.getElementById('cfgTgChatId');
  if (ntfyEl) ntfyEl.value = cfg.ntfy_topic || '';
  if (tgTokEl) tgTokEl.value = cfg.telegram_bot_token || '';
  if (tgChatEl) tgChatEl.value = cfg.telegram_chat_id || '';
  document.getElementById('cfgLumeLogin').value = cfg.lumepic_login_url || '';
  document.getElementById('cfgLumeDash').value = cfg.lumepic_dashboard_url || '';
  document.getElementById('cfgMomLogin').value = cfg.momentia_login_url || '';
  document.getElementById('cfgMomDash').value = cfg.momentia_dashboard_url || '';

  const autoEnabled = cfg.auto_sync_enabled !== false;
  state.autoSyncEnabled = autoEnabled;
  state.pushSubscriptionsCount = Number(data.push_subscriptions_count || 0);
  const toggleEl = document.getElementById('toggleAutoSync');
  if (toggleEl) toggleEl.checked = autoEnabled;
  refreshPushUi();

  const sched = data.scheduler;
  const pill = document.getElementById('schedulerStatusPill');
  const pillMob = document.getElementById('schedulerStatusPillMobile');
  const pillTargets = [
    { el: pill, clsPrefix: 'hidden sm:inline-block ml-1.5 ' },
    { el: pillMob, clsPrefix: '' },
  ];
  for (const { el, clsPrefix } of pillTargets) {
    if (!el) continue;
    if (!autoEnabled) {
      el.textContent = 'Auto: Desactivado';
      el.className = `${clsPrefix}text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400`;
    } else if (sched) {
      const mins = Number(sched.interval_minutes || 20);
      const durLabel = mins >= 60 ? `${(mins / 60).toFixed(1).replace(/\.0$/, '')}h` : `${mins}m`;
      const modeNames = { active: 'Activo', warm: 'Tibio', cooling: 'Bajo', idle: 'Reposo', deep_idle: 'Reposo largo' };
      const modeLabel = modeNames[sched.mode] || 'Activo';
      const nextTime = sched.next_sync_at ? fmtDate(sched.next_sync_at) : '—';
      el.textContent = `Auto: ${modeLabel} (~${durLabel}) · Próx: ${nextTime}`;
      el.className = `${clsPrefix}text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300`;
    }
  }

  const setBadge = (elId, health, connected) => {
    const el = document.getElementById(elId);
    if (health === 'expired') {
      el.textContent = 'Sesión expirada';
      el.className = 'text-xs px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40';
    } else if (connected) {
      el.textContent = 'Conectado';
      el.className = 'text-xs px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
    } else {
      el.textContent = 'Desconectado';
      el.className = 'text-xs px-2 py-0.5 rounded-full bg-slate-800 text-slate-400';
    }
  };
  const health = data.session_health || {};
  setBadge('statusLumepic', health.lumepic, data.sessions.lumepic);
  setBadge('statusMomentia', health.momentia, data.sessions.momentia);
  const btnLume = document.getElementById('btnConnectLumepic');
  const btnMom = document.getElementById('btnConnectMomentia');
  if (btnLume) btnLume.textContent = data.sessions.lumepic ? 'Reconectar' : 'Conectar cuenta';
  if (btnMom) btnMom.textContent = data.sessions.momentia ? 'Reconectar' : 'Conectar cuenta';

  const expiredPlats = [];
  if (health.lumepic === 'expired') expiredPlats.push('Lumepic');
  if (health.momentia === 'expired') expiredPlats.push('Momentia');
  const expBanner = document.getElementById('expiredBanner');
  const expText = document.getElementById('expiredBannerText');
  if (expBanner && expText) {
    if (expiredPlats.length > 0) {
      expText.innerHTML = `<span class="font-semibold">Sesión expirada en ${expiredPlats.join(' y ')}:</span> reconectá tu cuenta desde <span class="font-semibold">Cuentas y Config</span> para reanudar la sincronización.`;
      expBanner.classList.remove('hidden');
    } else {
      expBanner.classList.add('hidden');
    }
  }

  const banner = document.getElementById('connectBanner');
  if (!data.sessions.lumepic && !data.sessions.momentia) {
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  const latestLog = (data.logs && data.logs.length > 0) ? data.logs[0] : null;
  state.lastSyncAt = latestLog ? latestLog.created_at : null;
  if (latestLog) {
    const parseLogTs = (raw) => {
      const s = String(raw || '').trim();
      const normalized = (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) ? s : `${s.replace(' ', 'T')}-03:00`;
      const t = new Date(normalized).getTime();
      return Number.isNaN(t) ? 0 : t;
    };
    const latestTs = parseLogTs(latestLog.created_at);
    const runDurations = data.logs
      .filter((l) => l.duration_ms != null && (!latestTs || Math.abs(latestTs - parseLogTs(l.created_at)) <= 65000))
      .map((l) => Number(l.duration_ms))
      .filter((n) => !Number.isNaN(n) && n >= 0);
    state.lastSyncDurationMs = runDurations.length > 0
      ? Math.max(...runDurations)
      : (latestLog.duration_ms != null ? Number(latestLog.duration_ms) : null);
  } else {
    state.lastSyncDurationMs = null;
  }
  renderLastSyncAgo();

  const logsEl = document.getElementById('syncLogsList');
  if (!data.logs.length) {
    logsEl.innerHTML = '<p class="text-slate-500">Sin sincronizaciones ejecutadas aún.</p>';
  } else {
    logsEl.innerHTML = data.logs
      .map(
        (l) => `
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2 p-2.5 sm:p-2 rounded-lg bg-slatebg border border-borderdark">
        <div class="flex items-center justify-between gap-2 sm:hidden">
          <span class="font-semibold uppercase text-[10px] ${l.status === 'success' ? 'text-emerald-400' : 'text-rose-400'}">[${l.platform} · ${l.status}]</span>
          <div class="flex items-center gap-1.5 whitespace-nowrap">
            ${l.duration_ms != null ? `<span class="px-1.5 py-0.5 rounded bg-slate-800 border border-borderdark text-[10px] font-mono ${Number(l.duration_ms) >= 10000 ? 'text-amber-300' : 'text-slate-300'}">${fmtDuration(l.duration_ms)}</span>` : ''}
            <span class="text-[10px] text-slate-500">${fmtDate(l.created_at)}</span>
          </div>
        </div>
        <div class="text-slate-300 leading-snug">
          <span class="hidden sm:inline font-semibold uppercase text-[10px] mr-1 ${l.status === 'success' ? 'text-emerald-400' : 'text-rose-400'}">[${l.platform} · ${l.status}]</span>${l.message}
        </div>
        <div class="hidden sm:flex items-center gap-2 whitespace-nowrap shrink-0">
          ${l.duration_ms != null ? `<span class="px-1.5 py-0.5 rounded bg-slate-800 border border-borderdark text-[10px] font-mono ${Number(l.duration_ms) >= 10000 ? 'text-amber-300' : 'text-slate-300'}">${fmtDuration(l.duration_ms)}</span>` : ''}
          <span class="text-[10px] text-slate-500">${fmtDate(l.created_at)}</span>
        </div>
      </div>`
      )
      .join('');
  }
}

function showModalStatus(message, type = 'info') {
  const el = document.getElementById('modalStatus');
  if (!el) return;
  const styles = {
    info: 'bg-indigo-500/15 border-indigo-500/30 text-indigo-200',
    success: 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200',
    error: 'bg-rose-500/15 border-rose-500/30 text-rose-200',
  };
  el.className = `rounded-xl px-4 py-2.5 text-xs border ${styles[type] || styles.info}`;
  el.textContent = message;
  el.classList.remove('hidden');
}

async function connectWithCredentials(e, platform) {
  e.preventDefault();
  const isLume = platform === 'lumepic';
  const email = document.getElementById(isLume ? 'emailLumepic' : 'emailMomentia')?.value?.trim();
  const password = document.getElementById(isLume ? 'passLumepic' : 'passMomentia')?.value;
  showModalStatus(`Iniciando sesión en ${platform.toUpperCase()}...`, 'info');
  try {
    const res = await apiFetch(`/api/connect/${platform}`, {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    showModalStatus(res.message || `${platform} conectado.`, 'success');
    await loadSyncStatus();
    await apiFetch(`/api/sync/now?platform=${platform}`, { method: 'POST' });
    await loadAll();
  } catch (err) {
    showModalStatus(`Error al conectar ${platform}: ${err.message}`, 'error');
  }
}

async function disconnectPlatform(platform) {
  await apiFetch(`/api/disconnect/${platform}`, { method: 'POST' });
  await loadSyncStatus();
}

function toggleImportBox(platform) {
  const id = platform === 'lumepic' ? 'importBoxLumepic' : 'importBoxMomentia';
  document.getElementById(id)?.classList.toggle('hidden');
}

async function importSession(platform) {
  const inputId = platform === 'lumepic' ? 'importJsonLumepic' : 'importJsonMomentia';
  const raw = document.getElementById(inputId)?.value?.trim();
  if (!raw) {
    showModalStatus('Pegá el contenido JSON antes de guardar.', 'error');
    return;
  }
  try {
    const res = await apiFetch(`/api/session/import/${platform}`, {
      method: 'POST',
      body: JSON.stringify({ state_json: raw }),
    });
    showModalStatus(res.message, 'success');
    toggleImportBox(platform);
    await loadSyncStatus();
  } catch (err) {
    showModalStatus(`Error al importar ${platform}: ${err.message}`, 'error');
  }
}

function updateActiveFiltersBadge() {
  const badge = document.getElementById('activeFiltersBadge');
  if (!badge) return;
  let active = 0;
  if (state.event_name && state.event_name !== 'all') active++;
  if (state.month && state.month !== 'all') active++;
  if (state.date_mode && state.date_mode !== 'sale_date') active++;
  if (active > 0) {
    badge.textContent = String(active);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

document.getElementById('btnToggleMoreFilters')?.addEventListener('click', () => {
  const wrap = document.getElementById('extraFiltersWrap');
  const arrow = document.getElementById('moreFiltersArrow');
  if (!wrap) return;
  const isHidden = wrap.classList.toggle('hidden');
  if (arrow) arrow.textContent = isHidden ? '▾' : '▴';
});

// Event listeners
document.getElementById('filterPlatform').addEventListener('change', (e) => {
  state.platform = e.target.value;
  loadAll();
});
document.getElementById('filterEvent').addEventListener('change', (e) => {
  state.event_name = e.target.value;
  updateActiveFiltersBadge();
  loadAll();
});
document.getElementById('filterDays').addEventListener('change', (e) => {
  state.days = Number(e.target.value);
  state.month = 'all';
  const mSel = document.getElementById('filterMonth');
  if (mSel) mSel.value = 'all';
  updateActiveFiltersBadge();
  loadAll();
});
document.getElementById('filterMonth')?.addEventListener('change', (e) => {
  state.month = e.target.value;
  updateActiveFiltersBadge();
  loadAll();
});
document.getElementById('filterDateMode')?.addEventListener('change', (e) => {
  state.date_mode = e.target.value;
  updateActiveFiltersBadge();
  loadAll();
});

document.querySelectorAll('.gran-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.granularity = btn.dataset.gran;
    const unitEl = document.getElementById('rollingWindowUnit');
    const winInput = document.getElementById('rollingWindowInput');
    if (unitEl && winInput) {
      if (state.granularity === 'day') {
        unitEl.textContent = 'd';
        if (Number(winInput.value) === 24) {
          winInput.value = 7;
          state.rollingWindow = 7;
        }
      } else {
        unitEl.textContent = 'h';
        if (Number(winInput.value) === 7) {
          winInput.value = 24;
          state.rollingWindow = 24;
        }
      }
    }
    document.querySelectorAll('.gran-btn').forEach((b) => {
      b.className = b === btn
        ? 'gran-btn flex-1 sm:flex-none text-center px-2.5 py-1.5 sm:py-1 bg-indigo-600 text-white font-medium cursor-pointer'
        : 'gran-btn flex-1 sm:flex-none text-center px-2.5 py-1.5 sm:py-1 bg-slatebg text-slate-300 hover:bg-slate-800 cursor-pointer';
    });
    loadTimeseries();
  });
});

document.querySelectorAll('.metric-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.metric = btn.dataset.metric;
    document.querySelectorAll('.metric-btn').forEach((b) => {
      b.className = b === btn
        ? 'metric-btn flex-1 sm:flex-none text-center px-2.5 py-1.5 sm:py-1 bg-indigo-600 text-white font-medium cursor-pointer'
        : 'metric-btn flex-1 sm:flex-none text-center px-2.5 py-1.5 sm:py-1 bg-slatebg text-slate-300 hover:bg-slate-800 cursor-pointer';
    });
    loadTimeseries();
  });
});

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.seriesMode = btn.dataset.mode;
    document.querySelectorAll('.mode-btn').forEach((b) => {
      b.className = b === btn
        ? 'mode-btn flex-1 sm:flex-none text-center px-2 sm:px-2.5 py-1.5 sm:py-1 bg-indigo-600 text-white font-medium cursor-pointer'
        : 'mode-btn flex-1 sm:flex-none text-center px-2 sm:px-2.5 py-1.5 sm:py-1 bg-slatebg text-slate-300 hover:bg-slate-800 cursor-pointer';
    });
    const wrap = document.getElementById('rollingWindowWrap');
    if (wrap) {
      if (state.seriesMode === 'rolling') wrap.classList.remove('hidden');
      else wrap.classList.add('hidden');
    }
    loadTimeseries();
  });
});

document.getElementById('rollingWindowInput')?.addEventListener('input', (e) => {
  state.rollingWindow = Math.max(Number(e.target.value) || 2, 2);
  if (state.seriesMode === 'rolling') loadTimeseries();
});

document.getElementById('btnSyncNow').addEventListener('click', async () => {
  const spinner = document.getElementById('syncSpinner');
  spinner.classList.remove('hidden');
  try {
    await apiFetch('/api/sync/now', { method: 'POST' });
    await loadAll();
  } finally {
    spinner.classList.add('hidden');
  }
});

document.getElementById('toggleAutoSync')?.addEventListener('change', async (e) => {
  const enabled = Boolean(e.target.checked);
  e.target.disabled = true;
  try {
    await apiFetch('/api/config', {
      method: 'POST',
      body: JSON.stringify({ auto_sync_enabled: enabled }),
    });
    await loadSyncStatus();
  } finally {
    e.target.disabled = false;
  }
});

document.getElementById('btnToggleCanonForm')?.addEventListener('click', () => {
  document.getElementById('canonForm').classList.toggle('hidden');
});

document.getElementById('canonForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const dateVal = document.getElementById('canonDate').value;
  await apiFetch('/api/sales/manual', {
    method: 'POST',
    body: JSON.stringify({
      event_name: document.getElementById('canonEventName').value,
      amount: Number(document.getElementById('canonAmount').value),
      sold_at: dateVal ? `${dateVal}T20:00:00` : null,
      notes: 'Canon fijo',
    }),
  });
  e.target.reset();
  e.target.classList.add('hidden');
  await loadAll();
});

// Goals & Alerts listeners removed

// Modal controls
const modal = document.getElementById('settingsModal');
document.getElementById('btnSettings').addEventListener('click', () => modal.classList.remove('hidden'));
document.getElementById('btnBannerConfig').addEventListener('click', () => modal.classList.remove('hidden'));
document.getElementById('btnCloseModal').addEventListener('click', () => modal.classList.add('hidden'));

document.getElementById('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await apiFetch('/api/config', {
    method: 'POST',
    body: JSON.stringify({
      active_sync_interval_minutes: Math.max(20, Number(document.getElementById('cfgActiveInterval').value || 20)),
      idle_sync_interval_minutes: Math.max(20, Number(document.getElementById('cfgIdleInterval').value || 360)),
      currency: document.getElementById('cfgCurrency').value,
      ntfy_topic: document.getElementById('cfgNtfyTopic')?.value?.trim() || '',
      telegram_bot_token: document.getElementById('cfgTgToken')?.value?.trim() || '',
      telegram_chat_id: document.getElementById('cfgTgChatId')?.value?.trim() || '',
      lumepic_login_url: document.getElementById('cfgLumeLogin').value,
      lumepic_dashboard_url: document.getElementById('cfgLumeDash').value,
      momentia_login_url: document.getElementById('cfgMomLogin').value,
      momentia_dashboard_url: document.getElementById('cfgMomDash').value,
    }),
  });
  modal.classList.add('hidden');
  await loadAll();
});

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function detectDeviceLabel() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone/iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac/i.test(ua)) return 'Mac';
  return 'Navegador';
}

function isIosNonStandalone() {
  const ua = navigator.userAgent || '';
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  return isIos && !isStandalone;
}

async function getCurrentPushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = state.swRegistration || (await navigator.serviceWorker.ready);
    state.swRegistration = reg;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

async function refreshPushUi() {
  const badge = document.getElementById('pushStatusBadge');
  const countEl = document.getElementById('pushDevicesCount');
  const toggleBtn = document.getElementById('btnTogglePush');
  const quickBtn = document.getElementById('btnPushQuick');
  const quickIcon = document.getElementById('pushQuickIcon');
  const autoHint = document.getElementById('pushAutoSyncHint');
  const iosHint = document.getElementById('iosPwaHint');

  if (countEl) {
    const n = state.pushSubscriptionsCount || 0;
    countEl.textContent = n === 0 ? 'Sin dispositivos vinculados' : `${n} dispositivo(s) vinculado(s)`;
  }

  const iosBlocked = isIosNonStandalone();
  if (iosHint) iosHint.classList.toggle('hidden', !iosBlocked);

  const supported = ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
  const perm = supported ? Notification.permission : 'unsupported';
  const sub = supported ? await getCurrentPushSubscription() : null;
  const active = Boolean(sub && perm === 'granted');

  if (autoHint) {
    autoHint.classList.toggle('hidden', !(active && !state.autoSyncEnabled));
  }

  if (badge && toggleBtn) {
    if (iosBlocked) {
      badge.textContent = 'Instalar primero (iOS)';
      badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30';
      toggleBtn.disabled = true;
      toggleBtn.textContent = 'Instalá la app en iOS primero';
      toggleBtn.className = 'bg-slate-800 text-slate-400 font-medium px-3 py-1.5 rounded-lg cursor-not-allowed';
    } else if (!supported) {
      badge.textContent = 'No compatible';
      badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400';
      toggleBtn.disabled = true;
      toggleBtn.textContent = 'Navegador sin Push';
      toggleBtn.className = 'bg-slate-800 text-slate-400 font-medium px-3 py-1.5 rounded-lg cursor-not-allowed';
    } else if (perm === 'denied') {
      badge.textContent = 'Bloqueadas por el navegador';
      badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30';
      toggleBtn.disabled = false;
      toggleBtn.textContent = 'Permiso bloqueado (ver candado)';
      toggleBtn.className = 'bg-slate-800 hover:bg-slate-700 text-rose-300 font-medium px-3 py-1.5 rounded-lg cursor-pointer';
    } else if (active) {
      badge.textContent = 'Activas en este dispositivo';
      badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
      toggleBtn.disabled = false;
      toggleBtn.textContent = 'Desactivar en este dispositivo';
      toggleBtn.className = 'bg-rose-950/70 hover:bg-rose-900/70 text-rose-200 border border-rose-700/40 font-medium px-3 py-1.5 rounded-lg cursor-pointer';
    } else {
      badge.textContent = 'Desactivadas';
      badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300';
      toggleBtn.disabled = false;
      toggleBtn.textContent = 'Activar en este dispositivo';
      toggleBtn.className = 'bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-3 py-1.5 rounded-lg cursor-pointer';
    }
  }

  if (quickBtn && quickIcon) {
    if (active) {
      quickIcon.textContent = '🔔';
      quickBtn.className = 'inline-flex items-center gap-1.5 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-200 text-xs px-2 sm:px-2.5 py-1.5 rounded-lg transition cursor-pointer';
      quickBtn.title = 'Alertas PWA activas en este dispositivo (tocá para probar o configurar)';
    } else {
      quickIcon.textContent = '🔕';
      quickBtn.className = 'inline-flex items-center gap-1.5 bg-cardbg hover:bg-slate-800 border border-borderdark text-slate-300 text-xs px-2 sm:px-2.5 py-1.5 rounded-lg transition cursor-pointer';
      quickBtn.title = 'Activar notificaciones de nuevas ventas en esta App';
    }
  }
}

async function enableWebPush() {
  if (isIosNonStandalone()) {
    modal.classList.remove('hidden');
    showModalStatus('En iOS primero agregá PhSellStats a la pantalla de inicio para activar notificaciones.', 'info');
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    modal.classList.remove('hidden');
    showModalStatus('Este navegador no soporta Web Push.', 'error');
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    await refreshPushUi();
    showModalStatus('Permiso de notificaciones denegado. Habilitalo desde los ajustes del sitio en tu navegador.', 'error');
    return;
  }
  const reg = state.swRegistration || (await navigator.serviceWorker.ready);
  state.swRegistration = reg;
  const { publicKey } = await apiFetch('/api/push/vapid-public-key');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }
  const json = sub.toJSON();
  const res = await apiFetch('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      endpoint: json.endpoint,
      keys: json.keys,
      device_label: detectDeviceLabel(),
    }),
  });
  state.pushSubscriptionsCount = Number(res.count || 1);
  await refreshPushUi();
  showModalStatus('¡Notificaciones PWA activadas en este dispositivo!', 'success');
}

async function disableWebPush() {
  const sub = await getCurrentPushSubscription();
  if (sub) {
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    const res = await apiFetch('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    });
    state.pushSubscriptionsCount = Number(res.count || 0);
  }
  await refreshPushUi();
  showModalStatus('Notificaciones desactivadas en este dispositivo.', 'info');
}

document.getElementById('btnTogglePush')?.addEventListener('click', async () => {
  try {
    const sub = await getCurrentPushSubscription();
    if (sub && Notification.permission === 'granted') {
      await disableWebPush();
    } else {
      await enableWebPush();
    }
  } catch (err) {
    showModalStatus(err.message || 'Error al configurar notificaciones PWA.', 'error');
  }
});

document.getElementById('btnPushQuick')?.addEventListener('click', async () => {
  const sub = await getCurrentPushSubscription();
  if (sub && Notification.permission === 'granted') {
    modal.classList.remove('hidden');
    await refreshPushUi();
    return;
  }
  try {
    await enableWebPush();
  } catch (err) {
    modal.classList.remove('hidden');
    showModalStatus(err.message || 'Error al activar notificaciones PWA.', 'error');
  }
});

document.getElementById('btnInstallPwa')?.addEventListener('click', async () => {
  if (!state.deferredInstallPrompt) return;
  state.deferredInstallPrompt.prompt();
  await state.deferredInstallPrompt.userChoice.catch(() => {});
  state.deferredInstallPrompt = null;
  document.getElementById('btnInstallPwa')?.classList.add('hidden');
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  document.getElementById('btnInstallPwa')?.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  document.getElementById('btnInstallPwa')?.classList.add('hidden');
  refreshPushUi();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(async (reg) => {
    state.swRegistration = reg;
    // Re-sync existing browser subscription cleanly with server if already granted
    const sub = await reg.pushManager?.getSubscription().catch(() => null);
    if (sub && Notification.permission === 'granted') {
      const json = sub.toJSON();
      apiFetch('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
          device_label: detectDeviceLabel(),
        }),
      })
        .then((res) => {
          state.pushSubscriptionsCount = Number(res.count || state.pushSubscriptionsCount);
          refreshPushUi();
        })
        .catch(() => {});
    } else {
      refreshPushUi();
    }
  }).catch(() => {});
}

document.getElementById('btnTestNotif')?.addEventListener('click', async () => {
  showModalStatus('Enviando notificación de prueba...', 'info');
  try {
    await apiFetch('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        ntfy_topic: document.getElementById('cfgNtfyTopic')?.value?.trim() || '',
        telegram_bot_token: document.getElementById('cfgTgToken')?.value?.trim() || '',
        telegram_chat_id: document.getElementById('cfgTgChatId')?.value?.trim() || '',
      }),
    });
    const res = await apiFetch('/api/notifications/test', { method: 'POST' });
    showModalStatus(`Notificación enviada por: ${res.sent.join(', ')}`, 'success');
  } catch (err) {
    showModalStatus(err.message, 'error');
  }
});

document.getElementById('btnSeedDemo').addEventListener('click', async () => {
  await apiFetch('/api/demo/seed', { method: 'POST' });
  await loadAll();
});

const clearDemoHandler = async () => {
  await apiFetch('/api/demo/clear', { method: 'POST' });
  await loadAll();
};
document.getElementById('btnClearDemo')?.addEventListener('click', clearDemoHandler);
document.getElementById('btnClearDemoQuick')?.addEventListener('click', clearDemoHandler);

// Initial load & auto-refresh UI every 60s
loadAll();
setInterval(loadAll, 60000);
setInterval(renderLastSyncAgo, 30000);
