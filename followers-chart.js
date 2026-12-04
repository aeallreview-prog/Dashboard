/* Carry the last real count across missing Bangkok days for display only. */
function buildFollowerPoints(rows, range, customRange, now = Date.now()) {
  const DAY = 86400000;
  const offset = 7 * 3600000;
  const daily = new Map();
  const today = Math.floor((now + offset) / DAY);
  rows.forEach(row => {
    const time = Date.parse(row.observedAt);
    const day = Math.floor((time + offset) / DAY);
    if (!Number.isFinite(time) || !Number.isSafeInteger(row.count) || row.count < 1 || day > today) return;
    if (!daily.has(day) || time >= daily.get(day).time) daily.set(day, { row, time });
  });
  if (!daily.size) return [];
  const days = Array.from(daily.keys()).sort((a, b) => a - b);
  const end = Math.min(today, customRange ? Math.floor((customRange.to + offset) / DAY) : today);
  const start = Math.max(days[0], customRange ? Math.floor((customRange.from + offset) / DAY) : days[0]);
  let previous = null;
  for (const day of days) {
    if (day >= start) break;
    previous = daily.get(day);
  }
  const displayRows = [];
  for (let day = start; day <= end; day++) {
    const actual = daily.get(day);
    if (actual) previous = actual;
    if (!previous) continue;
    displayRows.push(actual ? { ...actual, carried: false } : {
      row: previous.row, time: day * DAY - offset, carried: true
    });
  }
  const formats = {
    day: { day: '2-digit', month: '2-digit' },
    week: { day: '2-digit', month: '2-digit' },
    month: { month: 'short', year: '2-digit' },
    year: { year: 'numeric' }
  };
  const grouped = new Map();
  displayRows.forEach(({ row, time, carried }) => {
    if (!Number.isFinite(time) || (customRange && (time < customRange.from || time > customRange.to))) return;
    const local = new Date(time + 7 * 3600000);
    const day = Math.floor(local.getTime() / DAY);
    let bucket;
    switch (range) {
      case 'day': bucket = day; break;
      case 'month': bucket = local.getUTCFullYear() * 12 + local.getUTCMonth(); break;
      case 'year': bucket = local.getUTCFullYear(); break;
      default: bucket = Math.floor((day + 3) / 7); // Monday starts the Bangkok week.
    }
    const old = grouped.get(bucket);
    if (!old || time >= old.time) grouped.set(bucket, { row, time, bucket, carried });
  });
  const points = Array.from(grouped.values()).sort((a, b) => a.time - b.time);
  // Match the other charts: latest 8 groups, up to 40 for a custom date range.
  let selected = points.slice(-(customRange ? 40 : 8));
  if (customRange && points.length > 40) {
    // Keep both ends of a long range and distribute the remaining observed points.
    selected = Array.from({ length: 40 }, (_, i) => points[Math.round(i * (points.length - 1) / 39)]);
  }
  return selected.map((item, i) => ({
    value: item.row.count,
    previousValue: grouped.get(item.bucket - 1)?.row.count ?? null,
    label: new Date(item.time).toLocaleString('th-TH', { ...formats[range] || formats.week, timeZone: 'Asia/Bangkok' }),
    tooltipLabel: item.carried
      ? new Date(item.time).toLocaleString('th-TH', { dateStyle: 'medium', timeZone: 'Asia/Bangkok' }) + ' · ใช้ยอดวันก่อนหน้า (ไม่ได้กรอกใหม่)'
      : new Date(item.time).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' }),
    breakBefore: i > 0 && item.bucket - selected[i - 1].bucket > 1
  }));
}

function followerThaiDate(time = Date.now()) {
  return new Date(time + 7 * 3600000).toISOString().slice(0, 10);
}

