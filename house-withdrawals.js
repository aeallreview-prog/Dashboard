/* Cash withdrawals are independent from revenue/expense/profit accounting. */
(() => {
  const byId = id => document.getElementById(id);
  if (!byId('houseForm')) return;
  let key = null, total = null, profit = null, busy = false, pending = null, revision = 0, request = null;
  const money = value => '฿' + value.toLocaleString('th-TH', {maximumFractionDigits: 2});
  const configKey = () => [config.sheetId, config.sheetName || '', config.webAppUrl || ''].join('|');
  const storageKey = () => 'sntHousePending:' + key;
  function message(text, error = false) {
    byId('houseFeedback').textContent = text;
    byId('houseFeedback').dataset.error = String(error);
  }
  function render() {
    byId('houseTotal').textContent = total === null ? '—' : money(total);
    byId('accountBalance').textContent = total === null || profit === null ? '—' : money((Math.round(profit * 100) - Math.round(total * 100)) / 100);
    byId('houseAmount').disabled = busy || !!pending || total === null;
    byId('houseSave').disabled = busy || (total === null && !pending);
    byId('houseSave').textContent = busy ? 'กำลังบันทึก…' : pending ? 'ตรวจสอบ / ลองบันทึกรายการเดิม' : 'เพิ่มยอดโปะบ้าน';
    byId('houseRefresh').disabled = busy || !!request;
    if (pending) byId('houseAmount').value = pending.amount;
  }
  function resetForConfig() {
    key = configKey(); total = null; profit = null; busy = false; request = null; pending = null; revision++;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey()) || 'null');
      if (saved && /^[a-zA-Z0-9-]{16,80}$/.test(saved.requestId) && Number.isFinite(saved.amount) && saved.amount > 0) pending = saved;
    } catch (_) { /* Loading is still safe; writing requires durable pending storage. */ }
    byId('houseAmount').value = '';
    message(pending ? 'มีรายการรอยืนยัน กดตรวจสอบรายการเดิมก่อนเพิ่มยอดใหม่' : '');
    render();
  }
  function ensureConfig() { if (key !== configKey()) resetForConfig(); }
  function apply(state) {
    if (!state || state.spreadsheetId !== config.sheetId || !Number.isFinite(state.total) || state.total < 0 ||
        !Number.isSafeInteger(Math.round(state.total * 100)) || !Array.isArray(state.records)) throw new Error('ข้อมูลยอดโปะบ้านไม่ถูกต้อง');
    total = state.total;
    if (pending && state.records.some(row => row.id === pending.requestId && row.cents === Math.round(pending.amount * 100))) {
      localStorage.removeItem(storageKey());
      pending = null;
      byId('houseAmount').value = '';
      message('ยืนยันการบันทึกยอดโปะบ้านแล้ว');
    }
    revision++;
    render();
  }
  function errorText(error) {
    return /unknown action/i.test(error.message) ? 'กรุณาอัปเดต Apps Script รุ่นใหม่ก่อนใช้ยอดโปะบ้าน' : error.message;
  }
  async function refresh() {
    ensureConfig();
    if (busy) return;
    if (request) return request.promise;
    const task = {key, revision, promise: null}; request = task;
    task.promise = (async () => {
      try {
        const state = await callWriteApi('getHouseWithdrawals', {spreadsheetId: config.sheetId, sourceSheetName: config.sheetName || ''});
        if (key !== task.key || task.key !== configKey() || revision !== task.revision) return;
        message(''); apply(state);
      } catch (error) {
        if (key !== task.key || task.key !== configKey() || revision !== task.revision) return;
        total = null; message(errorText(error), true);
      } finally { if (request === task) request = null; render(); }
    })();
    render(); return task.promise;
  }
  byId('houseForm').addEventListener('submit', async event => {
    event.preventDefault(); ensureConfig();
    if (busy || (total === null && !pending)) return;
    try {
      if (!pending) {
        const raw = byId('houseAmount').value.trim(), amount = Number(raw);
        if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || amount <= 0 || amount > 1000000000) throw new Error('กรอกจำนวนเงินมากกว่า 0 ไม่เกิน 1,000,000,000 บาท และทศนิยมไม่เกิน 2 ตำแหน่ง');
        const entry = {requestId: crypto.randomUUID(), amount};
        localStorage.setItem(storageKey(), JSON.stringify(entry));
        pending = entry;
      }
    } catch (error) { message(error.message, true); return; }
    const entry = pending, startedKey = key;
    busy = true; revision++; render(); message('กำลังบันทึกยอดเพิ่ม…');
    try {
      const state = await callWriteApi('addHouseWithdrawal', {spreadsheetId: config.sheetId, sourceSheetName: config.sheetName || '', ...entry});
      if (startedKey !== key || startedKey !== configKey()) return;
      if (state.savedRequestId !== entry.requestId || !state.records?.some(row => row.id === entry.requestId && row.cents === Math.round(entry.amount * 100))) throw new Error('ยังยืนยันการบันทึกไม่ได้');
      apply(state); message('เพิ่มยอดโปะบ้านแล้ว ไม่กระทบรายจ่ายหรือกำไร');
    } catch (error) {
      if (startedKey === key && startedKey === configKey()) message(errorText(error) + ' · กรุณาตรวจสอบ / ลองรายการเดิม ไม่ต้องกรอกซ้ำ', true);
    } finally { if (startedKey === key) { busy = false; render(); } }
  });
  byId('houseRefresh').addEventListener('click', refresh);
  window.SNTHouse = {refresh, resetForConfig, setProfit(value) { ensureConfig(); profit = Number.isFinite(value) ? value : null; render(); }};
})();
