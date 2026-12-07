/* seek n tique — live sales dashboard
 * Reads directly from a public Google Sheet in the browser (no server needed).
 * Sheet must be shared as "Anyone with the link can view".
 */

const STATUS_DEFS = [
  { key: 'none',     label: 'ยังไม่ได้ลงขาย', color: 'var(--status-none)' },
  { key: 'listed',   label: 'ลงขายแล้ว',      color: 'var(--status-listed)' },
  { key: 'partial',  label: 'ขายได้บางส่วน',  color: 'var(--status-partial)' },
  { key: 'reserved', label: 'ติดจอง',         color: 'var(--status-reserved)' },
  { key: 'soldout',  label: 'ขายหมดแล้ว',     color: 'var(--status-soldout)' },
  { key: 'shipped',  label: 'ส่งแล้ว',        color: 'var(--status-shipped)' },
];
const STATUS_COLOR_HEX = {
  none: '#97a2ad', shipped: '#1f9d63', listed: '#1a63a8', partial: '#eab308',
  reserved: '#f97316', soldout: '#8b5cf6'
};
const LABEL_TO_KEY = {};
STATUS_DEFS.forEach(s => LABEL_TO_KEY[s.label] = s.key);
// Overview-only category: never offer gifts as a product's editable status.
const OVERVIEW_STATUS_DEFS = [...STATUS_DEFS, { key: 'gift', label: 'ของแถม', color: '#df7297' }];
STATUS_COLOR_HEX.gift = '#df7297';
let overviewProducts = null;

function renderInventoryOverview() {
  if (!overviewProducts) return;
  const drafts = window.SNTDrafts?.getCount?.();
  const gifts = window.SNTGifts?.getCount?.();
  const counts = { ...overviewProducts.counts };
  counts.none += drafts ?? 0;
  counts.gift = gifts ?? 0;
  const total = overviewProducts.total + (drafts ?? 0) + (gifts ?? 0);
  const pending = [];
  if (drafts == null) pending.push('Draft');
  if (gifts == null) pending.push('Free Gift');
  renderStatusGrid(counts, total);
  renderDonut(counts, total);
  document.getElementById('totalItemsTag').textContent = `รวม ${total} รายการ` +
    (pending.length ? ` · ยังไม่รวม ${pending.join(' / ')} (ยังยืนยันข้อมูลไม่ได้)` : '') +
    (overviewProducts.other ? ` · พบสถานะอื่น ${overviewProducts.other} รายการ` : '');
}

const DEFAULTS = {
  sheetId: '1uWbyx7ojEQ5iZpY6XSlk2xFiAko5bdVcsjjyMg4_OJg',
  sheetName: '',
  statusCol: 'auto',
  interval: 1800,
  webAppUrl: 'https://script.google.com/macros/s/AKfycbzPilMpuyx3ubwjo7LnOwKNhRv6JArBkpJLJPWtYxh_nkGhGINTs-SXL90aiT_XJ2yZ/exec',
};

// NOTE: browser storage (localStorage/sessionStorage) is not available inside
// the Claude artifact sandbox, so settings only persist for the current
// session (in memory) rather than across reloads.
function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem('sntDashboardConfig') || '{}');
    return { ...DEFAULTS, ...saved };
  } catch (e) { return { ...DEFAULTS }; }
}
function saveConfig(cfg) {
  localStorage.setItem('sntDashboardConfig', JSON.stringify(cfg));
}

let config = loadConfig();
let pollTimer = null;
let lastRows = null;   // full row data from the most recent successful fetch
let lastHeaders = [];  // header labels taken from sheet row 1
let dataLoadSequence = 0;
let latestFinanceObservedAt = 0;
let draftFinanceRevision = 0;

// The API reads product totals and active drafts under the same lock as transfers.
// Never mix a cached T2/V2 response with a draft list from another instant.
function applyDraftFinance(finance) {
  if (!finance || !['revenue', 'expense', 'profit', 'draftCost'].every(key => Number.isFinite(finance[key]))) {
    throw new Error('ยอดรวมต้นทุนยังไม่พร้อม กรุณาตรวจสูตร T2/U2/V2 และ Apps Script');
  }
  const observedAt = Date.parse(finance.observedAt);
  if (!Number.isFinite(observedAt)) throw new Error('ไม่พบเวลาที่อ่านยอดรวมต้นทุน');
  if (observedAt < latestFinanceObservedAt) return;
  latestFinanceObservedAt = observedAt;
  draftFinanceRevision += 1;
  document.getElementById('revenueVal').textContent = fmtChartMoney(finance.revenue);
  document.getElementById('expenseVal').textContent = fmtChartMoney(finance.expense);
  document.getElementById('profitVal').textContent = fmtChartMoney(finance.profit);
  if (typeof window !== 'undefined' && window.SNTHouse) window.SNTHouse.setProfit(finance.profit);
  const note = document.getElementById('draftFinanceStatus');
  note.textContent = `รวมต้นทุนแบบร่าง ${fmtChartMoney(finance.draftCost)} ในรายจ่ายและกำไรแล้ว`;
  note.classList.remove('is-error');
}

function showDraftFinanceError(err, observedAt) {
  const failedAt = Date.parse(observedAt);
  // A failed older read must not erase newer confirmed store totals.
  if (Number.isFinite(failedAt)) {
    if (failedAt < latestFinanceObservedAt) return;
    latestFinanceObservedAt = failedAt;
    draftFinanceRevision += 1;
  }
  ['revenueVal', 'expenseVal', 'profitVal'].forEach(id => { document.getElementById(id).textContent = '–'; });
  if (typeof window !== 'undefined' && window.SNTHouse) window.SNTHouse.setProfit(null);
  const note = document.getElementById('draftFinanceStatus');
  note.textContent = 'ยังยืนยันยอดรวมร้านไม่ได้: ' + err.message;
  note.classList.add('is-error');
}