function followerWeekStart(time = Date.now()) {
  const date = new Date(followerThaiDate(time) + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function mergeFollowerHistory(seed, manual) {
  const byDate = new Map();
  [...seed, ...manual].forEach(row => {
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
        !Number.isSafeInteger(row.count) || row.count < 1 || row.count > 1000000000 ||
        !Number.isFinite(Date.parse(row.observedAt)) ||
        followerThaiDate(Date.parse(row.observedAt)) !== row.date) return;
    byDate.set(row.date, row);
  });
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function followerWeekMissing(rows, time = Date.now()) {
  const start = followerWeekStart(time);
  const today = followerThaiDate(time);
  return !rows.some(row => row.source === 'manual' && row.date >= start && row.date <= today);
}

(() => {
  const root = document.getElementById('followerChart');
  if (!root) return;
  const note = document.getElementById('followerNote');
  const refresh = document.getElementById('followerRefresh');
  const form = document.getElementById('followerForm');
  const input = document.getElementById('followerInput');
  const save = document.getElementById('followerSave');
  const saveStatus = document.getElementById('followerSaveStatus');
  const reminder = document.getElementById('followerReminder');
  const formatter = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 0 });
  const chartFilter = window.SNTChartFilter;
  let filterState = chartFilter ? chartFilter.getState() : { range: 'week', customRange: null };
  let rows = [];
  let loading = false;
  let saving = false;
  let historyReady = false;
  let seedRows = [];
  let manualRows = [];
  // Use the same rendered SVG width as revenue/profit so labels and strokes scale equally.
  const referenceChart = document.getElementById('trendSvgHolder');
  const matchChartSize = () => {
    const width = referenceChart.getBoundingClientRect().width;
    if (width > 0) root.style.maxWidth = width + 'px';
  };
  const chartSizeObserver = new ResizeObserver(matchChartSize);
  chartSizeObserver.observe(referenceChart);
  matchChartSize();

  function updateReminder() {
    reminder.hidden = !historyReady || !followerWeekMissing(rows);
    reminder.textContent = 'สัปดาห์นี้ยังไม่ได้กรอกยอดผู้ติดตาม — เปิด IG ดูยอดล่าสุด แล้วกรอกด้านล่าง (จันทร์–อาทิตย์)';
  }

  function updateControls() {
    refresh.disabled = loading || saving;
    save.disabled = !historyReady || loading || saving;
    input.disabled = saving;
    save.textContent = saving ? 'กำลังบันทึก…' : 'บันทึกยอด';
  }

  function showSaveStatus(message, error = false) {
    saveStatus.textContent = message;
    saveStatus.dataset.error = String(error);
  }

  function render() {
    updateReminder();
    document.getElementById('followerTooltip').style.opacity = '0';
    if (!rows.length) {
      root.innerHTML = '';
      document.getElementById('followerCount').textContent = '—';
      document.getElementById('followerChange').textContent = '';
      note.textContent = 'ยังไม่มีข้อมูลผู้ติดตามที่อ่านได้';
      return;
    }
    const latest = rows[rows.length - 1];
    document.getElementById('followerCount').textContent = formatter.format(latest.count);
    const points = buildFollowerPoints(rows, filterState.range, filterState.customRange);
    const difference = points.length > 1 ? points[points.length - 1].value - points[0].value : null;
    document.getElementById('followerChange').textContent = difference === null
      ? ''
      : (difference > 0 ? '+' : '') + formatter.format(difference) + ' คน ในช่วงที่เลือก';
    note.textContent = '';
    if (!points.length) {
      root.innerHTML = '<p class="empty">ไม่มีข้อมูลในช่วงที่เลือก</p>';
      return;
    }
    root.innerHTML = buildLineChartSvg(points, '#1a63a8', value => formatter.format(value), filterState.range, 'คน');
    const svg = root.querySelector('svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'แนวโน้มผู้ติดตาม Instagram ในช่วงที่เลือก ' + points.length + ' จุดข้อมูล');
    svg.querySelectorAll('.chart-dot').forEach(dot => {
      dot.dataset.value += ' คน';
      const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = dot.dataset.label + ' · ' + dot.dataset.value + (dot.dataset.comparison ? '\n' + dot.dataset.comparison : '');
      dot.appendChild(title);
    });
    attachChartTooltip(root, document.getElementById('followerTooltip'));
  }

  function loadSeedHistory() {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => finish(new Error('โหลดประวัติเดิมหมดเวลา')), 15000);
      script.src = 'followers-history.js?v=' + Date.now();
      script.onload = () => {
        const data = window.SNT_FOLLOWER_HISTORY;
        if (!data || data.username !== 'seek.n.tique' || !Array.isArray(data.observations)) {
          finish(new Error('รูปแบบประวัติเดิมไม่ถูกต้อง'));
          return;
        }
        seedRows = mergeFollowerHistory(data.observations, []);
        finish();
      };
      script.onerror = () => finish(new Error('โหลดประวัติเดิมไม่ได้'));
      function finish(error) {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        script.remove();
        if (error) reject(error); else resolve();
      }
      document.head.appendChild(script);
    });
  }

  async function loadHistory() {
    if (loading || saving) return;
    loading = true;
    historyReady = false;
    updateControls();
    updateReminder();
    let seedError = false;
    try {
      await loadSeedHistory().catch(() => { seedError = true; });
      const data = await callWriteApi('getFollowerHistory', {});
      if (!data || !Array.isArray(data.observations)) throw new Error('รูปแบบประวัติไม่ถูกต้อง');
      manualRows = mergeFollowerHistory([], data.observations);
      historyReady = true;
      rows = mergeFollowerHistory(seedRows, manualRows);
      render();
      note.textContent = seedError ? 'โหลดข้อมูลที่กรอกเองแล้ว แต่โหลดประวัติเดิมไม่ได้ กรุณาลองโหลดอีกครั้ง' : '';
    } catch (error) {
      rows = mergeFollowerHistory(seedRows, manualRows);
      render();
      note.textContent = 'ยังเชื่อมต่อประวัติที่กรอกเองไม่ได้ ข้อมูลที่เห็นอาจไม่ใช่ล่าสุด — กรุณาอัปเดต Apps Script ให้รองรับผู้ติดตาม แล้วกดโหลดข้อมูลล่าสุด';
    } finally {
      loading = false;
      updateControls();
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || loading || !historyReady) return;
    const raw = input.value.trim();
    const count = Number(raw);
    if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 1 || count > 1000000000) {
      showSaveStatus('กรุณากรอกยอดทั้งหมดเป็นจำนวนเต็มตั้งแต่ 1 ถึง 1,000,000,000', true);
      return;
    }
    saving = true;
    updateControls();
    showSaveStatus('');
    try {
      const data = await callWriteApi('saveFollowerCount', { count });
      if (!data || !Array.isArray(data.observations) || data.count !== count ||
          !data.observations.some(row => row.date === data.savedDate && row.count === count && row.source === 'manual')) {
        throw new Error('ยังยืนยันผลบันทึกไม่ได้ กรุณาโหลดข้อมูลล่าสุดเพื่อตรวจสอบก่อนลองอีกครั้ง');
      }
      manualRows = mergeFollowerHistory([], data.observations);
      rows = mergeFollowerHistory(seedRows, manualRows);
      render();
      input.value = '';
      showSaveStatus('บันทึก ' + formatter.format(count) + ' คน ลง Google Sheet แล้ว');
    } catch (error) {
      showSaveStatus('บันทึกไม่สำเร็จ: ' + error.message, true);
    } finally {
      saving = false;
      updateControls();
    }
  });
  // The dashboard owns one filter for every line chart. Subscribe after the
  // controls and renderer are ready, and retain it across loads and saves.
  if (chartFilter) chartFilter.subscribe(state => {
    filterState = state;
    render();
  });
  refresh.addEventListener('click', loadHistory);
  // Re-check the week even when the dashboard stays open across Monday midnight.
  setInterval(updateReminder, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadHistory();
  });
  loadHistory();
})();