// ---------- helpers ----------
function colToIndex(letter) {
  letter = letter.trim().toUpperCase();
  let idx = 0;
  for (let i = 0; i < letter.length; i++) idx = idx * 26 + (letter.charCodeAt(i) - 64);
  return idx - 1; // 0-based
}
function indexToCol(idx) {
  let n = idx + 1, s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function fmtMoney(n) {
  if (n === null || n === undefined || isNaN(n)) return '–';
  return '฿' + Number(n).toLocaleString('th-TH', { maximumFractionDigits: 0 });
}
function cellNumber(cell) {
  if (!cell) return null;
  if (typeof cell.v === 'number') return cell.v;
  if (typeof cell.v === 'string') {
    const n = parseFloat(cell.v.replace(/[^0-9.-]/g, ''));
    return isNaN(n) ? null : n;
  }
  if (cell.f) {
    const n = parseFloat(String(cell.f).replace(/[^0-9.-]/g, ''));
    return isNaN(n) ? null : n;
  }
  return null;
}
function cellText(cell) {
  if (!cell) return '';
  if (typeof cell.v === 'string') return cell.v.trim();
  if (cell.f) return String(cell.f).trim();
  return '';
}

function parseGviz(text) {
  const start = text.indexOf('(');
  const end = text.lastIndexOf(')');
  const json = JSON.parse(text.substring(start + 1, end));
  return json.table;
}

function buildUrl(cfg) {
  const base = `https://docs.google.com/spreadsheets/d/${cfg.sheetId}/gviz/tq?tqx=out:json&headers=0`;
  const sheetParam = cfg.sheetName ? `&sheet=${encodeURIComponent(cfg.sheetName)}` : '';
  return base + sheetParam + '&_=' + Date.now();
}

// ---------- product row filter ----------
// Only rows that have data in column E count as real products.
const PRODUCT_COL = colToIndex('E');
function rowHasProduct(row) {
  const cell = row.c && row.c[PRODUCT_COL];
  return cellText(cell) !== '';
}

// ---------- status column detection ----------
let cachedAutoStatusCol = null; // computed once on first load, reused on every later poll

function detectStatusColumn(rows) {
  const knownLabels = Object.keys(LABEL_TO_KEY);
  let bestCol = -1, bestCount = -1;
  const maxCols = rows.reduce((m, r) => Math.max(m, r.c ? r.c.length : 0), 0);
  const productRows = rows.filter(rowHasProduct);
  for (let col = 0; col < maxCols; col++) {
    let count = 0;
    for (const row of productRows) {
      const cell = row.c && row.c[col];
      const text = cellText(cell);
      if (knownLabels.includes(text)) count++;
    }
    if (count > bestCount) { bestCount = count; bestCol = col; }
  }
  return bestCount > 0 ? bestCol : -1;
}

function tallyStatuses(rows, colIdx) {
  const counts = { none: 0, shipped: 0, listed: 0, partial: 0, reserved: 0, soldout: 0 };
  let other = 0, total = 0;
  for (const row of rows) {
    if (!rowHasProduct(row)) continue; // skip rows with no product in column D
    const cell = row.c && row.c[colIdx];
    const text = cellText(cell);
    if (!text) continue;
    const key = LABEL_TO_KEY[text];
    if (key) { counts[key]++; total++; }
    else { other++; }
  }
  return { counts, other, total };
}

// ---------- rendering ----------
function renderStatusGrid(counts, total) {
  const grid = document.getElementById('statusGrid');
  grid.innerHTML = '';
  if (total === 0) {
    grid.innerHTML = '<p class="empty">ไม่พบข้อมูลสถานะสินค้าในชีต</p>';
    return;
  }
  OVERVIEW_STATUS_DEFS.forEach(def => {
    const n = counts[def.key] || 0;
    const pct = total ? Math.round((n / total) * 100) : 0;
    const card = document.createElement('div');
    card.className = 'status-card';
    card.innerHTML = `
      <div>
        <p><span class="dot" style="background:${def.color}"></span>${def.label}</p>
        <strong style="color:${def.color}">${n}</strong>
      </div>
      <span class="status-share">${pct}% ของทั้งหมด</span>
      <div class="bar"><i style="width:${pct}%;background:${def.color}"></i></div>
    `;
    grid.appendChild(card);
  });
}

function renderDonut(counts, total) {
  const chart = document.getElementById('donutChart');
  const totalEl = document.getElementById('donutTotal');
  const legend = document.getElementById('legendArea');
  totalEl.textContent = total;
  legend.innerHTML = '';

  if (total === 0) {
    chart.style.setProperty('--conic', '#e9eef1');
    legend.innerHTML = '<p class="empty" style="padding:0">ไม่มีข้อมูล</p>';
    return;
  }

  let acc = 0;
  const stops = [];
  OVERVIEW_STATUS_DEFS.forEach(def => {
    const n = counts[def.key] || 0;
    if (n <= 0) return;
    const start = (acc / total) * 360;
    acc += n;
    const end = (acc / total) * 360;
    stops.push(`${STATUS_COLOR_HEX[def.key]} ${start.toFixed(2)}deg ${end.toFixed(2)}deg`);
  });
  chart.style.background = `conic-gradient(${stops.join(', ')})`;

  OVERVIEW_STATUS_DEFS.forEach(def => {
    const n = counts[def.key] || 0;
    const pct = total ? Math.round((n / total) * 100) : 0;
    const row = document.createElement('div');
    row.className = 'legend-row';
    row.innerHTML = `
      <span class="lg-left"><span class="dot" style="background:${STATUS_COLOR_HEX[def.key]}"></span>${def.label}</span>
      <span class="lg-val">${n} · ${pct}%</span>
    `;
    legend.appendChild(row);
  });
}

function setStatus(mode, text) {
  const line = document.getElementById('statusLine');
  const label = document.getElementById('statusText');
  line.className = 'status ' + (mode || '');
  label.textContent = text;
}

function showError(msg) {
  const area = document.getElementById('errorArea');
  area.innerHTML = `<div class="error-box"><p style="margin:0;font:700 16px 'DM Sans',sans-serif;color:var(--ink)">โหลดข้อมูลไม่สำเร็จ</p><p>${msg}</p></div>`;
}
function clearError() {
  document.getElementById('errorArea').innerHTML = '';
}

// ---------- search by No. (column A) ----------
const COLUMN_LABEL_OVERRIDES = {
  A: 'No.',
  E: 'ต้นทุนของ',
  F: 'ราคาขาย',
  G: 'กำไร (%)',
  H: 'ขายแล้ว',
  I: 'ค่าส่งจากลูกค้า',
  J: 'ค่าส่งจริง',
  K: 'หมายเหตุ',
  L: 'กำไรของ',
  O: 'สถานะ',
  P: 'Image',
};
const IMAGE_COL = colToIndex('P');
const DETAIL_COL = colToIndex('C'); // detail/description column - shown wider
const PRICE_COL = colToIndex('F'); // ราคาขาย - green highlight
const PROFIT_PERCENT_COL = colToIndex('G'); // display cost-based return from E and H
const STATUS_DISPLAY_COL = colToIndex('O'); // สถานะ - colored like the donut chart
// Only these columns are shown in the search result, in this exact order.
const DISPLAY_COLS = ['A', 'P', 'C', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'O'].map(colToIndex);

function headerLabel(colIdx) {
  const letter = indexToCol(colIdx);
  if (COLUMN_LABEL_OVERRIDES[letter]) return COLUMN_LABEL_OVERRIDES[letter];
  const raw = lastHeaders[colIdx];
  return raw && raw.trim() ? raw.trim() : `คอลัมน์ ${letter}`;
}

function getProductProfitPercent(row) {
  const cost = getProductSortValue(row, colToIndex('E'));
  const sold = getProductSortValue(row, colToIndex('H'));
  if (cost === null || sold === null || cost <= 0 || sold <= 0) return null;
  const percent = (sold - cost) / cost * 100;
  return Number.isFinite(percent) ? percent : null;
}

function formatProductProfitPercent(row) {
  const percent = getProductProfitPercent(row);
  if (percent === null) return '—';
  // Show break-even as 0%, including values that round to zero.
  return (Math.abs(percent) < 0.005 ? 0 : percent).toLocaleString('th-TH', { maximumFractionDigits: 2 }) + '%';
}

function getProductDisplayText(row, columnIndex) {
  // Derived for display only: keep the sheet's G value and all baht totals intact.
  if (columnIndex === DETAIL_COL) return cellText(row.c && row.c[columnIndex]).replaceAll('(ราคายังไม่รวมค่าจัดส่ง)', '🚀 ค่าส่งเหมาจ่าย 50 บ.');
  return columnIndex === PROFIT_PERCENT_COL ? formatProductProfitPercent(row) : cellText(row.c && row.c[columnIndex]);
}

function looksLikeImageUrl(text) {
  return /^https?:\/\/\S+/i.test(text);
}
// Google Drive "share" links (view/open) don't work as an <img src> directly —
// convert them to Drive's thumbnail endpoint, which does.
function resolveImageUrl(url) {
  if (/drive\.google\.com/i.test(url)) {
    const m = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (m && m[1]) return `https://drive.google.com/thumbnail?id=${m[1]}&sz=w1000`;
  }
  return url;
}
function handleImgError(imgEl) {
  const fallback = document.createElement('strong');
  fallback.textContent = '-';
  imgEl.replaceWith(fallback);
}

let detailCopyTexts = []; // reset before each render batch; index referenced by copy buttons

// ---------- click-and-drag horizontal scrolling ----------
// Lets desktop users click-drag wide tables/cards sideways instead of needing a scrollbar,
// similar to a touch swipe. Skips drag-start on interactive elements (buttons/inputs/etc.)
// so clicks there still work normally.
function makeDragScrollable(el) {
  if (!el || el.dataset.dragScrollAttached) return;
  el.dataset.dragScrollAttached = '1';
  let isDown = false, startX = 0, scrollStart = 0, moved = false;

  el.addEventListener('mousedown', (e) => {
    if (e.target.closest('button, input, select, textarea, a, img')) return;
    isDown = true;
    moved = false;
    el.classList.add('drag-scrolling');
    startX = e.pageX;
    scrollStart = el.scrollLeft;
  });
  window.addEventListener('mouseup', () => { isDown = false; el.classList.remove('drag-scrolling'); });
  window.addEventListener('mousemove', (e) => {
    if (!isDown) return;
    e.preventDefault();
    if (Math.abs(e.pageX - startX) > 3) moved = true;
    el.scrollLeft = scrollStart - (e.pageX - startX);
  });
  // suppress the click that follows a real drag so it doesn't accidentally
  // trigger row expand/collapse right after dragging
  el.addEventListener('click', (e) => { if (moved) { e.stopPropagation(); moved = false; } }, true);
}

function attachDragScrollAll(root) {
  (root || document).querySelectorAll('.search-fields, .product-table-wrap').forEach(makeDragScrollable);
}

// Expanded product rows (colspan across the whole table) need an explicit pixel
// width set via JS — some mobile browsers (notably iPad Safari) miscalculate the
// intrinsic width of flex content inside a table cell and refuse to let it scroll
// on its own, so we pin it to the wrapper's actual rendered width instead.
function fixExpandedRowWidths() {
  const wrap = document.querySelector('.product-table-wrap');
  if (!wrap) return;
  const w = wrap.clientWidth;
  if (!w) return;
  document.querySelectorAll('.product-row-expanded td').forEach(td => {
    td.style.width = w + 'px';
    td.style.maxWidth = w + 'px';
  });
}
window.addEventListener('resize', fixExpandedRowWidths);

function registerDetailCopyText(text) {
  detailCopyTexts.push(text || '');
  return detailCopyTexts.length - 1;
}

function copyDetailText(idx, btn) {
  navigator.clipboard.writeText(detailCopyTexts[idx] || '').then(() => {
    const original = btn.textContent;
    btn.textContent = '✓';
    setTimeout(() => { btn.textContent = original; }, 1000);
  });
}

// ---------- quick inline status change (table row + search card) ----------
function buildQuickStatusSelect(noVal, currentStatus) {
  const key = LABEL_TO_KEY[currentStatus];
  const bg = key ? STATUS_COLOR_HEX[key] : '#97a2ad';
  const options = STATUS_DEFS.map(def =>
    `<option value="${def.label}" ${def.label === currentStatus ? 'selected' : ''}>${def.label}</option>`
  ).join('');
  const noKey = escapeHtml(noVal);
  const statusKey = escapeHtml(currentStatus || '');
  return `<select class="quick-status-select" style="background:${bg}" data-original-value="${statusKey}"
    onclick="event.stopPropagation()"
    onchange="event.stopPropagation(); quickUpdateStatus('${noKey}', this.value, this)">${options}</select>`;
}

async function quickUpdateStatus(noVal, newStatus, selectEl) {
  const original = selectEl.dataset.originalValue;
  const key = LABEL_TO_KEY[newStatus];
  selectEl.style.background = key ? STATUS_COLOR_HEX[key] : '#97a2ad';
  selectEl.disabled = true;
  try {
    await callWriteApi('updateProduct', { no: noVal, fields: { O: newStatus } });
    await loadData(); // re-renders everything with the fresh status + updated counts/donut
  } catch (err) {
    alert('เปลี่ยนสถานะไม่สำเร็จ: ' + err.message);
    selectEl.value = original;
    const origKey = LABEL_TO_KEY[original];
    selectEl.style.background = origKey ? STATUS_COLOR_HEX[origKey] : '#97a2ad';
    selectEl.disabled = false;
  }
}

function renderSearchResult(row) {
  const noVal = cellText(row.c && row.c[0]) || '-';
  let fields = '';

  getVisibleCols().forEach(i => {
    const rawText = getProductDisplayText(row, i);
    const text = rawText || '-';

    if (i === IMAGE_COL) {
      if (looksLikeImageUrl(rawText)) {
        fields += `<div class="search-field image-field"><p>${headerLabel(i)}</p><img src="${resolveImageUrl(rawText)}" alt="รูปสินค้า No. ${noVal}" loading="lazy" onerror="handleImgError(this)"></div>`;
      } else {
        fields += `<div class="search-field image-field"><p>${headerLabel(i)}</p><strong>-</strong></div>`;
      }
    } else if (i === DETAIL_COL) {
      const copyIdx = registerDetailCopyText(rawText);
      fields += `<div class="search-field detail-field">
        <div class="detail-field-head"><p>${headerLabel(i)}</p><button class="detail-copy-btn" onclick="event.stopPropagation(); copyDetailText(${copyIdx}, this)" title="คัดลอก">⧉</button></div>
        <strong>${text}</strong>
      </div>`;
    } else if (i === PRICE_COL) {
      fields += `<div class="search-field price-field"><p>${headerLabel(i)}</p><strong>${text}</strong></div>`;
    } else if (i === STATUS_DISPLAY_COL) {
      fields += `<div class="search-field"><p>${headerLabel(i)}</p>${buildQuickStatusSelect(noVal, rawText)}</div>`;
    } else {
      fields += `<div class="search-field"><p>${headerLabel(i)}</p><strong>${text}</strong></div>`;
    }
  });

  return `
    <div class="search-result-card">
      <div class="search-result-head">
        <strong>No. ${noVal}</strong>
        <button class="btn-edit" onclick="event.stopPropagation(); openEditProductModal('${escapeHtml(noVal)}')">แก้ไข</button>
      </div>
      <div class="search-fields">${fields}</div>
    </div>
  `;
}

function findRowByNo(val) {
  return lastRows.find((row, idx) => {
    if (idx === 0) return false; // skip header row
    const cellVal = cellText(row.c && row.c[0]);
    return cellVal !== '' && (cellVal === val || Number(cellVal) === Number(val));
  });
}

const MAX_SEARCH_ITEMS = 5;

function doSearch() {
  const box = document.getElementById('searchResult');
  const raw = document.getElementById('searchInput').value.trim();
  updateSearchClearBtn();
  if (!raw) { box.innerHTML = ''; return; }
  if (!lastRows) {
    box.innerHTML = '<p class="search-empty">ยังไม่มีข้อมูล กรุณารอให้โหลดข้อมูลก่อน</p>';
    return;
  }
  detailCopyTexts = [];

  let tokens = raw.split(',').map(s => s.trim()).filter(Boolean);
  let notice = '';
  if (tokens.length > MAX_SEARCH_ITEMS) {
    notice = `<p class="search-empty">ค้นหาได้สูงสุด ${MAX_SEARCH_ITEMS} รายการต่อครั้ง แสดงเฉพาะ: ${tokens.slice(0, MAX_SEARCH_ITEMS).join(', ')}</p>`;
    tokens = tokens.slice(0, MAX_SEARCH_ITEMS);
  }

  let html = '';
  const notFound = [];
  tokens.forEach(val => {
    const match = findRowByNo(val);
    if (match) html += renderSearchResult(match);
    else notFound.push(val);
  });

  if (notFound.length) {
    html += `<p class="search-empty">ไม่พบข้อมูล No. ${notFound.map(v => `"${v}"`).join(', ')}</p>`;
  }
  box.innerHTML = notice + html;
  attachDragScrollAll(box);
}

// ---------- product table (all products, filterable + paginated) ----------
const PRODUCT_PAGE_SIZE = 10;
let productPage = 1;
let productStatusFilterVal = 'all';
const PRODUCT_SORT_COLS = ['E', 'F', 'L', 'G', 'H'];
let productSortFieldVal = 'none';
let productSortDirectionVal = 'desc';
let hideSensitiveData = true; // default: sensitive columns hidden

// columns considered "sensitive" — hidden from the table when the toggle is checked
const SENSITIVE_COLS = ['E', 'G', 'H', 'I', 'J', 'K', 'L'].map(colToIndex);

function getVisibleCols() {
  return hideSensitiveData ? DISPLAY_COLS.filter(i => !SENSITIVE_COLS.includes(i)) : DISPLAY_COLS;
}

function populateStatusFilterOptions() {
  const sel = document.getElementById('productStatusFilter');
  if (sel.dataset.populated) return;
  STATUS_DEFS.forEach(def => {
    const opt = document.createElement('option');
    opt.value = def.label;
    opt.textContent = def.label;
    sel.appendChild(opt);
  });
  sel.dataset.populated = '1';
  sel.addEventListener('change', () => {
    productStatusFilterVal = sel.value;
    productPage = 1;
    renderProductTable();
  });

  const hideBox = document.getElementById('hideSensitiveCheckbox');
  hideBox.checked = hideSensitiveData;
  hideBox.addEventListener('change', () => {
    hideSensitiveData = hideBox.checked;
    renderProductTable();
    doSearch();
  });
}

function getAllProductRows() {
  if (!lastRows) return [];
  return lastRows.filter((row, idx) => idx > 0 && rowHasProduct(row));
}

function populateProductSortControls() {
  const field = document.getElementById('productSortField');
  const direction = document.getElementById('productSortDirection');
  const reset = document.getElementById('productSortReset');
  const apply = document.getElementById('productSortApply');
  const menu = document.getElementById('productSortMenu');
  const toggle = document.getElementById('productSortToggle');
  const active = productSortFieldVal !== 'none';
  const sortLabels = { E: 'ต้นทุนของ', F: 'ราคาขาย', L: 'กำไรของ', G: 'กำไร (%)', H: 'ขายแล้ว' };
  const description = active ? 'เรียงสินค้า: ' + sortLabels[productSortFieldVal] + ' ' + (productSortDirectionVal === 'asc' ? 'น้อยไปมาก' : 'มากไปน้อย') : 'เรียงสินค้า';
  menu.dataset.active = String(active);
  toggle.title = description;
  toggle.setAttribute('aria-label', description);
  // Keep pending choices through refreshes; only the Apply button changes the table.
  if (field.dataset.bound) return;
  field.dataset.bound = '1';
  field.value = productSortFieldVal;
  direction.value = productSortDirectionVal;
  const updatePendingControls = () => {
    direction.disabled = field.value === 'none';
    reset.disabled = field.value === 'none';
  };
  updatePendingControls();
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) {
      menu.open = false;
      event.preventDefault();
      toggle.focus();
    }
  });
  document.addEventListener('click', event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  field.addEventListener('change', () => {
    field.value = PRODUCT_SORT_COLS.includes(field.value) ? field.value : 'none';
    updatePendingControls();
  });
  reset.addEventListener('click', () => {
    field.value = 'none';
    direction.value = 'desc';
    updatePendingControls();
  });
  apply.addEventListener('click', () => {
    productSortFieldVal = PRODUCT_SORT_COLS.includes(field.value) ? field.value : 'none';
    productSortDirectionVal = direction.value === 'asc' ? 'asc' : 'desc';
    field.value = productSortFieldVal;
    direction.value = productSortDirectionVal;
    updatePendingControls();
    productPage = 1;
    renderProductTable();
    menu.open = false;
    toggle.focus();
  });
}

function getProductSortValue(row, columnIndex) {
  const cell = row.c && row.c[columnIndex];
  if (!cell) return null;
  if (typeof cell.v === 'number') return Number.isFinite(cell.v) ? cell.v : null;
  const text = typeof cell.v === 'string' ? cell.v : cell.v == null && typeof cell.f === 'string' ? cell.f : '';
  let amount = text.trim().replace(/−/g, '-').replace(/บาท|฿|,|\s/g, '');
  if (/^\(.*\)$/.test(amount)) amount = '-' + amount.slice(1, -1);
  // Missing values and spreadsheet errors must not become zero.
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(amount)) return null;
  const value = Number(amount);
  return Number.isFinite(value) ? value : null;
}

function getFilteredProductRows() {
  let rows = getAllProductRows();
  if (productStatusFilterVal !== 'all') {
    rows = rows.filter(row => cellText(row.c && row.c[STATUS_DISPLAY_COL]) === productStatusFilterVal);
  }
  if (!PRODUCT_SORT_COLS.includes(productSortFieldVal)) return rows;
  const column = colToIndex(productSortFieldVal);
  const direction = productSortDirectionVal === 'asc' ? 1 : -1;
  // Sort all matching products before pagination, never mutate the sheet-order array.
  return rows.map((row, index) => ({
    row, index,
    // Percentage sorting uses the unrounded E/H calculation, never the old sheet G.
    value: column === PROFIT_PERCENT_COL ? getProductProfitPercent(row) : getProductSortValue(row, column),
  }))
    .sort((a, b) => {
      if (a.value === null && b.value !== null) return 1;
      if (a.value !== null && b.value === null) return -1;
      if (a.value === b.value) return a.index - b.index;
      return (a.value - b.value) * direction;
    }).map(item => item.row);
}

function renderProductTableHead() {
  const thead = document.getElementById('productTableHead');
  const sortColumn = PRODUCT_SORT_COLS.includes(productSortFieldVal) ? colToIndex(productSortFieldVal) : -1;
  thead.innerHTML = '<tr>' + getVisibleCols().map(i => `<th scope="col"${i === sortColumn ? ' aria-sort="' + (productSortDirectionVal === 'asc' ? 'ascending' : 'descending') + '"' : ''}>${headerLabel(i)}</th>`).join('') + '</tr>';
}

let expandedProductRows = new Set(); // set of No. values currently expanded

function toggleProductRow(noVal) {
  if (expandedProductRows.has(noVal)) expandedProductRows.delete(noVal);
  else expandedProductRows.add(noVal);
  renderProductTable();
}

function renderProductTableRow(row) {
  const noVal = cellText(row.c && row.c[0]) || '-';
  const visibleCols = getVisibleCols();
  const noKey = escapeHtml(noVal);

  if (expandedProductRows.has(noVal)) {
    // expanded: show only the full detail card in place of the summary row —
    // clicking anywhere on it (except its own buttons) collapses back to the table row
    return `<tr class="product-row-expanded" onclick="toggleProductRow('${noKey}')"><td colspan="${visibleCols.length}">${renderSearchResult(row)}</td></tr>`;
  }

  const cells = visibleCols.map(i => {
    const rawText = getProductDisplayText(row, i);
    const text = rawText || '-';
    if (i === IMAGE_COL) {
      return looksLikeImageUrl(rawText)
        ? `<td><img src="${resolveImageUrl(rawText)}" alt="รูปสินค้า No. ${noVal}" loading="lazy" onerror="handleImgError(this)"></td>`
        : `<td>-</td>`;
    }
    if (i === STATUS_DISPLAY_COL) {
      return `<td>${buildQuickStatusSelect(noVal, rawText)}</td>`;
    }
    if (i === DETAIL_COL) {
      return `<td><div class="detail-cell-truncate">${text}</div></td>`;
    }
    if (i === PRICE_COL) {
      return `<td class="price-cell-highlight">${text}</td>`;
    }
    return `<td>${text}</td>`;
  }).join('');

  return `<tr class="product-row" onclick="toggleProductRow('${noKey}')">${cells}</tr>`;
}

function buildPageNumbers(current, total) {
  const nums = [];
  const windowSize = 1;
  for (let p = 1; p <= total; p++) {
    if (p === 1 || p === total || (p >= current - windowSize && p <= current + windowSize)) {
      nums.push(p);
    } else if (nums[nums.length - 1] !== '...') {
      nums.push('...');
    }
  }
  return nums;
}

function renderPagination(total, page, totalPages) {
  const box = document.getElementById('productPagination');
  if (totalPages <= 1) { box.innerHTML = ''; return; }
  const numberBtns = buildPageNumbers(page, totalPages).map(p =>
    p === '...'
      ? `<span class="pagination-ellipsis">…</span>`
      : `<button class="ghost pagination-num ${p === page ? 'active' : ''}" onclick="changeProductPage(${p})">${p}</button>`
  ).join('');
  box.innerHTML = `
    <button class="ghost" ${page <= 1 ? 'disabled' : ''} onclick="changeProductPage(${page - 1})">ก่อนหน้า</button>
    <div class="pagination-nums">${numberBtns}</div>
    <button class="ghost" ${page >= totalPages ? 'disabled' : ''} onclick="changeProductPage(${page + 1})">ถัดไป</button>
    <span class="pagination-info">(${total} รายการ)</span>
    <div class="pagination-jump">
      <input type="number" id="pageJumpInput" min="1" max="${totalPages}" placeholder="เลขหน้า" onkeydown="if(event.key==='Enter')jumpToPage(${totalPages})">
      <button class="ghost" onclick="jumpToPage(${totalPages})">ไป</button>
    </div>
  `;
}

function jumpToPage(totalPages) {
  const input = document.getElementById('pageJumpInput');
  let p = parseInt(input.value, 10);
  if (!p || p < 1) p = 1;
  if (p > totalPages) p = totalPages;
  changeProductPage(p);
}

function changeProductPage(p) {
  productPage = p;
  renderProductTable();
}

function renderProductTable() {
  populateStatusFilterOptions();
  populateProductSortControls();
  renderProductTableHead();
  const tbody = document.getElementById('productTableBody');
  detailCopyTexts = [];

  if (!lastRows) {
    tbody.innerHTML = `<tr><td colspan="${getVisibleCols().length}">กำลังโหลดข้อมูล...</td></tr>`;
    document.getElementById('productPagination').innerHTML = '';
    return;
  }

  const filtered = getFilteredProductRows();
  const totalPages = Math.max(1, Math.ceil(filtered.length / PRODUCT_PAGE_SIZE));
  if (productPage > totalPages) productPage = totalPages;
  if (productPage < 1) productPage = 1;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="${getVisibleCols().length}">ไม่พบสินค้าตามเงื่อนไขที่เลือก</td></tr>`;
    document.getElementById('productPagination').innerHTML = '';
    return;
  }

  const start = (productPage - 1) * PRODUCT_PAGE_SIZE;
  const pageRows = filtered.slice(start, start + PRODUCT_PAGE_SIZE);
  tbody.innerHTML = pageRows.map(renderProductTableRow).join('');
  renderPagination(filtered.length, productPage, totalPages);
  attachDragScrollAll(tbody.closest('.panel'));
  fixExpandedRowWidths();
}


// ---------- main fetch ----------
async function loadData() {
  const sequence = ++dataLoadSequence;
  document.getElementById('refreshBtn').disabled = true;
  setStatus('', 'กำลังอัปเดต...');
  if (typeof window !== 'undefined' && window.SNTHouse) window.SNTHouse.refresh();
  // Start the lightweight count alongside products, before Draft/finance reads.
  if (window.SNTGifts) window.SNTGifts.refreshCount().catch(() => {});
  try {
    const res = await fetch(buildUrl(config), { cache: 'no-store' });
    if (!res.ok) throw new Error('เชื่อมต่อ Google Sheet ไม่สำเร็จ (HTTP ' + res.status + ')');
    const text = await res.text();
    if (sequence !== dataLoadSequence) return;
    const table = parseGviz(text);
    const rows = table.rows || [];
    lastRows = rows;
    lastHeaders = (rows[0] && rows[0].c) ? rows[0].c.map(c => cellText(c)) : [];

    // Status column: manual override, or auto-detect once and cache it
    // (re-scanning every column × every row on every 1-minute poll is wasted work
    // once the sheet's structure is known — it essentially never changes)
    let statusColIdx;
    if (config.statusCol && config.statusCol !== 'auto') {
      statusColIdx = colToIndex(config.statusCol);
    } else if (cachedAutoStatusCol !== null) {
      statusColIdx = cachedAutoStatusCol;
    } else {
      statusColIdx = detectStatusColumn(rows);
      cachedAutoStatusCol = statusColIdx;
    }

    let counts = { none: 0, shipped: 0, listed: 0, partial: 0, reserved: 0, soldout: 0 }, total = 0, other = 0;
    if (statusColIdx >= 0) {
      const r = tallyStatuses(rows, statusColIdx);
      counts = r.counts; total = r.total; other = r.other;
    }

    overviewProducts = { counts, total, other };
    renderInventoryOverview();
    renderProductTable();

    // keep an active search result live/up to date after each refresh
    if (document.getElementById('searchInput').value.trim()) doSearch();

    clearError();
    setStatus('live', 'เชื่อมต่อสำเร็จ');
    const now = new Date();
    document.getElementById('lastUpdated').textContent = 'อัปเดตล่าสุด ' + now.toLocaleTimeString('th-TH');
    const financeRevision = draftFinanceRevision;
    try {
      if (!window.SNTDrafts) throw new Error('กรุณาโหลดหน้าเว็บใหม่เพื่อใช้ระบบแบบร่าง');
      await window.SNTDrafts.refresh();
    } catch (err) {
      const failedRevision = Number.isFinite(err.financeRevision) ? err.financeRevision : financeRevision;
      if (sequence === dataLoadSequence && failedRevision === draftFinanceRevision) showDraftFinanceError(err);
    }
  } catch (err) {
    console.error(err);
    setStatus('error', 'เชื่อมต่อไม่สำเร็จ');
    showError((err && err.message ? err.message : 'ไม่ทราบสาเหตุ') +
      ' — ตรวจสอบว่าตั้งค่า Sheet เป็น "Anyone with the link can view" และ Sheet ID ถูกต้อง');
  } finally {
    document.getElementById('refreshBtn').disabled = false;
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  const ms = Math.max(5, Number(config.interval) || 1800) * 1000;
  pollTimer = setInterval(() => { loadData(); loadRevenueHistory(); refreshActiveGifts(); }, ms);
}

// ---------- settings modal ----------
function populateColumnOptions() {
  const sel = document.getElementById('cfgStatusCol');
  sel.innerHTML = '<option value="auto">ตรวจจับอัตโนมัติ</option>';
  for (let i = 0; i < 26; i++) {
    const letter = indexToCol(i);
    const opt = document.createElement('option');
    opt.value = letter;
    opt.textContent = `คอลัมน์ ${letter}`;
    sel.appendChild(opt);
  }
}
function openSettings() {
  document.getElementById('cfgSheetId').value = config.sheetId;
  document.getElementById('cfgSheetName').value = config.sheetName;
  document.getElementById('cfgStatusCol').value = config.statusCol;
  document.getElementById('cfgInterval').value = config.interval;
  document.getElementById('cfgWebAppUrl').value = config.webAppUrl;
  document.getElementById('settingsBackdrop').classList.add('open');
}
function closeSettings() {
  document.getElementById('settingsBackdrop').classList.remove('open');
}

// ---------- sidebar navigation ----------
function loadActiveView() {
  return localStorage.getItem('sntActiveView') || 'search';
}
function persistActiveView(view) {
  localStorage.setItem('sntActiveView', view);
}

function activateView(view) {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
}

function refreshActiveGifts() {
  if (!window.SNTGifts || !isAlreadyLoggedIn() || !document.getElementById('view-gifts').classList.contains('active')) return;
  window.SNTGifts.init();
  // The gifts page keeps its own actionable error; product loading stays independent.
  window.SNTGifts.refresh().catch(() => {});
}

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    activateView(btn.dataset.view);
    persistActiveView(btn.dataset.view);
    refreshActiveGifts();
    document.querySelector('.sidebar').classList.remove('open'); // close mobile dropdown after picking
  });
});
activateView(loadActiveView());

// ---------- sidebar collapse ----------
function loadSidebarCollapsed() {
  return localStorage.getItem('sntSidebarCollapsed') !== '0'; // default collapsed unless user expanded it before
}
function persistSidebarCollapsed(collapsed) {
  localStorage.setItem('sntSidebarCollapsed', collapsed ? '1' : '0');
}
if (loadSidebarCollapsed()) document.getElementById('sidebarEl').classList.add('collapsed');
document.getElementById('sidebarCollapseBtn').addEventListener('click', () => {
  const sidebarEl = document.getElementById('sidebarEl');
  sidebarEl.classList.toggle('collapsed');
  persistSidebarCollapsed(sidebarEl.classList.contains('collapsed'));
});

document.getElementById('hamburgerBtn').addEventListener('click', () => {
  document.querySelector('.sidebar').classList.toggle('open');
});
document.addEventListener('click', (e) => {
  const sidebar = document.querySelector('.sidebar');
  const hamburger = document.getElementById('hamburgerBtn');
  if (sidebar.classList.contains('open') && !sidebar.contains(e.target) && e.target !== hamburger) {
    sidebar.classList.remove('open');
  }
});

// ---------- calculate (price + shipping) ----------
const SHIPPING_BASE = 50;
const REMOTE_AREA_FEE = 50;
let lastCalcMessage = '';
let calcItems = []; // [{no, price, qty, status}]
let remoteAreaChecked = false;
let calcDiscountPercent = 0;

function formatCalcMoney(value) {
  return '฿' + Number(value).toLocaleString('th-TH', { maximumFractionDigits: 2 });
}

function setCalcDiscount(value) {
  const percent = Number(value);
  calcDiscountPercent = [0, 10, 15].includes(percent) ? percent : 0;
  renderCalcTotals();
}

// Price comes from the detail text in column C, formatted like "ราคา : 130"
function extractPriceFromDetail(text) {
  if (!text) return null;
  const match = text.match(/ราคา\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/);
  if (!match) return null;
  const num = parseFloat(match[1].replace(/,/g, ''));
  return isNaN(num) ? null : num;
}

function buildCustomerMessage(subtotal, shipping, total, remoteArea, discountPercent = 0, discount = 0) {
  const fmt = n => Number(n).toLocaleString('th-TH');
  const remoteNote = remoteArea ? ` + ค่าส่งเพิ่มสำหรับพื้นที่พิเศษ ${fmt(REMOTE_AREA_FEE)} บ.` : '';
  const discountNote = discountPercent ? ` - ส่วนลด ${discountPercent}% ${fmt(discount)} บ.` : '';
  return `รวมสินค้า ${fmt(subtotal)}${discountNote} + ค่าส่งเหมาจ่าย ${fmt(SHIPPING_BASE)} บ.${remoteNote}\n= ${fmt(total)} บาทค่ะ 🌟🌈✨️`;
}

function copyCalcMessage() {
  const btn = document.getElementById('calcCopyBtn');
  navigator.clipboard.writeText(lastCalcMessage).then(() => {
    const original = btn.textContent;
    btn.textContent = 'คัดลอกแล้ว ✓';
    setTimeout(() => { btn.textContent = original; }, 1500);
  }).catch(() => {
    btn.textContent = 'คัดลอกไม่สำเร็จ';
    setTimeout(() => { btn.textContent = 'คัดลอกข้อความ'; }, 1500);
  });
}

function updateCalcQty(index, value) {
  let qty = parseInt(value, 10);
  if (!qty || qty < 1) qty = 1;
  calcItems[index].qty = qty;
  document.getElementById(`calcLine${index}`).textContent = fmtMoney(calcItems[index].price * qty);
  renderCalcTotals();
}

function toggleRemoteArea(checked) {
  remoteAreaChecked = checked;
  renderCalcTotals();
}

function renderCalcTotals() {
  const totalsBox = document.getElementById('calcTotalsBox');
  if (!totalsBox || !calcItems.length) return;
  calcItems.forEach((item, index) => {
    const note = document.getElementById(`calcItemDiscount${index}`);
    if (!note) return;
    note.hidden = calcDiscountPercent === 0;
    const cents = Math.round(item.price * 100) * item.qty;
    const reduced = (cents - Math.round(cents * calcDiscountPercent / 100)) / 100;
    note.textContent = calcDiscountPercent
      ? `-${calcDiscountPercent}% = ${formatCalcMoney(reduced)}`
      : '';
  });

  const subtotalCents = calcItems.reduce((sum, item) => sum + Math.round(item.price * 100) * item.qty, 0);
  const subtotal = subtotalCents / 100;
  const discountCents = Math.round(subtotalCents * calcDiscountPercent / 100);
  const discount = discountCents / 100;
  const discountedSubtotal = (subtotalCents - discountCents) / 100;
  const remoteFee = remoteAreaChecked ? REMOTE_AREA_FEE : 0;
  const shipping = SHIPPING_BASE + remoteFee;
  const total = (subtotalCents - discountCents + shipping * 100) / 100;

  const remoteFeeLine = remoteAreaChecked
    ? `<div class="calc-row"><span>ค่าส่งพื้นที่ห่างไกลหรือพื้นที่ท่องเที่ยวพิเศษ</span><span>${fmtMoney(REMOTE_AREA_FEE)}</span></div>`
    : '';

  lastCalcMessage = buildCustomerMessage(subtotal, shipping, total, remoteAreaChecked, calcDiscountPercent, discount);

  totalsBox.innerHTML = `
    <div class="calc-row"><span>ราคาสินค้ารวม</span><span>${formatCalcMoney(subtotal)}</span></div>
    <label class="calc-row" for="calcDiscount">
      <span>ส่วนลดสินค้า</span>
      <select id="calcDiscount" onchange="setCalcDiscount(this.value)">
        ${[0, 10, 15].map(percent => `<option value="${percent}" ${calcDiscountPercent === percent ? 'selected' : ''}>${percent ? percent + '%' : 'ไม่ใช้ส่วนลด'}</option>`).join('')}
      </select>
    </label>
    ${calcDiscountPercent ? `<div class="calc-row calc-discount-row"><span>ส่วนลด ${calcDiscountPercent}%</span><span>−${formatCalcMoney(discount)}</span></div>
    <div class="calc-row"><span>ราคาสินค้าหลังส่วนลด</span><span>${formatCalcMoney(discountedSubtotal)}</span></div>` : ''}
    <div class="calc-row"><span>ค่าส่งเหมาจ่าย</span><span>${fmtMoney(SHIPPING_BASE)}</span></div>
    <label class="calc-checkbox-row">
      <input type="checkbox" ${remoteAreaChecked ? 'checked' : ''} onchange="toggleRemoteArea(this.checked)">
      พื้นที่ห่างไกลหรือพื้นที่ท่องเที่ยวพิเศษ (+${fmtMoney(REMOTE_AREA_FEE)})
    </label>
    ${remoteFeeLine}
    <div class="calc-divider"></div>
    <div class="calc-row calc-total"><span>รวมทั้งหมด</span><span>${formatCalcMoney(total)}</span></div>
  `;
  document.getElementById('calcMessageText').textContent = lastCalcMessage;
}

function doCalculate() {
  calcDiscountPercent = 0; // A new order must explicitly opt into a discount.
  const box = document.getElementById('calcResult');
  const raw = document.getElementById('calcInput').value.trim();
  if (!raw) { box.innerHTML = ''; calcItems = []; return; }
  if (!lastRows) {
    box.innerHTML = '<p class="search-empty">ยังไม่มีข้อมูล กรุณารอให้โหลดข้อมูลก่อน</p>';
    return;
  }

  remoteAreaChecked = false; // reset for a fresh calculation
  const tokens = raw.split(',').map(s => s.trim()).filter(Boolean);
  const found = [];
  const notFound = [];

  tokens.forEach(val => {
    const row = findRowByNo(val);
    if (!row) { notFound.push(val); return; }
    const detailText = cellText(row.c && row.c[DETAIL_COL]);
    const price = extractPriceFromDetail(detailText);
    if (price === null) { notFound.push(val); return; }
    const status = cellText(row.c && row.c[STATUS_DISPLAY_COL]);
    const imgRaw = cellText(row.c && row.c[IMAGE_COL]);
    const image = looksLikeImageUrl(imgRaw) ? resolveImageUrl(imgRaw) : '';
    found.push({ no: cellText(row.c && row.c[0]) || val, price, status, image });
  });

  if (!found.length) {
    box.innerHTML = `<p class="search-empty">ไม่พบราคาสินค้า (รูปแบบ "ราคา : ...") สำหรับ: ${tokens.map(v => `"${v}"`).join(', ')}</p>`;
    calcItems = [];
    return;
  }

  calcItems = found.map(item => ({ ...item, qty: 1 }));

  const itemRows = calcItems.map((item, i) => `
    <div class="calc-row calc-row-qty">
      <span class="calc-item-label">
        ${item.image ? `<img class="calc-item-thumb" src="${item.image}" alt="รูปสินค้า No. ${item.no}" onerror="this.remove()">` : ''}
        <span class="calc-item-description"><span class="calc-item-heading">No. ${item.no}</span>
          ${item.status ? `<small class="calc-item-status">${escapeHtml(item.status)}</small>` : ''}
          <small class="calc-item-discount" id="calcItemDiscount${i}" hidden></small>
        </span>
      </span>
      <span class="calc-qty-input-wrap">
        <input type="number" class="calc-qty-input" aria-label="จำนวนสินค้า" min="1" value="1" oninput="updateCalcQty(${i}, this.value)">
        = <span id="calcLine${i}">${fmtMoney(item.price)}</span>
      </span>
    </div>
  `).join('');

  const notFoundNote = notFound.length
    ? `<p class="search-empty">ไม่พบราคาสินค้า: ${notFound.map(v => `"${v}"`).join(', ')}</p>`
    : '';

  box.innerHTML = `
    <div class="search-result-card calc-card">
      <div class="search-result-head"><strong>สรุปการคำนวณ (${found.length} รายการ)</strong></div>
      <div class="calc-breakdown">
        ${itemRows}
        <div class="calc-divider"></div>
        <div id="calcTotalsBox"></div>
      </div>
    </div>
    ${notFoundNote}
    <div class="calc-message-box">
      <p class="calc-message-label">ข้อความแจ้งลูกค้า</p>
      <p class="calc-message-text" id="calcMessageText"></p>
      <button class="btn-yellow" id="calcCopyBtn" onclick="copyCalcMessage()">คัดลอกข้อความ</button>
    </div>
  `;

  renderCalcTotals();
}

document.getElementById('calcBtn').addEventListener('click', doCalculate);
document.getElementById('calcInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doCalculate(); });

document.getElementById('refreshBtn').addEventListener('click', () => { loadData(); loadRevenueHistory(); });
document.getElementById('settingsBtn').addEventListener('click', openSettings);
document.getElementById('searchBtn').addEventListener('click', doSearch);
document.getElementById('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch();
});
document.getElementById('searchInput').addEventListener('input', updateSearchClearBtn);
document.getElementById('searchClearBtn').addEventListener('click', clearSearch);
function updateSearchClearBtn() {
  const hasText = document.getElementById('searchInput').value.trim() !== '';
  document.getElementById('searchClearBtn').style.display = hasText ? '' : 'none';
}
function clearSearch() {
  document.getElementById('searchInput').value = '';
  document.getElementById('searchResult').innerHTML = '';
  updateSearchClearBtn();
  document.getElementById('searchInput').focus();
}
document.getElementById('settingsCancel').addEventListener('click', closeSettings);
document.getElementById('settingsBackdrop').addEventListener('click', (e) => {
  if (e.target.id === 'settingsBackdrop') closeSettings();
});
document.getElementById('settingsSave').addEventListener('click', () => {
  config = {
    sheetId: document.getElementById('cfgSheetId').value.trim() || DEFAULTS.sheetId,
    sheetName: document.getElementById('cfgSheetName').value.trim(),
    statusCol: document.getElementById('cfgStatusCol').value,
    interval: Number(document.getElementById('cfgInterval').value) || 1800,
    webAppUrl: document.getElementById('cfgWebAppUrl').value.trim(),
  };
  cachedAutoStatusCol = null; // sheet/column settings changed — re-detect once, fresh
  latestFinanceObservedAt = 0;
  overviewProducts = null;
  if (typeof window !== 'undefined' && window.SNTHouse) window.SNTHouse.resetForConfig();
  if (window.SNTDrafts) window.SNTDrafts.resetForConfig();
  if (window.SNTGifts) window.SNTGifts.resetForConfig();
  savedFinanceSnapshots = [];
  historyRows = [];
  historyLoadSequence += 1;
  saveConfig(config);
  closeSettings();
  refreshActiveGifts();
  loadData();
  loadRevenueHistory();
  startPolling();
});

// ---------- trend charts (revenue + profit + expense) ----------
let historyRows = []; // [{date, revenue, profit, expense}], sorted ascending
let historyLoadSequence = 0;
let savedFinanceSnapshots = []; // Actual saved observations; protects against the public feed's cache lag.
let trendRange = 'week';
let customRange = null; // { from: Date, to: Date } | null — overrides trendRange when set

function mergeFinanceHistory(rows) {
  const merged = new Map();
  [...rows, ...savedFinanceSnapshots].forEach(row => merged.set(row.date.getTime(), row));
  return [...merged.values()].sort((a, b) => a.date - b.date);
}

function addFinanceSnapshot(snapshot) {
  if (!snapshot) return;
  const date = new Date(snapshot.date);
  if (isNaN(date) || !['revenue', 'expense', 'profit'].every(key => Number.isFinite(snapshot[key]))) return;
  const row = { date, revenue: snapshot.revenue, expense: snapshot.expense, profit: snapshot.profit };
  savedFinanceSnapshots = savedFinanceSnapshots.filter(item => item.date.getTime() !== date.getTime());
  savedFinanceSnapshots.push(row);
  historyRows = mergeFinanceHistory(historyRows);
  renderTrendChart();
  renderProfitChart();
  renderExpenseChart();
}

function buildHistoryUrl(cfg) {
  const base = `https://docs.google.com/spreadsheets/d/${cfg.sheetId}/gviz/tq?tqx=out:json&headers=1&sheet=RevenueHistory`;
  return base + '&_=' + Date.now();
}

function parseGvizDate(cell) {
  // gviz encodes dates as v: "Date(y,m,d,h,mi,s)" or a formatted string in .f
  if (!cell) return null;
  if (typeof cell.v === 'string' && cell.v.startsWith('Date(')) {
    const parts = cell.v.replace('Date(', '').replace(')', '').split(',').map(Number);
    // Sheet calendar components are in Bangkok, not the viewer's device timezone.
    return new Date(Date.UTC(parts[0], parts[1], parts[2], parts[3] || 0, parts[4] || 0, parts[5] || 0) - 7 * 3600000);
  }
  if (cell.f) {
    const d = new Date(cell.f);
    if (!isNaN(d)) return d;
  }
  if (typeof cell.v === 'string') {
    const d = new Date(cell.v);
    if (!isNaN(d)) return d;
  }
  return null;
}

async function loadRevenueHistory() {
  const sequence = ++historyLoadSequence;
  const sourceKey = [config.sheetId, config.sheetName || '', config.webAppUrl || ''].join('\n');
  const isCurrent = () => sequence === historyLoadSequence &&
    sourceKey === [config.sheetId, config.sheetName || '', config.webAppUrl || ''].join('\n');
  try {
    const res = await fetch(buildHistoryUrl(config), { cache: 'no-store' });
    if (!res.ok) throw new Error('no history sheet');
    const text = await res.text();
    if (!isCurrent()) return;
    const table = parseGviz(text);
    const rows = table.rows || [];
    historyRows = mergeFinanceHistory(rows.map(r => {
      const date = parseGvizDate(r.c && r.c[0]);
      const revenue = cellNumber(r.c && r.c[1]);
      const profit = cellNumber(r.c && r.c[2]);
      const expense = cellNumber(r.c && r.c[3]);
      return date ? { date, revenue, profit, expense } : null;
    }).filter(Boolean));
    renderTrendChart();
    renderProfitChart();
    renderExpenseChart();
  } catch (err) {
    if (!isCurrent()) return;
    console.warn('revenue history not available yet:', err.message);
    if (savedFinanceSnapshots.length) {
      historyRows = mergeFinanceHistory(historyRows);
      renderTrendChart();
      renderProfitChart();
      renderExpenseChart();
      return;
    }
    const emptyMsg = '<p class="empty">ยังไม่มีข้อมูลย้อนหลัง — ต้องตั้งค่า Apps Script ให้บันทึกก่อน (ดู README)</p>';
    document.getElementById('trendSvgHolder').innerHTML = emptyMsg;
    document.getElementById('profitSvgHolder').innerHTML = emptyMsg;
    document.getElementById('expenseSvgHolder').innerHTML = emptyMsg;
  }
}

const CHART_POINTS = 8; // number of columns shown on the x-axis, for every range

function monthKey(d) { return dayKey(d).slice(0, 7); }
function yearKey(d) { return dayKey(d).slice(0, 4); }
function weekKey(d) {
  // Monday–Sunday in Bangkok, independent of the viewer's device timezone.
  const local = new Date(d.getTime() + 7 * 3600000);
  local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  return local.toISOString().slice(0, 10);
}
function dayKey(d) { return new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10); }

function lastPerGroup(series, keyFn) {
  const map = new Map();
  series.forEach(p => {
    const key = keyFn(p.date);
    const existing = map.get(key);
    if (!existing || p.date > existing.date) map.set(key, p);
  });
  return [...map.values()].sort((a, b) => a.date - b.date);
}

function buildSeries(metric) {
  // metric: 'revenue' | 'profit' | 'expense'
  return historyRows
    .filter(r => r[metric] !== null && r[metric] !== undefined)
    .map(r => ({ date: r.date, value: r[metric] }));
}

const RANGE_CONFIGS = {
  day:    { key: dayKey,    fmt: { day: '2-digit', month: '2-digit' }, isTime: false },
  week:   { key: weekKey,   fmt: { day: '2-digit', month: '2-digit' }, isTime: false },
  month:  { key: monthKey,  fmt: { month: 'short', year: '2-digit' }, isTime: false },
  year:   { key: yearKey,   fmt: { year: 'numeric' }, isTime: false },
};

function addPreviousChartValues(points, range) {
  const bucket = date => {
    const local = new Date(date.getTime() + 7 * 3600000);
    const day = Math.floor(local.getTime() / 86400000);
    if (range === 'day') return day;
    if (range === 'month') return local.getUTCFullYear() * 12 + local.getUTCMonth();
    if (range === 'year') return local.getUTCFullYear();
    return Math.floor((day + 3) / 7);
  };
  const values = new Map(points.map(p => [bucket(p.date), p.value]));
  return points.map(p => ({ ...p, previousValue: values.get(bucket(p.date) - 1) ?? null }));
}

function aggregateHistory(series, range) {
  const c = RANGE_CONFIGS[range] || RANGE_CONFIGS.week;
  return addPreviousChartValues(lastPerGroup(series, c.key), range).slice(-CHART_POINTS).map(p => ({
    label: p.date.toLocaleString('th-TH', { ...c.fmt, timeZone: 'Asia/Bangkok' }),
    value: p.value,
    previousValue: p.previousValue,
  }));
}

const CUSTOM_RANGE_MAX_POINTS = 40; // cap so long custom ranges stay readable

function pointsForCustomRange(series, from, to, range) {
  const filtered = series.filter(p => p.date >= from && p.date <= to);
  const c = RANGE_CONFIGS[range] || RANGE_CONFIGS.week;
  const label = d => d.toLocaleString('th-TH', { ...c.fmt, timeZone: 'Asia/Bangkok' });

  // Group by the selected day/week/month/year interval within the date range.
  const grouped = addPreviousChartValues(lastPerGroup(filtered, c.key), range);

  if (grouped.length <= CUSTOM_RANGE_MAX_POINTS) {
    return grouped.map(p => ({ label: label(p.date), value: p.value, previousValue: p.previousValue }));
  }
  // still too many groups to read — bucket evenly across the range instead
  const spanMs = to - from;
  const bucketMs = spanMs / CUSTOM_RANGE_MAX_POINTS;
  const map = new Map();
  grouped.forEach(p => {
    const idx = Math.min(CUSTOM_RANGE_MAX_POINTS - 1, Math.floor((p.date - from) / bucketMs));
    const existing = map.get(idx);
    if (!existing || p.date > existing.date) map.set(idx, p);
  });
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => ({ label: label(p.date), value: p.value, previousValue: p.previousValue }));
}

function getPoints(series) {
  if (customRange) return pointsForCustomRange(series, customRange.from, customRange.to, trendRange);
  return aggregateHistory(series, trendRange);
}

function chartValueRange(points) {
  const values = points.map(p => p.value).filter(Number.isFinite);
  if (!values.length) return { min: 0, max: 1, ticks: [0, 1] };
  let min = Math.min(...values);
  let max = Math.max(...values);
  const integers = values.every(Number.isInteger);
  // A flat series still needs a non-zero range to draw a visible horizontal line.
  if (min === max) {
    const padding = Math.max(1, Math.ceil(Math.abs(min) * 0.01));
    min -= padding;
    max += padding;
  }
  const ticks = [...new Set(Array.from({ length: 6 }, (_, i) => {
    if (i === 0) return min;
    if (i === 5) return max;
    const value = min + ((max - min) / 5) * i;
    return integers ? Math.round(value) : Number(value.toFixed(2));
  }))].filter(value => value >= min && value <= max);
  return { min, max, ticks };
}

function fmtChartMoney(value) {
  return '฿' + Number(value).toLocaleString('th-TH', { maximumFractionDigits: 2 });
}

function chartComparisonText(point, range, unit) {
  const period = { day: 'วันก่อนหน้า', week: 'สัปดาห์ก่อน', month: 'เดือนก่อน', year: 'ปีก่อน' }[range] || 'สัปดาห์ก่อน';
  if (!Number.isFinite(point.previousValue)) return 'ไม่มีข้อมูล' + period + 'ให้เปรียบเทียบ';
  const delta = Math.round((point.value - point.previousValue) * 100) / 100;
  if (delta === 0) return 'เท่ากับ' + period + ' · ผลต่าง 0 ' + unit;
  return (delta > 0 ? 'เพิ่มจาก' : 'ลดจาก') + period + ' ' +
    Math.abs(delta).toLocaleString('th-TH', { maximumFractionDigits: 2 }) + ' ' + unit;
}

function buildLineChartSvg(points, colorHex, formatValue = fmtChartMoney, range = 'week', unit = 'บาท') {
  const W = 560, H = 220, padL = 54, padR = 16, padT = 16, padB = 34;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  // Scale only to the points in the currently displayed range, not all history.
  const { min, max, ticks } = chartValueRange(points);

  const stepX = points.length > 1 ? innerW / (points.length - 1) : 0;
  const xAt = i => padL + stepX * i;
  const yAt = v => padT + innerH - ((v - min) / (max - min)) * innerH;

  const segments = [];
  points.forEach((p, i) => {
    if (!i || p.breakBefore) segments.push([]);
    segments[segments.length - 1].push({ point: p, index: i });
  });
  const paths = segments.map(segment => {
    const linePts = segment.map(({ point, index }) => `${xAt(index).toFixed(1)},${yAt(point.value).toFixed(1)}`).join(' ');
    const areaPts = `${xAt(segment[0].index).toFixed(1)},${padT + innerH} ${linePts} ${xAt(segment[segment.length - 1].index).toFixed(1)},${padT + innerH}`;
    return `<polygon points="${areaPts}" fill="${colorHex}" opacity="0.08"/>
      <polyline points="${linePts}" fill="none" stroke="${colorHex}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join('');

  const dots = points.map((p, i) =>
    `<circle class="chart-dot" cx="${xAt(i).toFixed(1)}" cy="${yAt(p.value).toFixed(1)}" r="9" fill="${colorHex}" fill-opacity="0" stroke="${colorHex}" stroke-width="0" data-label="${p.tooltipLabel || p.label}" data-comparison="${chartComparisonText(p, range, unit)}" data-value="${formatValue(p.value)}"/>` +
    `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(p.value).toFixed(1)}" r="3.5" fill="${colorHex}" style="pointer-events:none"/>`
  ).join('');

  const labelEvery = points.length > 10 ? Math.ceil(points.length / 8) : 1;
  const labels = points.map((p, i) => {
    if (i % labelEvery !== 0 && i !== points.length - 1) return '';
    return `<text x="${xAt(i).toFixed(1)}" y="${H - 10}" font-size="10" fill="#6e7c89" text-anchor="middle">${p.label}</text>`;
  }).join('');

  // Horizontal gridlines and labels span the selected axis limits.
  let gridlines = '';
  for (const val of ticks) {
    const y = yAt(val);
    gridlines += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + innerW}" y2="${y.toFixed(1)}" stroke="#e7ebef" stroke-width="1"/>`;
    gridlines += `<text x="${padL - 8}" y="${(y + 3).toFixed(1)}" font-size="10" fill="#6e7c89" text-anchor="end">${formatValue(val)}</text>`;
  }

  return `
    <svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
      ${gridlines}
      ${paths}
      ${dots}
      ${labels}
    </svg>
  `;
}

function attachChartTooltip(holderEl, tooltipEl) {
  const svg = holderEl.querySelector('svg');
  if (!svg) return;
  svg.querySelectorAll('.chart-dot').forEach(dot => {
    dot.addEventListener('mouseenter', () => {
      tooltipEl.textContent = `${dot.dataset.label} · ${dot.dataset.value}` +
        (dot.dataset.comparison ? '\n' + dot.dataset.comparison : '');
      tooltipEl.style.opacity = '1';
    });
    dot.addEventListener('mousemove', (e) => {
      const rect = holderEl.parentElement.getBoundingClientRect();
      const tw = tooltipEl.offsetWidth || 140;
      const th = tooltipEl.offsetHeight || 30;
      let left = e.clientX - rect.left + 12;
      let top = e.clientY - rect.top - 34;
      // keep the tooltip fully inside the chart container — flip to the other side of the
      // cursor if it would overflow, then clamp as a last resort
      if (left + tw > rect.width - 4) left = e.clientX - rect.left - tw - 12;
      if (left < 4) left = 4;
      if (top < 4) top = e.clientY - rect.top + 16;
      if (top + th > rect.height - 4) top = rect.height - th - 4;
      tooltipEl.style.left = left + 'px';
      tooltipEl.style.top = top + 'px';
    });
    dot.addEventListener('mouseleave', () => { tooltipEl.style.opacity = '0'; });
  });
}

function renderChart(metric, holderId, tooltipId, colorHex, emptyLabel) {
  const holder = document.getElementById(holderId);
  const tooltip = document.getElementById(tooltipId);
  const series = buildSeries(metric);
  if (!series.length) {
    holder.innerHTML = `<p class="empty">ยังไม่มีข้อมูล${emptyLabel}ย้อนหลัง — ต้องตั้งค่า Apps Script ให้บันทึกก่อน (ดู README)</p>`;
    return;
  }
  const points = getPoints(series);
  if (!points.length) {
    holder.innerHTML = '<p class="empty">ไม่มีข้อมูลในช่วงวันที่เลือก</p>';
    return;
  }
  holder.innerHTML = buildLineChartSvg(points, colorHex, fmtChartMoney, trendRange, 'บาท');
  attachChartTooltip(holder, tooltip);
}

function renderTrendChart() {
  renderChart('revenue', 'trendSvgHolder', 'trendTooltip', '#1a63a8', 'รายได้');
}
function renderProfitChart() {
  renderChart('profit', 'profitSvgHolder', 'profitTooltip', '#f15e22', 'กำไร');
}
function renderExpenseChart() {
  renderChart('expense', 'expenseSvgHolder', 'expenseTooltip', '#6e7c89', 'รายจ่าย');
}

// One source of truth for every line chart, including followers loaded later.
const chartFilterListeners = new Set();
function getChartFilterState() {
  return {
    range: trendRange,
    customRange: customRange ? { from: customRange.from.getTime(), to: customRange.to.getTime() } : null,
  };
}
function subscribeChartFilter(listener) {
  if (typeof listener !== 'function') throw new TypeError('Chart filter listener must be a function');
  chartFilterListeners.add(listener);
  listener(getChartFilterState());
  return () => chartFilterListeners.delete(listener);
}
if (typeof window !== 'undefined') {
  window.SNTChartFilter = Object.freeze({ getState: getChartFilterState, subscribe: subscribeChartFilter });
}
function renderFilteredCharts() {
  document.querySelectorAll('#trendToggle .trend-btn').forEach(button => {
    const selected = !customRange && button.dataset.range === trendRange;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  renderTrendChart();
  renderProfitChart();
  renderExpenseChart();
  chartFilterListeners.forEach(listener => listener(getChartFilterState()));
}

document.getElementById('trendToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.trend-btn');
  if (!btn || !['day', 'week', 'month', 'year'].includes(btn.dataset.range)) return;
  customRange = null;
  if (trendDatePicker) trendDatePicker.clear();
  trendRange = btn.dataset.range;
  renderFilteredCharts();
});

function applyTrendDateRange({ from: fromVal, to: toVal }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromVal) || !/^\d{4}-\d{2}-\d{2}$/.test(toVal)) return;
  // All charts share the exact same Bangkok calendar-day boundaries.
  const from = new Date(fromVal + 'T00:00:00+07:00');
  const to = new Date(toVal + 'T23:59:59.999+07:00');
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) return;
  if (dayKey(from) !== fromVal || dayKey(to) !== toVal) return;
  customRange = { from, to };
  renderFilteredCharts();
}

const trendDatePicker = typeof window !== 'undefined' && window.SNTDateRangePicker
  ? window.SNTDateRangePicker.create({
      root: document.getElementById('trendDatePicker'),
      label: 'เลือกช่วงวันที่ของกราฟเส้นทั้งหมด',
      onApply: applyTrendDateRange,
    })
  : null;

document.getElementById('trendResetBtn').addEventListener('click', () => {
  customRange = null;
  if (trendDatePicker) trendDatePicker.clear();
  trendRange = 'week';
  renderFilteredCharts();
});

// ---------- message templates ----------
let templates = [];
function loadTemplates() {
  try { return JSON.parse(localStorage.getItem('sntTemplates') || '[]'); } catch (e) { return []; }
}
function persistTemplates() {
  localStorage.setItem('sntTemplates', JSON.stringify(templates));
}
templates = loadTemplates();

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTemplates() {
  const list = document.getElementById('templateList');
  if (!templates.length) {
    list.innerHTML = '<p class="empty">ยังไม่มีข้อความที่บันทึกไว้ — เพิ่มได้จากช่องด้านบน</p>';
    return;
  }
  list.innerHTML = templates.map((t, i) => `
    <div class="template-item">
      <p class="template-text">${escapeHtml(t)}</p>
      <div class="template-actions">
        <button class="btn-yellow" onclick="copyTemplate(${i}, this)">คัดลอก</button>
        <button class="btn-red" onclick="deleteTemplate(${i})">ลบ</button>
      </div>
    </div>
  `).join('');
}

function addTemplate() {
  const input = document.getElementById('templateInput');
  const text = input.value.trim();
  if (!text) return;
  templates.push(text);
  persistTemplates();
  input.value = '';
  renderTemplates();
}

function copyTemplate(i, btn) {
  navigator.clipboard.writeText(templates[i]).then(() => {
    const original = btn.textContent;
    btn.textContent = 'คัดลอกแล้ว ✓';
    setTimeout(() => { btn.textContent = original; }, 1200);
  });
}

function deleteTemplate(i) {
  templates.splice(i, 1);
  persistTemplates();
  renderTemplates();
}

document.getElementById('templateAddBtn').addEventListener('click', addTemplate);
document.getElementById('templateInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addTemplate(); });
renderTemplates();

// ---------- write-back API (edit/add product, edit store finance) ----------
async function callWriteApi(action, payload) {
  if (!config.webAppUrl) {
    throw new Error('ยังไม่ได้ตั้งค่า Web App URL — ไปที่ "ตั้งค่า" แล้ววาง URL จาก Apps Script ก่อน');
  }
  const res = await fetch(config.webAppUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // avoids a CORS preflight Apps Script can't handle
    body: JSON.stringify({ secret: LOGIN_PASSWORD, action, ...payload }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'เขียนข้อมูลไม่สำเร็จ');
  return data.result;
}

function populateStatusSelect(selectEl, currentVal) {
  selectEl.innerHTML = STATUS_DEFS.map(def =>
    `<option value="${def.label}" ${def.label === currentVal ? 'selected' : ''}>${def.label}</option>`
  ).join('');
}

// ---------- edit / add product modal ----------
let productFormMode = 'edit'; // 'edit' | 'add'
let productFormNo = null;
let productSaving = false;

const DEFAULT_CLOSING_NOTE = `สินค้าเป็นของสะสม อาจมีร่องรอยตามกาลเวลา โดยทางเราได้ลงภาพรายละเอียดไว้ในอัลบั้มข้างต้น
#artglass #แก้ว #เครื่องครัวญี่ปุ่น #ของมือสองญี่ปุ่น #ของมือสอง`;

function computeNextProductNo() {
  if (!lastRows) return 1;
  const editable = ['P', 'C', 'E', 'F', 'H', 'I', 'J', 'K', 'O', 'B', 'D', 'M', 'N'].map(colToIndex);
  for (let row = 2; row < lastRows.length; row++) {
    if (editable.every(col => {
      const cell = lastRows[row].c && lastRows[row].c[col];
      return !cell || cell.v === null || cell.v === undefined || cell.v === '';
    })) return row - 1;
  }
  return Math.max(1, lastRows.length - 1);
}

function resetTemplateBuilder() {
  document.getElementById('tplTitle').value = '';
  document.getElementById('tplWidth').value = '';
  document.getElementById('tplHeight').value = '';
  document.getElementById('tplLength').value = '';
  document.getElementById('tplIncludeLength').checked = false;
  document.getElementById('tplLengthField').style.display = 'none';
  document.getElementById('tplPrice').value = '';
  document.getElementById('tplPriceUnit').value = '';
  document.getElementById('tplStock').value = '';
  document.getElementById('tplStockField').style.display = 'none';
  document.getElementById('tplSpecialOptions').style.display = 'none';
  document.getElementById('tplSpecialBtn').classList.remove('active');
  document.getElementById('tplSpecialBtn').setAttribute('aria-expanded', 'false');
  document.getElementById('tplClosing').value = DEFAULT_CLOSING_NOTE;
}

document.getElementById('tplIncludeLength').addEventListener('change', (e) => {
  document.getElementById('tplLengthField').style.display = e.target.checked ? '' : 'none';
});
document.getElementById('tplSpecialBtn').addEventListener('click', () => {
  const box = document.getElementById('tplSpecialOptions');
  const isOpen = box.style.display === 'none';
  box.style.display = isOpen ? '' : 'none';
  document.getElementById('tplSpecialBtn').classList.toggle('active', isOpen);
  document.getElementById('tplSpecialBtn').setAttribute('aria-expanded', String(isOpen));
});
document.getElementById('tplPriceUnit').addEventListener('change', (e) => {
  document.getElementById('tplStockField').style.display = e.target.value === 'ใบ' ? '' : 'none';
});

function assembleDetailTemplate() {
  const no = productFormMode === 'add' ? computeNextProductNo() : productFormNo;
  const title = document.getElementById('tplTitle').value.trim();
  const width = document.getElementById('tplWidth').value.trim();
  const includeLength = document.getElementById('tplIncludeLength').checked;
  const length = document.getElementById('tplLength').value.trim();
  const height = document.getElementById('tplHeight').value.trim();
  const price = document.getElementById('tplPrice').value.trim();
  const priceUnit = document.getElementById('tplPriceUnit').value;
  const stock = document.getElementById('tplStock').value.trim();
  const closing = document.getElementById('tplClosing').value.trim();

  let sizeLine = `ขนาด : กว้าง ${width || '.....'} cm.`;
  if (includeLength) sizeLine += ` , ยาว ${length || '.....'} cm.`;
  sizeLine += ` , สูง ${height || '.....'} cm.`;

  const priceLine = `ราคา : ${price || '.......'} บาท${priceUnit ? ' / ' + priceUnit : ''}`;

  const lines = [
    `No.${no !== null && no !== undefined ? no : '...'} ${title || '..........................................................................'}`,
    '--------------------',
    sizeLine,
    '--------------------',
    priceLine,
  ];
  if (priceUnit === 'ใบ' && stock) lines.push(`In Stock : ${stock} ใบ`);
  lines.push('🚀 ค่าส่งเหมาจ่าย 50 บ.', '--------------------', closing || DEFAULT_CLOSING_NOTE);
  document.getElementById('pfC').value = lines.join('\n');
}
document.getElementById('tplGenerateBtn').addEventListener('click', assembleDetailTemplate);

// parses a previously-generated Detail text back into the template builder fields,
// so re-opening an existing product for edit doesn't mean retyping everything
function parseDetailTemplate(text) {
  const result = { title: '', width: '', length: '', height: '', price: '', priceUnit: '', stock: '', closing: '', includeLength: false };
  if (!text) return result;
  const isBlank = v => !v || /^\.+$/.test(v);

  text = String(text).replace(/\r\n?/g, '\n').trim();
  const dimensionFields = { 'กว้าง': 'width', 'ยาว': 'length', 'สูง': 'height' };
  // Accept labelled centimetre measurements, including decimals and blank template values.
  const dimensionPattern = /(กว้าง|ยาว|สูง)[ \t]*[:：]?[ \t]*(\d+(?:\.\d+)?|\.+)[ \t]*(?:cm\.?|ซม\.?|เซนติเมตร)?(?=[ \t]*(?:[,，/;|\n]|$|กว้าง|ยาว|สูง|ราคา))/gi;
  for (const match of text.matchAll(dimensionPattern)) {
    const field = dimensionFields[match[1]];
    if (!result[field] && !isBlank(match[2])) result[field] = match[2];
    if (field === 'length') result.includeLength = true;
  }

  // A missing divider must not turn sizes, prices or closing notes into a product name.
  const titleBlock = text
    .replace(/^No\.[ \t]*\d+[ \t]*/i, '')
    .split(/^[ \t]*-{3,}[ \t]*$|(?:^|\n)[ \t]*(?:ราคา[ \t]*[:：]|In Stock[ \t]*[:：]|\(ราคายังไม่รวมค่าจัดส่ง\)|🚀 ค่าส่งเหมาจ่าย 50 บ\.|สินค้าเป็นของสะสม|#)/im)[0];
  const title = titleBlock.split('\n').map(line => {
    const withoutDimensions = line.replace(dimensionPattern, '');
    if (withoutDimensions !== line || /^[ \t]*ขนาด[ \t]*[:：]?[ \t]*$/.test(line)) {
      return withoutDimensions.replace(/ขนาด[ \t]*[:：]?[ \t]*/g, '')
        .replace(/^[ \t,，/;|]+|[ \t,，/;|]+$/g, '').trim();
    }
    return line.trim();
  }).filter(Boolean).join('\n');
  if (!isBlank(title)) result.title = title;

  const priceMatch = text.match(/ราคา\s*:\s*([^\s]+)\s*บาท(?:\s*\/\s*(ใบ|set))?/);
  if (priceMatch && !isBlank(priceMatch[1])) result.price = priceMatch[1].replace(/,/g, '');
  if (priceMatch && priceMatch[2]) result.priceUnit = priceMatch[2];

  const stockMatch = text.match(/In Stock\s*:\s*([^\s]+)\s*ใบ/);
  if (stockMatch && !isBlank(stockMatch[1])) result.stock = stockMatch[1];

  const closingMatch = text.match(/(?:\(ราคายังไม่รวมค่าจัดส่ง\)|🚀 ค่าส่งเหมาจ่าย 50 บ\.)\s*\n-+\s*\n([\s\S]*)$/);
  if (closingMatch) result.closing = closingMatch[1].trim();

  return result;
}

function fillTemplateBuilderFrom(detailText) {
  const parsed = parseDetailTemplate(detailText);
  document.getElementById('tplTitle').value = parsed.title;
  document.getElementById('tplWidth').value = parsed.width;
  document.getElementById('tplIncludeLength').checked = parsed.includeLength;
  document.getElementById('tplLengthField').style.display = parsed.includeLength ? '' : 'none';
  document.getElementById('tplLength').value = parsed.length;
  document.getElementById('tplHeight').value = parsed.height;
  document.getElementById('tplPrice').value = parsed.price;
  document.getElementById('tplPriceUnit').value = parsed.priceUnit;
  document.getElementById('tplStock').value = parsed.stock;
  document.getElementById('tplStockField').style.display = parsed.priceUnit === 'ใบ' ? '' : 'none';
  document.getElementById('tplSpecialOptions').style.display = parsed.priceUnit ? '' : 'none';
  document.getElementById('tplSpecialBtn').classList.toggle('active', Boolean(parsed.priceUnit));
  document.getElementById('tplSpecialBtn').setAttribute('aria-expanded', String(Boolean(parsed.priceUnit)));
  document.getElementById('tplClosing').value = parsed.closing || DEFAULT_CLOSING_NOTE;
}

function showProductForm() {
  const backdrop = document.getElementById('productFormBackdrop');
  const panel = backdrop.querySelector('.product-form-panel');
  backdrop.classList.add('open');
  backdrop.scrollTop = 0;
  panel.scrollTop = 0;
  requestAnimationFrame(() => {
    backdrop.scrollTop = 0;
    panel.scrollTop = 0;
  });
}

function openEditProductModal(noVal) {
  if (productSaving) return;
  const row = findRowByNo(noVal);
  if (!row) return;
  if (window.SNTDrafts) window.SNTDrafts.resetProductForm(false);
  productFormMode = 'edit';
  productFormNo = noVal;
  document.getElementById('productFormTitle').textContent = `แก้ไขสินค้า No. ${noVal}`;
  document.getElementById('productFormSubtitle').textContent = 'แก้เฉพาะช่องที่เปลี่ยน แล้วกดบันทึก';
  document.getElementById('pfP').value = cellText(row.c && row.c[IMAGE_COL]);
  const detailText = getProductDisplayText(row, DETAIL_COL);
  document.getElementById('pfC').value = detailText;
  fillTemplateBuilderFrom(detailText);
  document.getElementById('pfE').value = cellText(row.c && row.c[colToIndex('E')]);
  document.getElementById('pfF').value = cellText(row.c && row.c[PRICE_COL]);
  document.getElementById('pfH').value = cellText(row.c && row.c[colToIndex('H')]);
  document.getElementById('pfI').value = cellText(row.c && row.c[colToIndex('I')]);
  document.getElementById('pfJ').value = cellText(row.c && row.c[colToIndex('J')]);
  document.getElementById('pfK').value = cellText(row.c && row.c[colToIndex('K')]);
  populateStatusSelect(document.getElementById('pfO'), cellText(row.c && row.c[STATUS_DISPLAY_COL]));
  document.getElementById('productFormError').textContent = '';
  document.getElementById('productFormDelete').style.display = '';
  document.getElementById('productFormReturn').hidden = false;
  showProductForm();
}

function openAddProductModal() {
  if (productSaving) return;
  if (window.SNTDrafts) window.SNTDrafts.resetProductForm(true);
  productFormMode = 'add';
  productFormNo = null;
  document.getElementById('productFormTitle').textContent = 'เพิ่มสินค้าใหม่';
  document.getElementById('productFormSubtitle').textContent = `เลข No. จะถูกกำหนดให้อัตโนมัติเป็น No.${computeNextProductNo()}`;
  ['pfP', 'pfE', 'pfF', 'pfH', 'pfI', 'pfJ', 'pfK'].forEach(id => { document.getElementById(id).value = ''; });
  resetTemplateBuilder();
  document.getElementById('pfC').value = '';
  populateStatusSelect(document.getElementById('pfO'), 'ยังไม่ได้ลงขาย');
  document.getElementById('productFormError').textContent = '';
  document.getElementById('productFormDelete').style.display = 'none';
  document.getElementById('productFormReturn').hidden = true;
  showProductForm();
}

function closeProductForm() {
  if (productSaving) return;
  document.getElementById('productFormBackdrop').classList.remove('open');
}

async function saveProductForm() {
  if (productSaving) return;
  const errEl = document.getElementById('productFormError');
  errEl.textContent = '';
  const rawFields = {
    P: document.getElementById('pfP').value.trim(),
    C: document.getElementById('pfC').value.replaceAll('(ราคายังไม่รวมค่าจัดส่ง)', '🚀 ค่าส่งเหมาจ่าย 50 บ.'),
    E: document.getElementById('pfE').value,
    F: document.getElementById('pfF').value,
    H: document.getElementById('pfH').value,
    I: document.getElementById('pfI').value,
    J: document.getElementById('pfJ').value,
    K: document.getElementById('pfK').value,
    O: document.getElementById('pfO').value,
  };
  // only send fields that actually have a value — an empty field means
  // "leave this alone", not "erase whatever was there"
  const fields = {};
  Object.keys(rawFields).forEach(key => {
    const val = rawFields[key];
    if (val !== null && val !== undefined && String(val).trim() !== '') fields[key] = val;
  });

  const saveBtn = document.getElementById('productFormSave');
  productSaving = true;
  document.getElementById('productFormCancel').disabled = true;
  document.getElementById('productFormDelete').disabled = true;
  if (window.SNTDrafts) window.SNTDrafts.setProductBusy(true);
  saveBtn.disabled = true;
  saveBtn.textContent = 'กำลังบันทึก...';
  try {
    let result;
    if (productFormMode === 'edit') {
      result = await callWriteApi('updateProduct', { no: productFormNo, fields });
    } else {
      const selection = window.SNTDrafts ? window.SNTDrafts.getProductSelection() : {};
      result = await callWriteApi('addProduct', { fields, ...selection });
    }
    // A saved product must not be submitted again just because a subsequent refresh fails.
    document.getElementById('productFormBackdrop').classList.remove('open');
    if (window.SNTDrafts && result && result.finance) {
      try { window.SNTDrafts.onProductSaved(result); } catch (err) { showDraftFinanceError(err); }
    }
    await loadData();
    await loadRevenueHistory();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    productSaving = false;
    document.getElementById('productFormCancel').disabled = false;
    document.getElementById('productFormDelete').disabled = false;
    if (window.SNTDrafts) window.SNTDrafts.setProductBusy(false);
    saveBtn.disabled = false;
    saveBtn.textContent = 'บันทึก';
  }
}

async function returnProductFromForm() {
  if (productSaving || productFormMode !== 'edit' || document.getElementById('productFormDelete').disabled) return;
  const errEl = document.getElementById('productFormError');
  const no = productFormNo, requestId = crypto.randomUUID();
  const source = {spreadsheetId: config.sheetId, sourceSheetName: config.sheetName || ''};
  const configAtStart = [config.sheetId, config.sheetName, config.webAppUrl].join('|');
  productSaving = true;
  ['productFormSave','productFormDelete','productFormCancel','productFormReturn'].forEach(id => document.getElementById(id).disabled = true);
  if (window.SNTDrafts) window.SNTDrafts.setProductBusy(true);
  errEl.textContent = 'กำลังตรวจสอบสินค้าล่าสุด…';
  let saved = false;
  try {
    const preview = await callWriteApi('getProductReturn', {...source, no});
    if (configAtStart !== [config.sheetId, config.sheetName, config.webAppUrl].join('|')) throw new Error('การตั้งค่าเปลี่ยน กรุณาเปิดสินค้าใหม่');
    errEl.textContent = '';
    if (!confirm('ย้ายสินค้า No. ' + no + ' กลับ Draft ใช่ไหม?\nนำรูปและต้นทุนที่บันทึกแล้วไปเป็น Draft ใหม่ เก็บรายละเอียดเดิมในประวัติการย้าย ช่องที่เพิ่งแก้แต่ยังไม่บันทึกจะไม่ถูกนำไปด้วย เลขสินค้าอื่นไม่เปลี่ยน')) return;
    const result = await callWriteApi('returnProductToDraft', {...source, no, returnId: requestId, version: preview.version});
    if (result.returnedDraftId !== requestId) throw new Error('ยังยืนยันการย้ายกลับไม่ได้');
    saved = true;
    document.getElementById('productFormBackdrop').classList.remove('open');
    if (window.SNTDrafts) window.SNTDrafts.onProductSaved(result);
    activateView('drafts');
    await loadData();
    await loadRevenueHistory();
  } catch (err) {
    errEl.textContent = (saved ? 'ย้ายกลับแล้ว แต่โหลดหน้าจอไม่สำเร็จ — ' : '') + err.message + ' · กรุณาโหลดข้อมูลล่าสุดเพื่อตรวจสอบก่อนลองใหม่';
  } finally {
    productSaving = false;
    ['productFormSave','productFormDelete','productFormCancel','productFormReturn'].forEach(id => document.getElementById(id).disabled = false);
    if (window.SNTDrafts) window.SNTDrafts.setProductBusy(false);
  }
}

async function deleteProductFromForm() {
  if (productSaving) return;
  const errEl = document.getElementById('productFormError');
  errEl.textContent = '';
  const confirmed = confirm(`ยืนยันลบข้อมูลสินค้า No. ${productFormNo}?\nข้อมูลในแถวนี้จะถูกล้างทั้งหมด (กู้คืนไม่ได้)`);
  if (!confirmed) return;

  const deleteBtn = document.getElementById('productFormDelete');
  deleteBtn.disabled = true;
  deleteBtn.textContent = 'กำลังลบ...';
  try {
    await callWriteApi('deleteProduct', { no: productFormNo });
    closeProductForm();
    await loadData();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    deleteBtn.disabled = false;
    deleteBtn.textContent = 'ลบสินค้านี้';
  }
}

document.getElementById('addProductBtn').addEventListener('click', openAddProductModal);
document.getElementById('productFormCancel').addEventListener('click', closeProductForm);
document.getElementById('productFormSave').addEventListener('click', saveProductForm);
document.getElementById('productFormDelete').addEventListener('click', deleteProductFromForm);
document.getElementById('productFormReturn').addEventListener('click', returnProductFromForm);
// no click-outside-to-close here on purpose — with a long form + textarea, mobile
// keyboard resizing can misfire a click on the backdrop and lose unsaved edits.
// Use the "ยกเลิก" button instead.

// ---------- store finance modal ----------
const FINANCE_FIELDS = [
  { key: 'Q2', label: 'เดินทาง' },
  { key: 'R2', label: 'อุปกรณ์' },
  { key: 'S2', label: 'ads' },
];
let financeTotals = null; // integer satang
let financeSaving = false;
let financeFormSession = 0;

function financeMoney(cents) {
  return (cents / 100).toLocaleString('th-TH', { maximumFractionDigits: 2 }) + ' บาท';
}

async function readCurrentFinance() {
  const res = await fetch(buildUrl(config), { cache: 'no-store' });
  if (!res.ok) throw new Error('โหลดรายจ่ายปัจจุบันไม่สำเร็จ กรุณาเปิดฟอร์มใหม่');
  const table = parseGviz(await res.text());
  const row = table.rows && table.rows[1];
  if (!row || !row.c) throw new Error('ไม่พบยอดรายจ่ายปัจจุบัน กรุณาตรวจสอบข้อมูลในชีต');
  const totals = {};
  FINANCE_FIELDS.forEach(({ key, label }) => {
    const cell = row.c[colToIndex(key[0])];
    const blank = !cell || ((cell.v === null || cell.v === undefined || cell.v === '') && !cell.f);
    const value = blank ? 0 : cellNumber(cell);
    const cents = Math.round(value * 100);
    if (value === null || !Number.isFinite(value) || !Number.isSafeInteger(cents)) {
      throw new Error('ยอดปัจจุบันของ ' + label + ' ไม่ใช่ตัวเลข จึงยังเพิ่มยอดไม่ได้');
    }
    totals[key] = cents;
  });
  return totals;
}

function financeAddition(key) {
  const input = document.getElementById('ff' + key);
  const raw = input.value.trim();
  if (input.validity.badInput) throw new Error('กรุณากรอกจำนวนเงินเป็นตัวเลข');
  if (raw === '') return 0;
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw new Error('กรุณากรอกยอดเพิ่มตั้งแต่ 0 บาท และทศนิยมไม่เกิน 2 ตำแหน่ง');
  }
  const cents = Math.round(Number(raw) * 100);
  if (!Number.isSafeInteger(cents)) throw new Error('จำนวนเงินสูงเกินไป');
  return cents;
}

function renderFinanceTotals() {
  FINANCE_FIELDS.forEach(({ key }) => {
    document.getElementById('ff' + key + 'Current').textContent =
      financeTotals ? financeMoney(financeTotals[key]) : 'กำลังโหลด…';
    const preview = document.getElementById('ff' + key + 'Preview');
    preview.textContent = '';
    if (financeTotals) {
      try {
        const addition = financeAddition(key);
        if (addition > 0) preview.textContent = 'ยอดหลังเพิ่ม: ' + financeMoney(financeTotals[key] + addition);
      } catch (_) { /* Validation is shown when saving. */ }
    }
  });
}

function setFinanceInputsDisabled(disabled) {
  FINANCE_FIELDS.forEach(({ key }) => { document.getElementById('ff' + key).disabled = disabled; });
  document.getElementById('financeFormSave').disabled = disabled;
}

async function openFinanceForm() {
  const session = ++financeFormSession;
  financeTotals = null;
  FINANCE_FIELDS.forEach(({ key }) => { document.getElementById('ff' + key).value = ''; });
  document.getElementById('financeFormError').textContent = '';
  setFinanceInputsDisabled(true);
  renderFinanceTotals();
  const backdrop = document.getElementById('financeFormBackdrop');
  backdrop.classList.add('open');
  backdrop.scrollTop = 0;
  backdrop.querySelector('.settings-panel').scrollTop = 0;
  try {
    const totals = await readCurrentFinance();
    if (session !== financeFormSession) return;
    financeTotals = totals;
    renderFinanceTotals();
    setFinanceInputsDisabled(false);
  } catch (err) {
    if (session === financeFormSession) document.getElementById('financeFormError').textContent = err.message;
  }
}
function closeFinanceForm() {
  if (financeSaving) return;
  ++financeFormSession;
  document.getElementById('financeFormBackdrop').classList.remove('open');
}
async function saveFinanceForm() {
  if (financeSaving || !financeTotals) return;
  const errEl = document.getElementById('financeFormError');
  errEl.textContent = '';
  const additions = {};
  try {
    FINANCE_FIELDS.forEach(({ key }) => {
      const amount = financeAddition(key);
      if (amount > 0) additions[key] = amount;
    });
    if (!Object.keys(additions).length) throw new Error('กรุณากรอกยอดที่ต้องการเพิ่มอย่างน้อยหนึ่งรายการ');
  } catch (err) {
    errEl.textContent = err.message;
    return;
  }
  const saveBtn = document.getElementById('financeFormSave');
  const cancelBtn = document.getElementById('financeFormCancel');
  financeSaving = true;
  setFinanceInputsDisabled(true);
  cancelBtn.disabled = true;
  saveBtn.textContent = 'กำลังบันทึก...';
  try {
    // Re-read before adding, so an old open form does not overwrite newer totals.
    financeTotals = await readCurrentFinance();
    renderFinanceTotals();
    const fields = {};
    Object.keys(additions).forEach(key => {
      const total = financeTotals[key] + additions[key];
      if (!Number.isSafeInteger(total)) throw new Error('ยอดรวมสูงเกินไป');
      fields[key] = total / 100;
    });
    // The existing API accepts cumulative totals, so no Apps Script redeployment is needed.
    await callWriteApi('updateStoreFinance', { fields });
    FINANCE_FIELDS.forEach(({ key }) => { document.getElementById('ff' + key).value = ''; });
    financeSaving = false;
    closeFinanceForm();
    await loadData();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    financeSaving = false;
    setFinanceInputsDisabled(false);
    cancelBtn.disabled = false;
    saveBtn.textContent = 'บันทึกยอดเพิ่ม';
  }
}
FINANCE_FIELDS.forEach(({ key }) => {
  document.getElementById('ff' + key).addEventListener('input', renderFinanceTotals);
});
document.getElementById('editFinanceBtn').addEventListener('click', openFinanceForm);
document.getElementById('financeFormCancel').addEventListener('click', closeFinanceForm);
document.getElementById('financeFormSave').addEventListener('click', saveFinanceForm);
document.getElementById('financeFormBackdrop').addEventListener('click', (e) => {
  if (e.target.id === 'financeFormBackdrop') closeFinanceForm();
});

// ---------- init ----------
function initApp() {
  populateColumnOptions();
  if (window.SNTGifts) window.SNTGifts.init();
  refreshActiveGifts();
  loadData();
  loadRevenueHistory();
  startPolling();
}
// ---------- login gate ----------
const LOGIN_PASSWORD = 'snt';

function isAlreadyLoggedIn() {
  return sessionStorage.getItem('sntLoggedIn') === '1';
}
function markLoggedIn() {
  sessionStorage.setItem('sntLoggedIn', '1');
}

function attemptLogin() {
  const passVal = document.getElementById('loginPass').value;
  const errEl = document.getElementById('loginError');
  if (passVal === LOGIN_PASSWORD) {
    markLoggedIn();
    document.getElementById('loginBackdrop').style.display = 'none';
    document.getElementById('mainShell').style.display = '';
    activateView('search');
    persistActiveView('search');
    initApp();
  } else {
    errEl.textContent = 'รหัสผ่านไม่ถูกต้อง';
  }
}
document.getElementById('loginBtn').addEventListener('click', attemptLogin);
document.getElementById('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') attemptLogin(); });

if (isAlreadyLoggedIn()) {
  document.getElementById('loginBackdrop').style.display = 'none';
  document.getElementById('mainShell').style.display = '';
  initApp();
}
