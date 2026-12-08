import { Storage } from './storage.js';
import { VaultCrypto } from './crypto.js';
import {
  createEmptyLedger,
  normalizeLedger,
  todayISO,
  newId,
  parseMoneyInput,
  formatMoneyInput,
  formatMoney,
  formatDateVN,
  computeLoanMetrics,
  computePersonSummaries,
  computeDashboardTotals,
  exportLedgerCSV,
  mergeOrReplaceLedger
} from './ledger.js';

const state = {
  dek: null,
  meta: null,
  ledger: null,
  activeTab: 'overview',
  peopleFilter: 'all',
  peopleSearch: '',
  loansFilter: 'unpaid',
  loansSearch: '',
  biometricSupport: { supported: false, reason: '' },
  lastHiddenAt: null,
  idleTimerId: null
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, isError = false) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${isError ? 'error' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function applyTheme(themePref = 'system') {
  const root = document.documentElement;
  let resolved = themePref;
  if (themePref === 'system') {
    resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  root.setAttribute('data-theme', resolved);
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function statusBadgeHTML(metrics) {
  if (metrics.status === 'settled') {
    return '<span class="badge badge-settled">Đã trả xong</span>';
  }
  if (metrics.status === 'overdue') {
    return `<span class="badge badge-overdue">Quá hạn ${Math.abs(metrics.daysToDue)} ngày</span>`;
  }
  if (metrics.status === 'due_soon') {
    if (metrics.daysToDue === 0) return '<span class="badge badge-warn">Đến hạn hôm nay</span>';
    return `<span class="badge badge-warn">Còn ${metrics.daysToDue} ngày</span>`;
  }
  return '';
}

async function persistLedger() {
  if (!state.dek || !state.ledger) return;
  await VaultCrypto.encryptAndSaveData(state.dek, state.ledger);
}

function lockApp(reasonMsg = '') {
  state.dek = null;
  state.ledger = null;
  state.lastHiddenAt = null;
  if (state.idleTimerId) {
    clearTimeout(state.idleTimerId);
    state.idleTimerId = null;
  }
  closeModal();
  $('app-shell').classList.add('hidden');
  renderAuthScreen();
  if (reasonMsg) showToast(reasonMsg);
}

function resetIdleTimer() {
  if (!state.dek || !state.ledger) return;
  if (state.idleTimerId) clearTimeout(state.idleTimerId);
  const secs = Number(state.ledger.settings?.autoLockSeconds ?? 60);
  if (secs > 0) {
    state.idleTimerId = setTimeout(() => {
      if (state.dek) lockApp('Đã tự khóa sổ do không thao tác.');
    }, secs * 1000);
  }
}

function setupAutoLockListeners() {
  const activityEvents = ['pointerdown', 'keydown', 'touchstart'];
  activityEvents.forEach((evt) => {
    window.addEventListener(evt, () => resetIdleTimer(), { passive: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (!state.dek || !state.ledger) return;
    const secs = Number(state.ledger.settings?.autoLockSeconds ?? 60);
    if (secs < 0) return;

    if (document.visibilityState === 'hidden') {
      state.lastHiddenAt = Date.now();
      if (secs === 0) {
        lockApp();
      }
    } else if (document.visibilityState === 'visible') {
      if (state.lastHiddenAt && (Date.now() - state.lastHiddenAt) >= secs * 1000) {
        lockApp('Đã tự khóa sổ.');
      }
      state.lastHiddenAt = null;
      resetIdleTimer();
    }
  });
}

// MODAL HELPERS
function openModal(title, bodyHTML, onMount) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHTML;
  $('modal-overlay').classList.remove('hidden');
  if (typeof onMount === 'function') onMount($('modal-body'));
}

function closeModal() {
  $('modal-overlay').classList.add('hidden');
  $('modal-body').innerHTML = '';
}

// AUTH SCREEN
async function renderAuthScreen() {
  const meta = await Storage.getMeta();
  state.meta = meta;
  state.biometricSupport = await VaultCrypto.checkBiometricSupport();

  $('auth-screen').classList.remove('hidden');
  $('app-shell').classList.add('hidden');

  $('setup-form').classList.add('hidden');
  $('unlock-panel').classList.add('hidden');
  $('recovery-form').classList.add('hidden');
  $('setup-error').classList.add('hidden');
  $('unlock-error').classList.add('hidden');
  $('recovery-error').classList.add('hidden');

  if (!meta) {
    $('auth-subtitle').textContent = 'Tạo mật khẩu để bảo vệ sổ vay nợ của bạn';
    $('setup-form').classList.remove('hidden');
    if (state.biometricSupport.supported) {
      $('setup-faceid-row').classList.remove('hidden');
      $('setup-faceid-hint').classList.add('hidden');
    } else {
      $('setup-faceid-row').classList.add('hidden');
      $('setup-faceid-hint').textContent = state.biometricSupport.reason;
      $('setup-faceid-hint').classList.remove('hidden');
    }
  } else {
    $('auth-subtitle').textContent = 'Nhập mật khẩu hoặc dùng Face ID để mở sổ';
    $('unlock-panel').classList.remove('hidden');
    $('unlock-password').value = '';

    const canFaceId = Boolean(meta.faceId?.credentialId && state.biometricSupport.supported);
    if (canFaceId) {
      $('btn-faceid-unlock').classList.remove('hidden');
    } else {
      $('btn-faceid-unlock').classList.add('hidden');
    }
  }
}

function enterApp(dek, data, meta) {
  state.dek = dek;
  state.meta = meta;
  state.ledger = normalizeLedger(data);
  applyTheme(state.ledger.settings.theme);
  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  updatePrivacyIcon();
  switchTab(state.activeTab || 'overview');
  resetIdleTimer();
}

function showRecoveryKeyOnboardingModal(recoveryKey, wantFaceId) {
  openModal(
    'Lưu Mã Khôi Phục',
    `
      <div class="stack">
        <div class="warn-banner">
          <strong>Quan trọng:</strong> Dữ liệu được mã hóa hoàn toàn trên máy bạn. Nếu quên mật khẩu, chỉ có mã này mới mở lại được sổ. Hãy sao chép và cất ở nơi an toàn (Ghi chú khóa / iCloud Keychain / giấy).
        </div>
        <div class="recovery-box" id="onboarding-rec-key">${esc(recoveryKey)}</div>
        <button type="button" id="btn-copy-rec-key" class="btn btn-secondary">📋 Sao chép mã khôi phục</button>
        <label class="checkbox-row">
          <input type="checkbox" id="confirm-saved-rec">
          <span>Tôi đã lưu lại mã khôi phục này</span>
        </label>
        <button type="button" id="btn-finish-setup" class="btn btn-primary btn-lg" disabled>
          ${wantFaceId ? 'Tiếp tục &amp; Bật Face ID' : 'Vào sổ vay nợ'}
        </button>
      </div>
    `,
    (body) => {
      body.querySelector('#btn-copy-rec-key').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(recoveryKey);
          showToast('Đã sao chép mã khôi phục');
        } catch {
          showToast('Hãy chọn và sao chép thủ công mã ở trên', true);
        }
      });

      const cb = body.querySelector('#confirm-saved-rec');
      const btn = body.querySelector('#btn-finish-setup');
      cb.addEventListener('change', () => {
        btn.disabled = !cb.checked;
      });

      btn.addEventListener('click', async () => {
        if (wantFaceId) {
          try {
            state.meta = await VaultCrypto.enableFaceId(state.dek);
            showToast('Đã bật mở khóa bằng Face ID');
          } catch (err) {
            showToast(err.message + ' Bạn có thể bật lại trong Cài đặt.', true);
          }
        }
        closeModal();
        renderAllViews();
      });
    }
  );
}

// NAVIGATION & RENDERING
function updatePrivacyIcon() {
  const hidden = Boolean(state.ledger?.settings?.privacyMode);
  $('btn-privacy-toggle').textContent = hidden ? '🙈' : '👁️';
  $('btn-privacy-toggle').title = hidden ? 'Đang ẩn số tiền (bấm để hiện)' : 'Đang hiện số tiền (bấm để ẩn)';
}

function switchTab(tabName) {
  state.activeTab = tabName;
  const titles = {
    overview: 'Tổng quan',
    people: 'Sổ người',
    loans: 'Khoản vay',
    settings: 'Cài đặt'
  };
  $('header-title').textContent = titles[tabName] || 'Sổ Vay Nợ';

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  ['overview', 'people', 'loans', 'settings'].forEach((t) => {
    $(`view-${t}`).classList.toggle('hidden', t !== tabName);
  });

  renderActiveTab();
}

function renderAllViews() {
  applyTheme(state.ledger.settings.theme);
  updatePrivacyIcon();
  renderActiveTab();
}

function renderActiveTab() {
  if (!state.ledger) return;
  if (state.activeTab === 'overview') renderOverview();
  else if (state.activeTab === 'people') renderPeople();
  else if (state.activeTab === 'loans') renderLoans();
  else if (state.activeTab === 'settings') renderSettings();
}

function renderDualMoneyLines(vnd, jpy, priv, colorClass = '') {
  const parts = [];
  if (vnd !== 0 || jpy === 0) {
    parts.push(`<div class="amount-lg ${colorClass}">${formatMoney(vnd, 'VND', priv)}</div>`);
  }
  if (jpy !== 0) {
    parts.push(`<div class="amount-md ${colorClass}">${formatMoney(jpy, 'JPY', priv)}</div>`);
  }
  return parts.join('');
}

// VIEW 1: OVERVIEW
function renderOverview() {
  const priv = Boolean(state.ledger.settings.privacyMode);
  const rate = Number(state.ledger.settings.jpyToVndRate) || 0;
  const totals = computeDashboardTotals(state.ledger);
  const peopleById = new Map(state.ledger.people.map((p) => [p.id, p]));

  const hasJpyActivity = totals.lend.JPY !== 0 || totals.borrow.JPY !== 0;
  const estNetLine = hasJpyActivity && rate > 0
    ? `<div class="muted small">Quy đổi ước tính (1 ¥ = ${formatMoneyInput(rate, 'VND')} ₫): ${formatMoney(totals.estimatedVnd.net, 'VND', priv)}</div>`
    : '';

  const alertsHTML = totals.alerts.length
    ? totals.alerts.map(({ loan, metrics, person }) => `
        <div class="card row-between" data-open-person="${esc(loan.personId)}" style="cursor:pointer;">
          <div>
            <div class="row-gap">
              <strong>${esc(person.name)}</strong>
              <span class="badge ${loan.direction === 'lend' ? 'badge-lend' : 'badge-borrow'}">${loan.direction === 'lend' ? 'Cho vay' : 'Đi vay'}</span>
            </div>
            <div class="muted small">Hạn trả: ${formatDateVN(loan.dueDate)}</div>
            <div style="margin-top:4px;">${statusBadgeHTML(metrics)}</div>
          </div>
          <div style="text-align:right;">
            <div class="amount-md ${loan.direction === 'lend' ? 'val-lend' : 'val-borrow'}">
              ${formatMoney(metrics.remaining, loan.currency, priv)}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" data-pay-loan="${esc(loan.id)}" style="margin-top:6px;">Trả tiền</button>
          </div>
        </div>
      `).join('')
    : '';

  const recentLoans = state.ledger.loans
    .slice()
    .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''))
    .slice(0, 5);

  const recentHTML = recentLoans.length
    ? recentLoans.map((loan) => {
        const person = peopleById.get(loan.personId) || { name: 'Không rõ' };
        const m = computeLoanMetrics(loan, state.ledger.payments);
        return `
          <div class="card row-between" data-open-person="${esc(loan.personId)}" style="cursor:pointer;">
            <div>
              <div class="row-gap">
                <strong>${esc(person.name)}</strong>
                <span class="badge ${loan.direction === 'lend' ? 'badge-lend' : 'badge-borrow'}">${loan.direction === 'lend' ? 'Cho vay' : 'Đi vay'}</span>
                ${m.status === 'settled' ? '<span class="badge badge-settled">Xong</span>' : ''}
              </div>
              <div class="muted small">${formatDateVN(loan.loanDate)}${loan.note ? ' · ' + esc(loan.note) : ''}</div>
            </div>
            <div style="text-align:right;">
              <div class="amount-md ${loan.direction === 'lend' ? 'val-lend' : 'val-borrow'}">
                ${formatMoney(m.remaining > 0 ? m.remaining : m.principal, loan.currency, priv)}
              </div>
              ${m.remaining > 0 && m.paid > 0 ? `<div class="muted small">Đã trả ${formatMoney(m.paid, loan.currency, priv)}</div>` : ''}
            </div>
          </div>
        `;
      }).join('')
    : `
      <div class="empty-state">
        <div style="font-size:2rem;">📒</div>
        <strong>Chưa có khoản vay nợ nào</strong>
        <p class="muted small">Bấm "+ Thêm" để ghi nhận khoản cho vay hoặc đi vay đầu tiên bằng VND hoặc Yên Nhật.</p>
        <button type="button" class="btn btn-primary" id="btn-empty-add">+ Thêm khoản đầu tiên</button>
      </div>
    `;

  const container = $('view-overview');
  container.innerHTML = `
    <div class="hero-card">
      <div class="row-between">
        <span class="muted small" style="font-weight:600;">SỐ DƯ RÒNG (CHO VAY − ĐI VAY)</span>
        <span class="small" style="opacity:0.9;">${totals.activeLoans} khoản đang mở</span>
      </div>
      <div class="hero-amounts">
        <div class="hero-main-val">${totals.net.VND > 0 ? '+' : ''}${formatMoney(totals.net.VND, 'VND', priv)}</div>
        ${hasJpyActivity ? `<div class="hero-sub-val">${totals.net.JPY > 0 ? '+' : ''}${formatMoney(totals.net.JPY, 'JPY', priv)}</div>` : ''}
        ${estNetLine}
      </div>
    </div>

    <div class="summary-grid">
      <div class="summary-box">
        <div class="summary-label">Cho vay (Cần thu)</div>
        ${renderDualMoneyLines(totals.lend.VND, totals.lend.JPY, priv, 'val-lend')}
      </div>
      <div class="summary-box">
        <div class="summary-label">Đi vay (Cần trả)</div>
        ${renderDualMoneyLines(totals.borrow.VND, totals.borrow.JPY, priv, 'val-borrow')}
      </div>
    </div>

    ${alertsHTML ? `
      <div class="section-title">⏰ Sắp đến hạn &amp; Quá hạn (${totals.alerts.length})</div>
      <div class="list-card">${alertsHTML}</div>
    ` : ''}

    <div class="section-title">🕒 Cập nhật gần đây</div>
    <div class="list-card">${recentHTML}</div>
  `;

  container.querySelectorAll('[data-open-person]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-pay-loan]')) return;
      openPersonDetailModal(el.dataset.openPerson);
    });
  });
  container.querySelectorAll('[data-pay-loan]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPaymentModal(btn.dataset.payLoan);
    });
  });
  const emptyAdd = container.querySelector('#btn-empty-add');
  if (emptyAdd) emptyAdd.addEventListener('click', () => openLoanFormModal());
}

// VIEW 2: PEOPLE
function renderPeople() {
  const priv = Boolean(state.ledger.settings.privacyMode);
  const summaries = computePersonSummaries(state.ledger);
  const q = state.peopleSearch.trim().toLowerCase();

  const filtered = summaries.filter((s) => {
    if (q) {
      const matchName = (s.person.name || '').toLowerCase().includes(q);
      const matchPhone = (s.person.phone || '').toLowerCase().includes(q);
      if (!matchName && !matchPhone) return false;
    }
    if (state.peopleFilter === 'they_owe') return s.VND.net > 0 || s.JPY.net > 0;
    if (state.peopleFilter === 'i_owe') return s.VND.net < 0 || s.JPY.net < 0;
    if (state.peopleFilter === 'overdue') return s.overdueCount > 0;
    if (state.peopleFilter === 'settled') return s.activeCount === 0 && s.settledCount > 0;
    return true;
  });

  const filters = [
    { id: 'all', label: 'Tất cả' },
    { id: 'they_owe', label: 'Họ nợ mình' },
    { id: 'i_owe', label: 'Mình nợ họ' },
    { id: 'overdue', label: 'Quá hạn' },
    { id: 'settled', label: 'Đã xong' }
  ];

  const listHTML = filtered.length
    ? filtered.map((s) => {
        const balLines = [];
        if (s.VND.net !== 0) {
          balLines.push(`<div class="amount-md ${s.VND.net > 0 ? 'val-lend' : 'val-borrow'}">${s.VND.net > 0 ? '+' : ''}${formatMoney(s.VND.net, 'VND', priv)}</div>`);
        }
        if (s.JPY.net !== 0) {
          balLines.push(`<div class="amount-md ${s.JPY.net > 0 ? 'val-lend' : 'val-borrow'}">${s.JPY.net > 0 ? '+' : ''}${formatMoney(s.JPY.net, 'JPY', priv)}</div>`);
        }
        if (!balLines.length) {
          balLines.push('<div class="muted small">Đã cân bằng</div>');
        }

        const badges = [];
        if (s.overdueCount > 0) badges.push(`<span class="badge badge-overdue">${s.overdueCount} quá hạn</span>`);
        else if (s.dueSoonCount > 0) badges.push(`<span class="badge badge-warn">Sắp đến hạn</span>`);
        if (s.activeCount > 0) badges.push(`<span class="badge badge-settled">${s.activeCount} khoản mở</span>`);

        return `
          <div class="person-card" data-person-id="${esc(s.person.id)}">
            <div class="avatar">${esc(getInitials(s.person.name))}</div>
            <div class="person-info">
              <div class="person-name">${esc(s.person.name)}</div>
              ${s.person.phone ? `<div class="muted small">${esc(s.person.phone)}</div>` : ''}
              ${badges.length ? `<div class="row-gap" style="margin-top:4px;flex-wrap:wrap;">${badges.join('')}</div>` : ''}
            </div>
            <div class="person-balances">${balLines.join('')}</div>
          </div>
        `;
      }).join('')
    : `
      <div class="empty-state">
        <div style="font-size:1.8rem;">👥</div>
        <strong>Không có ai phù hợp</strong>
        <p class="muted small">Thử đổi bộ lọc hoặc bấm "+ Thêm" để tạo khoản vay mới.</p>
      </div>
    `;

  const container = $('view-people');
  container.innerHTML = `
    <input id="people-search-input" type="search" placeholder="🔍 Tìm theo tên hoặc SĐT..." value="${esc(state.peopleSearch)}">
    <div class="chips-row">
      ${filters.map((f) => `<button type="button" class="chip ${state.peopleFilter === f.id ? 'active' : ''}" data-pfilter="${f.id}">${f.label}</button>`).join('')}
    </div>
    <div class="list-card">${listHTML}</div>
  `;

  const searchInput = container.querySelector('#people-search-input');
  searchInput.addEventListener('input', (e) => {
    state.peopleSearch = e.target.value;
    const pos = e.target.selectionStart;
    renderPeople();
    const nextInput = $('view-people').querySelector('#people-search-input');
    nextInput.focus();
    nextInput.setSelectionRange(pos, pos);
  });

  container.querySelectorAll('[data-pfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.peopleFilter = btn.dataset.pfilter;
      renderPeople();
    });
  });

  container.querySelectorAll('[data-person-id]').forEach((card) => {
    card.addEventListener('click', () => openPersonDetailModal(card.dataset.personId));
  });
}

// VIEW 3: LOANS
function renderLoans() {
  const priv = Boolean(state.ledger.settings.privacyMode);
  const peopleById = new Map(state.ledger.people.map((p) => [p.id, p]));
  const q = state.loansSearch.trim().toLowerCase();

  const items = state.ledger.loans
    .map((loan) => ({
      loan,
      person: peopleById.get(loan.personId) || { name: 'Không rõ' },
      metrics: computeLoanMetrics(loan, state.ledger.payments)
    }))
    .filter(({ loan, person, metrics }) => {
      if (q) {
        const hitName = (person.name || '').toLowerCase().includes(q);
        const hitNote = (loan.note || '').toLowerCase().includes(q);
        if (!hitName && !hitNote) return false;
      }
      if (state.loansFilter === 'unpaid') return metrics.status !== 'settled';
      if (state.loansFilter === 'lend') return loan.direction === 'lend' && metrics.status !== 'settled';
      if (state.loansFilter === 'borrow') return loan.direction === 'borrow' && metrics.status !== 'settled';
      if (state.loansFilter === 'VND') return loan.currency === 'VND';
      if (state.loansFilter === 'JPY') return loan.currency === 'JPY';
      if (state.loansFilter === 'overdue') return metrics.status === 'overdue';
      if (state.loansFilter === 'settled') return metrics.status === 'settled';
      return true;
    })
    .sort((a, b) => (b.loan.loanDate || '').localeCompare(a.loan.loanDate || ''));

  const filters = [
    { id: 'unpaid', label: 'Chưa xong' },
    { id: 'all', label: 'Tất cả' },
    { id: 'lend', label: 'Cho vay' },
    { id: 'borrow', label: 'Đi vay' },
    { id: 'VND', label: 'VND (₫)' },
    { id: 'JPY', label: 'Yên (¥)' },
    { id: 'overdue', label: 'Quá hạn' },
    { id: 'settled', label: 'Đã xong' }
  ];

  const listHTML = items.length
    ? items.map(({ loan, person, metrics }) => renderLoanCardHTML(loan, person, metrics, priv)).join('')
    : `
      <div class="empty-state">
        <div style="font-size:1.8rem;">🧾</div>
        <strong>Chưa có khoản nào trong mục này</strong>
        <p class="muted small">Bấm "+ Thêm" để tạo khoản vay mới.</p>
      </div>
    `;

  const container = $('view-loans');
  container.innerHTML = `
    <input id="loans-search-input" type="search" placeholder="🔍 Tìm tên người hoặc ghi chú..." value="${esc(state.loansSearch)}">
    <div class="chips-row">
      ${filters.map((f) => `<button type="button" class="chip ${state.loansFilter === f.id ? 'active' : ''}" data-lfilter="${f.id}">${f.label}</button>`).join('')}
    </div>
    <div class="list-card">${listHTML}</div>
  `;

  const searchInput = container.querySelector('#loans-search-input');
  searchInput.addEventListener('input', (e) => {
    state.loansSearch = e.target.value;
    const pos = e.target.selectionStart;
    renderLoans();
    const nextInput = $('view-loans').querySelector('#loans-search-input');
    nextInput.focus();
    nextInput.setSelectionRange(pos, pos);
  });

  container.querySelectorAll('[data-lfilter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.loansFilter = btn.dataset.lfilter;
      renderLoans();
    });
  });

  bindLoanCardActions(container);
}

function renderLoanCardHTML(loan, person, metrics, priv, showPersonName = true) {
  const interestText = loan.interestRate > 0 && loan.interestUnit !== 'none'
    ? ` · Lãi ${loan.interestRate}%/${loan.interestUnit === 'month' ? 'tháng' : 'năm'} (+${formatMoney(metrics.interestAmount, loan.currency, priv)})`
    : '';

  return `
    <div class="card stack" style="gap:10px;">
      <div class="row-between" style="align-items:flex-start;">
        <div>
          <div class="row-gap" style="flex-wrap:wrap;">
            ${showPersonName ? `<strong>${esc(person.name)}</strong>` : ''}
            <span class="badge ${loan.direction === 'lend' ? 'badge-lend' : 'badge-borrow'}">${loan.direction === 'lend' ? 'Cho vay' : 'Đi vay'}</span>
            ${statusBadgeHTML(metrics)}
          </div>
          <div class="muted small" style="margin-top:4px;">
            Ngày: ${formatDateVN(loan.loanDate)}
            ${loan.dueDate ? ` · Hạn: ${formatDateVN(loan.dueDate)}` : ''}
            ${interestText}
          </div>
        </div>
        <div style="text-align:right;">
          <div class="amount-lg ${loan.direction === 'lend' ? 'val-lend' : 'val-borrow'}">
            ${formatMoney(metrics.remaining, loan.currency, priv)}
          </div>
          <div class="muted small">Gốc: ${formatMoney(metrics.principal, loan.currency, priv)}</div>
        </div>
      </div>

      ${metrics.paid > 0 || metrics.status === 'settled' ? `
        <div>
          <div class="row-between small muted" style="margin-bottom:4px;">
            <span>Đã trả: ${formatMoney(metrics.paid, loan.currency, priv)}</span>
            <span>${metrics.progress}%</span>
          </div>
          <div class="progress-bar">
            <div class="progress-fill ${loan.direction === 'borrow' ? 'borrow' : ''}" style="width:${metrics.progress}%;"></div>
          </div>
        </div>
      ` : ''}

      ${loan.note ? `<div class="small" style="background:var(--surface-alt);padding:8px 10px;border-radius:10px;">📝 ${esc(loan.note)}</div>` : ''}

      <div class="row-between">
        <div class="row-gap">
          ${metrics.remaining > 0 ? `<button type="button" class="btn btn-primary btn-sm" data-pay-loan="${esc(loan.id)}">Ghi nhận trả</button>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" data-edit-loan="${esc(loan.id)}">Sửa</button>
        </div>
        <button type="button" class="btn btn-danger btn-sm" data-del-loan="${esc(loan.id)}">Xóa</button>
      </div>
    </div>
  `;
}

function bindLoanCardActions(container, onAfterMutate) {
  container.querySelectorAll('[data-pay-loan]').forEach((btn) => {
    btn.addEventListener('click', () => openPaymentModal(btn.dataset.payLoan, onAfterMutate));
  });
  container.querySelectorAll('[data-edit-loan]').forEach((btn) => {
    btn.addEventListener('click', () => openLoanFormModal(btn.dataset.editLoan, null, onAfterMutate));
  });
  container.querySelectorAll('[data-del-loan]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Xóa khoản vay này và toàn bộ lịch sử trả góp của nó?')) return;
      const loanId = btn.dataset.delLoan;
      state.ledger.loans = state.ledger.loans.filter((l) => l.id !== loanId);
      state.ledger.payments = state.ledger.payments.filter((p) => p.loanId !== loanId);
      await persistLedger();
      showToast('Đã xóa khoản vay');
      renderAllViews();
      if (typeof onAfterMutate === 'function') onAfterMutate();
    });
  });
}

// VIEW 4: SETTINGS
function renderSettings() {
  const s = state.ledger.settings;
  const faceIdEnabled = Boolean(state.meta?.faceId?.credentialId);
  const bioSupported = state.biometricSupport.supported;

  const container = $('view-settings');
  container.innerHTML = `
    <div class="card stack">
      <div class="section-title" style="margin:0;">🔐 Bảo mật &amp; Face ID</div>

      <div class="setting-item">
        <div>
          <div style="font-weight:600;">Mở khóa bằng Face ID / Touch ID</div>
          <div class="muted small">
            ${bioSupported
              ? (faceIdEnabled ? 'Đang bật — mở nhanh không cần gõ mật khẩu' : 'Bật để mở khóa nhanh bằng khuôn mặt trên iPhone')
              : esc(state.biometricSupport.reason)}
          </div>
        </div>
        <label class="switch">
          <input id="toggle-faceid" type="checkbox" ${faceIdEnabled ? 'checked' : ''} ${!bioSupported && !faceIdEnabled ? 'disabled' : ''}>
          <span class="slider"></span>
        </label>
      </div>

      <div class="setting-item">
        <div>
          <div style="font-weight:600;">Tự động khóa khi rời app</div>
          <div class="muted small">Khóa lại sau thời gian ẩn app hoặc không thao tác</div>
        </div>
        <select id="sel-autolock" style="width:auto;min-width:138px;">
          <option value="0" ${s.autoLockSeconds === 0 ? 'selected' : ''}>Ngay lập tức</option>
          <option value="60" ${s.autoLockSeconds === 60 ? 'selected' : ''}>1 phút</option>
          <option value="300" ${s.autoLockSeconds === 300 ? 'selected' : ''}>5 phút</option>
          <option value="-1" ${s.autoLockSeconds === -1 ? 'selected' : ''}>Tắt</option>
        </select>
      </div>

      <div class="two-col">
        <button type="button" id="btn-change-pw" class="btn btn-secondary">🔑 Đổi mật khẩu</button>
        <button type="button" id="btn-regen-rec" class="btn btn-secondary">🛡️ Tạo mã khôi phục mới</button>
      </div>
    </div>

    <div class="card stack">
      <div class="section-title" style="margin:0;">💴 Tiền tệ &amp; Giao diện</div>

      <div class="setting-item">
        <div>
          <div style="font-weight:600;">Tỷ giá tham khảo (1 ¥ → ₫)</div>
          <div class="muted small">Dùng để ước tính tổng quy đổi ở Tổng quan</div>
        </div>
        <input id="input-rate" type="text" inputmode="numeric" value="${esc(s.jpyToVndRate ?? 165)}" style="width:110px;text-align:right;">
      </div>

      <div class="setting-item">
        <div>
          <div style="font-weight:600;">Giao diện (Sáng / Tối)</div>
        </div>
        <select id="sel-theme" style="width:auto;min-width:138px;">
          <option value="system" ${s.theme === 'system' ? 'selected' : ''}>Theo thiết bị</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>Sáng (Light)</option>
          <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Tối (Dark)</option>
        </select>
      </div>
    </div>

    <div class="card stack">
      <div class="section-title" style="margin:0;">💾 Sao lưu &amp; Khôi phục</div>
      <div class="muted small">Nên sao lưu định kỳ để phòng trường hợp đổi máy hoặc xóa dữ liệu Safari.</div>
      <button type="button" id="btn-export-enc" class="btn btn-primary">🔒 Xuất file sao lưu mã hóa (.json)</button>
      <div class="two-col">
        <button type="button" id="btn-export-plain" class="btn btn-secondary btn-sm">📄 Xuất JSON thuần</button>
        <button type="button" id="btn-export-csv" class="btn btn-secondary btn-sm">📊 Xuất Excel (CSV)</button>
      </div>
      <button type="button" id="btn-import-backup" class="btn btn-secondary">📥 Nhập dữ liệu từ file sao lưu (.json)</button>
    </div>

    <div class="card stack">
      <div class="section-title" style="margin:0;">📱 Cài như App lên iPhone</div>
      <div class="muted small">
        1. Mở web này bằng <strong>Safari</strong> trên iPhone (qua link HTTPS).<br>
        2. Bấm nút <strong>Chia sẻ (Share ⬆️)</strong> ở thanh dưới.<br>
        3. Chọn <strong>Thêm vào MH chính (Add to Home Screen)</strong> để mở toàn màn hình, dùng offline và bật Face ID mượt nhất.
      </div>
    </div>

    <div class="card">
      <button type="button" id="btn-reset-all" class="btn btn-danger" style="width:100%;">🗑️ Xóa toàn bộ dữ liệu &amp; đặt lại từ đầu</button>
    </div>
  `;

  container.querySelector('#toggle-faceid').addEventListener('change', async (e) => {
    const wantOn = e.target.checked;
    try {
      if (wantOn) {
        state.meta = await VaultCrypto.enableFaceId(state.dek);
        showToast('Đã bật mở khóa bằng Face ID');
      } else {
        state.meta = await VaultCrypto.disableFaceId();
        showToast('Đã tắt Face ID');
      }
    } catch (err) {
      e.target.checked = !wantOn;
      showToast(err.message, true);
    }
    renderSettings();
  });

  container.querySelector('#sel-autolock').addEventListener('change', async (e) => {
    state.ledger.settings.autoLockSeconds = Number(e.target.value);
    await persistLedger();
    resetIdleTimer();
    showToast('Đã lưu thời gian tự động khóa');
  });

  container.querySelector('#input-rate').addEventListener('change', async (e) => {
    const val = parseMoneyInput(e.target.value);
    state.ledger.settings.jpyToVndRate = val;
    e.target.value = val;
    await persistLedger();
    showToast('Đã cập nhật tỷ giá tham khảo');
  });

  container.querySelector('#sel-theme').addEventListener('change', async (e) => {
    state.ledger.settings.theme = e.target.value;
    applyTheme(e.target.value);
    await persistLedger();
  });

  container.querySelector('#btn-change-pw').addEventListener('click', openChangePasswordModal);
  container.querySelector('#btn-regen-rec').addEventListener('click', openRegenRecoveryModal);
  container.querySelector('#btn-export-enc').addEventListener('click', openExportEncryptedModal);
  container.querySelector('#btn-export-plain').addEventListener('click', () => {
    if (!confirm('File JSON thuần KHÔNG được mã hóa (ai mở file cũng đọc được). Bạn chắc chắn muốn xuất?')) return;
    downloadFile(
      `so-vay-no-plain-${todayISO()}.json`,
      JSON.stringify(state.ledger, null, 2),
      'application/json'
    );
    showToast('Đã xuất file JSON thuần');
  });
  container.querySelector('#btn-export-csv').addEventListener('click', () => {
    const csv = exportLedgerCSV(state.ledger);
    downloadFile(`so-vay-no-${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Đã xuất file CSV cho Excel');
  });
  container.querySelector('#btn-import-backup').addEventListener('click', () => {
    $('import-file-input').value = '';
    $('import-file-input').click();
  });
  container.querySelector('#btn-reset-all').addEventListener('click', async () => {
    if (!confirm('CẢNH BÁO: Toàn bộ sổ vay nợ và mật khẩu trên máy sẽ bị xóa vĩnh viễn. Tiếp tục?')) return;
    if (!confirm('Xác nhận lần cuối: Bạn đã sao lưu dữ liệu trước khi xóa chưa?')) return;
    await Storage.clearAll();
    lockApp('Đã xóa toàn bộ dữ liệu');
  });
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// MODALS: LOAN FORM, PAYMENT, PERSON DETAIL, SECURITY
function openLoanFormModal(editLoanId = null, prefillPersonId = null, onAfterMutate = null) {
  const existingLoan = editLoanId ? state.ledger.loans.find((l) => l.id === editLoanId) : null;
  const people = state.ledger.people.slice().sort((a, b) => a.name.localeCompare(b.name, 'vi'));

  const initialDir = existingLoan ? existingLoan.direction : 'lend';
  const initialCur = existingLoan ? existingLoan.currency : 'VND';
  const initialPersonId = existingLoan ? existingLoan.personId : (prefillPersonId || (people.length ? people[0].id : '__new__'));

  const personOptionsHTML = [
    ...people.map((p) => `<option value="${esc(p.id)}" ${p.id === initialPersonId ? 'selected' : ''}>${esc(p.name)}${p.phone ? ' (' + esc(p.phone) + ')' : ''}</option>`),
    `<option value="__new__" ${initialPersonId === '__new__' ? 'selected' : ''}>+ Thêm người mới...</option>`
  ].join('');

  openModal(
    existingLoan ? 'Sửa khoản vay' : 'Thêm khoản vay / nợ',
    `
      <form id="loan-form" class="stack">
        <div class="field">
          <label>Loại giao dịch</label>
          <div class="segmented">
            <button type="button" class="seg-btn lend ${initialDir === 'lend' ? 'active' : ''}" data-dir="lend">Cho vay (Thu về)</button>
            <button type="button" class="seg-btn borrow ${initialDir === 'borrow' ? 'active' : ''}" data-dir="borrow">Đi vay (Phải trả)</button>
          </div>
          <input type="hidden" id="lf-direction" value="${initialDir}">
        </div>

        <div class="field">
          <label for="lf-person-select">Người liên quan</label>
          <select id="lf-person-select">${personOptionsHTML}</select>
        </div>

        <div id="lf-new-person-fields" class="stack ${initialPersonId === '__new__' ? '' : 'hidden'}">
          <div class="two-col">
            <div class="field">
              <label for="lf-person-name">Tên người *</label>
              <input id="lf-person-name" type="text" placeholder="VD: Anh Minh">
            </div>
            <div class="field">
              <label for="lf-person-phone">SĐT (tùy chọn)</label>
              <input id="lf-person-phone" type="tel" placeholder="09xx...">
            </div>
          </div>
        </div>

        <div class="field">
          <label>Loại tiền &amp; Số tiền gốc</label>
          <div class="segmented" style="margin-bottom:6px;">
            <button type="button" class="seg-btn ${initialCur === 'VND' ? 'active' : ''}" data-cur="VND">VND (₫)</button>
            <button type="button" class="seg-btn ${initialCur === 'JPY' ? 'active' : ''}" data-cur="JPY">Yên Nhật (¥)</button>
          </div>
          <input type="hidden" id="lf-currency" value="${initialCur}">
          <input id="lf-amount" type="text" inputmode="numeric" placeholder="VD: 1.000.000" value="${existingLoan ? formatMoneyInput(existingLoan.principal, initialCur) : ''}" required>
        </div>

        <div class="two-col">
          <div class="field">
            <label for="lf-loan-date">Ngày vay</label>
            <input id="lf-loan-date" type="date" value="${existingLoan ? esc(existingLoan.loanDate) : todayISO()}" required>
          </div>
          <div class="field">
            <label for="lf-due-date">Hạn trả (tùy chọn)</label>
            <input id="lf-due-date" type="date" value="${existingLoan ? esc(existingLoan.dueDate || '') : ''}">
          </div>
        </div>

        <div class="two-col">
          <div class="field">
            <label for="lf-interest-unit">Lãi suất (tùy chọn)</label>
            <select id="lf-interest-unit">
              <option value="none" ${(!existingLoan || existingLoan.interestUnit === 'none') ? 'selected' : ''}>Không tính lãi</option>
              <option value="month" ${existingLoan?.interestUnit === 'month' ? 'selected' : ''}>Lãi % / tháng</option>
              <option value="year" ${existingLoan?.interestUnit === 'year' ? 'selected' : ''}>Lãi % / năm</option>
            </select>
          </div>
          <div class="field">
            <label for="lf-interest-rate">Mức lãi (%)</label>
            <input id="lf-interest-rate" type="number" step="0.1" min="0" placeholder="0" value="${existingLoan?.interestRate || ''}" ${(!existingLoan || existingLoan.interestUnit === 'none') ? 'disabled' : ''}>
          </div>
        </div>

        <div class="field">
          <label for="lf-note">Ghi chú</label>
          <textarea id="lf-note" placeholder="VD: Vay tiền cọc nhà, chuyển khoản Vietcombank...">${existingLoan ? esc(existingLoan.note || '') : ''}</textarea>
        </div>

        <button type="submit" class="btn btn-primary btn-lg">${existingLoan ? 'Lưu thay đổi' : 'Lưu khoản vay'}</button>
      </form>
    `,
    (body) => {
      const dirInput = body.querySelector('#lf-direction');
      body.querySelectorAll('[data-dir]').forEach((btn) => {
        btn.addEventListener('click', () => {
          dirInput.value = btn.dataset.dir;
          body.querySelectorAll('[data-dir]').forEach((b) => b.classList.toggle('active', b === btn));
        });
      });

      const curInput = body.querySelector('#lf-currency');
      const amountInput = body.querySelector('#lf-amount');
      body.querySelectorAll('[data-cur]').forEach((btn) => {
        btn.addEventListener('click', () => {
          curInput.value = btn.dataset.cur;
          body.querySelectorAll('[data-cur]').forEach((b) => b.classList.toggle('active', b === btn));
          amountInput.value = formatMoneyInput(amountInput.value, curInput.value);
          amountInput.placeholder = curInput.value === 'JPY' ? 'VD: 50,000' : 'VD: 1.000.000';
        });
      });

      amountInput.addEventListener('input', () => {
        amountInput.value = formatMoneyInput(amountInput.value, curInput.value);
      });

      const personSelect = body.querySelector('#lf-person-select');
      const newPersonBox = body.querySelector('#lf-new-person-fields');
      const nameInput = body.querySelector('#lf-person-name');
      personSelect.addEventListener('change', () => {
        const isNew = personSelect.value === '__new__';
        newPersonBox.classList.toggle('hidden', !isNew);
        if (isNew) nameInput.focus();
      });

      const intUnit = body.querySelector('#lf-interest-unit');
      const intRate = body.querySelector('#lf-interest-rate');
      intUnit.addEventListener('change', () => {
        intRate.disabled = intUnit.value === 'none';
        if (intUnit.value === 'none') intRate.value = '';
      });

      body.querySelector('#loan-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const principal = parseMoneyInput(amountInput.value);
        if (principal <= 0) {
          showToast('Vui lòng nhập số tiền lớn hơn 0', true);
          return;
        }

        let personId = personSelect.value;
        if (personId === '__new__') {
          const name = nameInput.value.trim();
          if (!name) {
            showToast('Vui lòng nhập tên người vay/cho vay', true);
            nameInput.focus();
            return;
          }
          const phone = body.querySelector('#lf-person-phone').value.trim();
          const newPerson = {
            id: newId('per'),
            name,
            phone,
            note: '',
            createdAt: new Date().toISOString()
          };
          state.ledger.people.push(newPerson);
          personId = newPerson.id;
        }

        const unit = intUnit.value;
        const rate = unit === 'none' ? 0 : Math.max(0, Number(intRate.value) || 0);
        const now = new Date().toISOString();

        if (existingLoan) {
          Object.assign(existingLoan, {
            personId,
            direction: dirInput.value,
            currency: curInput.value,
            principal,
            interestUnit: unit,
            interestRate: rate,
            loanDate: body.querySelector('#lf-loan-date').value,
            dueDate: body.querySelector('#lf-due-date').value,
            note: body.querySelector('#lf-note').value.trim(),
            updatedAt: now
          });
          showToast('Đã cập nhật khoản vay');
        } else {
          state.ledger.loans.push({
            id: newId('loan'),
            personId,
            direction: dirInput.value,
            currency: curInput.value,
            principal,
            interestUnit: unit,
            interestRate: rate,
            loanDate: body.querySelector('#lf-loan-date').value,
            dueDate: body.querySelector('#lf-due-date').value,
            note: body.querySelector('#lf-note').value.trim(),
            createdAt: now,
            updatedAt: now
          });
          showToast('Đã lưu khoản vay mới');
        }

        await persistLedger();
        closeModal();
        renderAllViews();
        if (typeof onAfterMutate === 'function') onAfterMutate();
      });
    }
  );
}

function openPaymentModal(loanId, onAfterMutate = null) {
  const loan = state.ledger.loans.find((l) => l.id === loanId);
  if (!loan) return;
  const person = state.ledger.people.find((p) => p.id === loan.personId) || { name: 'Không rõ' };
  const metrics = computeLoanMetrics(loan, state.ledger.payments);

  openModal(
    'Ghi nhận thanh toán',
    `
      <form id="payment-form" class="stack">
        <div class="info-banner">
          <strong>${esc(person.name)}</strong> (${loan.direction === 'lend' ? 'Cho vay' : 'Đi vay'})<br>
          Còn lại cần thanh toán: <strong>${formatMoney(metrics.remaining, loan.currency, false)}</strong>
        </div>

        <div class="field">
          <div class="row-between">
            <label for="pf-amount">Số tiền trả (${loan.currency === 'JPY' ? '¥' : '₫'})</label>
            <div class="row-gap">
              <button type="button" class="btn btn-secondary btn-sm" id="pf-half">50%</button>
              <button type="button" class="btn btn-secondary btn-sm" id="pf-full">Trả hết</button>
            </div>
          </div>
          <input id="pf-amount" type="text" inputmode="numeric" value="${formatMoneyInput(metrics.remaining, loan.currency)}" required>
        </div>

        <div class="field">
          <label for="pf-date">Ngày thanh toán</label>
          <input id="pf-date" type="date" value="${todayISO()}" required>
        </div>

        <div class="field">
          <label for="pf-note">Ghi chú (tùy chọn)</label>
          <input id="pf-note" type="text" placeholder="VD: Trả đợt 1 qua chuyển khoản">
        </div>

        <button type="submit" class="btn btn-primary btn-lg">Xác nhận thanh toán</button>
      </form>
    `,
    (body) => {
      const amountEl = body.querySelector('#pf-amount');
      amountEl.addEventListener('input', () => {
        amountEl.value = formatMoneyInput(amountEl.value, loan.currency);
      });
      body.querySelector('#pf-half').addEventListener('click', () => {
        amountEl.value = formatMoneyInput(Math.max(1, Math.round(metrics.remaining / 2)), loan.currency);
      });
      body.querySelector('#pf-full').addEventListener('click', () => {
        amountEl.value = formatMoneyInput(metrics.remaining, loan.currency);
      });

      body.querySelector('#payment-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const amount = parseMoneyInput(amountEl.value);
        if (amount <= 0) {
          showToast('Số tiền phải lớn hơn 0', true);
          return;
        }
        state.ledger.payments.push({
          id: newId('pay'),
          loanId: loan.id,
          amount,
          date: body.querySelector('#pf-date').value,
          note: body.querySelector('#pf-note').value.trim(),
          createdAt: new Date().toISOString()
        });
        loan.updatedAt = new Date().toISOString();
        await persistLedger();
        showToast('Đã ghi nhận thanh toán');
        closeModal();
        renderAllViews();
        if (typeof onAfterMutate === 'function') onAfterMutate();
      });
    }
  );
}

function openPersonDetailModal(personId) {
  const person = state.ledger.people.find((p) => p.id === personId);
  if (!person) return;
  const priv = Boolean(state.ledger.settings.privacyMode);
  const summary = computePersonSummaries(state.ledger).find((s) => s.person.id === personId);
  const personLoans = state.ledger.loans
    .filter((l) => l.personId === personId)
    .map((loan) => ({ loan, metrics: computeLoanMetrics(loan, state.ledger.payments) }))
    .sort((a, b) => {
      if (a.metrics.status === 'settled' && b.metrics.status !== 'settled') return 1;
      if (a.metrics.status !== 'settled' && b.metrics.status === 'settled') return -1;
      return (b.loan.loanDate || '').localeCompare(a.loan.loanDate || '');
    });

  const loansHTML = personLoans.length
    ? personLoans.map(({ loan, metrics }) => {
        const payHistoryHTML = metrics.payments.length
          ? `
            <div class="stack" style="gap:6px;padding-top:6px;border-top:1px dashed var(--border);">
              <div class="muted small" style="font-weight:600;">Lịch sử trả (${metrics.payments.length} lần)</div>
              ${metrics.payments.map((p) => `
                <div class="row-between small">
                  <span>${formatDateVN(p.date)}${p.note ? ' · ' + esc(p.note) : ''}</span>
                  <span class="row-gap">
                    <strong>${formatMoney(p.amount, loan.currency, priv)}</strong>
                    <button type="button" class="btn btn-danger btn-sm" style="padding:2px 8px;font-size:0.75rem;" data-del-pay="${esc(p.id)}">✕</button>
                  </span>
                </div>
              `).join('')}
            </div>
          `
          : '';
        return `
          <div class="stack" style="gap:8px;">
            ${renderLoanCardHTML(loan, person, metrics, priv, false)}
            ${payHistoryHTML}
          </div>
        `;
      }).join('')
    : '<div class="muted small">Chưa có khoản vay nào với người này.</div>';

  openModal(
    person.name,
    `
      <div class="stack">
        <div class="card" style="background:var(--surface-alt);box-shadow:none;">
          <div class="row-between">
            <div>
              <div style="font-weight:700;font-size:1.05rem;">${esc(person.name)}</div>
              ${person.phone ? `<a href="tel:${esc(person.phone)}" class="small" style="color:var(--primary);text-decoration:none;">📞 ${esc(person.phone)}</a>` : '<div class="muted small">Chưa có SĐT</div>'}
            </div>
            <div class="row-gap">
              <button type="button" id="pd-edit-person" class="btn btn-secondary btn-sm">Sửa tên</button>
              <button type="button" id="pd-del-person" class="btn btn-danger btn-sm">Xóa</button>
            </div>
          </div>
          <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);" class="two-col">
            <div>
              <div class="muted small">Số dư VND</div>
              <div class="amount-md ${summary?.VND.net >= 0 ? 'val-lend' : 'val-borrow'}">
                ${summary?.VND.net > 0 ? '+' : ''}${formatMoney(summary?.VND.net || 0, 'VND', priv)}
              </div>
            </div>
            <div>
              <div class="muted small">Số dư Yên (¥)</div>
              <div class="amount-md ${summary?.JPY.net >= 0 ? 'val-lend' : 'val-borrow'}">
                ${summary?.JPY.net > 0 ? '+' : ''}${formatMoney(summary?.JPY.net || 0, 'JPY', priv)}
              </div>
            </div>
          </div>
        </div>

        <button type="button" id="pd-add-loan" class="btn btn-primary">+ Thêm khoản với ${esc(person.name)}</button>
        <div class="section-title">Danh sách khoản vay (${personLoans.length})</div>
        <div class="list-card" id="pd-loans-list">${loansHTML}</div>
      </div>
    `,
    (body) => {
      body.querySelector('#pd-add-loan').addEventListener('click', () => {
        openLoanFormModal(null, personId, () => openPersonDetailModal(personId));
      });
      body.querySelector('#pd-edit-person').addEventListener('click', () => {
        openEditPersonModal(personId);
      });
      body.querySelector('#pd-del-person').addEventListener('click', async () => {
        if (!confirm(`Xóa "${person.name}" và toàn bộ khoản vay liên quan?`)) return;
        const loanIds = new Set(state.ledger.loans.filter((l) => l.personId === personId).map((l) => l.id));
        state.ledger.people = state.ledger.people.filter((p) => p.id !== personId);
        state.ledger.loans = state.ledger.loans.filter((l) => l.personId !== personId);
        state.ledger.payments = state.ledger.payments.filter((p) => !loanIds.has(p.loanId));
        await persistLedger();
        closeModal();
        showToast('Đã xóa người khỏi sổ');
        renderAllViews();
      });

      bindLoanCardActions(body, () => {
        if (state.ledger.people.some((p) => p.id === personId)) {
          openPersonDetailModal(personId);
        }
      });

      body.querySelectorAll('[data-del-pay]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('Xóa lần thanh toán này?')) return;
          const payId = btn.dataset.delPay;
          state.ledger.payments = state.ledger.payments.filter((p) => p.id !== payId);
          await persistLedger();
          showToast('Đã xóa lần thanh toán');
          renderAllViews();
          openPersonDetailModal(personId);
        });
      });
    }
  );
}

function openEditPersonModal(personId) {
  const person = state.ledger.people.find((p) => p.id === personId);
  if (!person) return;
  openModal(
    'Sửa thông tin',
    `
      <form id="edit-person-form" class="stack">
        <div class="field">
          <label for="ep-name">Tên</label>
          <input id="ep-name" type="text" value="${esc(person.name)}" required>
        </div>
        <div class="field">
          <label for="ep-phone">Số điện thoại</label>
          <input id="ep-phone" type="tel" value="${esc(person.phone || '')}">
        </div>
        <button type="submit" class="btn btn-primary btn-lg">Lưu</button>
      </form>
    `,
    (body) => {
      body.querySelector('#edit-person-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = body.querySelector('#ep-name').value.trim();
        if (!name) return;
        person.name = name;
        person.phone = body.querySelector('#ep-phone').value.trim();
        await persistLedger();
        showToast('Đã cập nhật thông tin');
        renderAllViews();
        openPersonDetailModal(personId);
      });
    }
  );
}

function openChangePasswordModal() {
  openModal(
    'Đổi mật khẩu chính',
    `
      <form id="change-pw-form" class="stack">
        <div class="field">
          <label for="cp-old">Mật khẩu hiện tại</label>
          <input id="cp-old" type="password" autocomplete="current-password" required>
        </div>
        <div class="field">
          <label for="cp-new">Mật khẩu mới (ít nhất 4 ký tự)</label>
          <input id="cp-new" type="password" autocomplete="new-password" minlength="4" required>
        </div>
        <div class="field">
          <label for="cp-confirm">Nhập lại mật khẩu mới</label>
          <input id="cp-confirm" type="password" autocomplete="new-password" minlength="4" required>
        </div>
        <div id="cp-error" class="error-text hidden"></div>
        <button type="submit" class="btn btn-primary btn-lg">Cập nhật mật khẩu</button>
      </form>
    `,
    (body) => {
      body.querySelector('#change-pw-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = body.querySelector('#cp-error');
        errEl.classList.add('hidden');
        const oldPw = body.querySelector('#cp-old').value;
        const newPw = body.querySelector('#cp-new').value;
        const confirmPw = body.querySelector('#cp-confirm').value;
        if (newPw !== confirmPw) {
          errEl.textContent = 'Mật khẩu mới nhập lại chưa khớp.';
          errEl.classList.remove('hidden');
          return;
        }
        try {
          const res = await VaultCrypto.changePassword(oldPw, newPw);
          state.dek = res.dek;
          state.meta = res.meta;
          closeModal();
          showToast('Đã đổi mật khẩu thành công');
        } catch (err) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
      });
    }
  );
}

function openRegenRecoveryModal() {
  openModal(
    'Tạo mã khôi phục mới',
    `
      <form id="regen-rec-form" class="stack">
        <div class="info-banner">Nhập mật khẩu hiện tại để tạo mã khôi phục mới (mã cũ sẽ hết hiệu lực).</div>
        <div class="field">
          <label for="rr-pw">Mật khẩu hiện tại</label>
          <input id="rr-pw" type="password" required>
        </div>
        <div id="rr-error" class="error-text hidden"></div>
        <button type="submit" class="btn btn-primary btn-lg">Tạo mã mới</button>
      </form>
    `,
    (body) => {
      body.querySelector('#regen-rec-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = body.querySelector('#rr-error');
        errEl.classList.add('hidden');
        try {
          const newKey = await VaultCrypto.regenerateRecoveryKey(body.querySelector('#rr-pw').value);
          state.meta = await Storage.getMeta();
          openModal(
            'Mã khôi phục mới',
            `
              <div class="stack">
                <div class="recovery-box">${esc(newKey)}</div>
                <button type="button" id="btn-copy-new-rec" class="btn btn-primary">📋 Sao chép mã</button>
              </div>
            `,
            (b2) => {
              b2.querySelector('#btn-copy-new-rec').addEventListener('click', async () => {
                await navigator.clipboard.writeText(newKey).catch(() => {});
                showToast('Đã sao chép mã khôi phục');
              });
            }
          );
        } catch (err) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
      });
    }
  );
}

function openExportEncryptedModal() {
  openModal(
    'Xuất sao lưu mã hóa',
    `
      <form id="export-enc-form" class="stack">
        <div class="info-banner">Đặt mật khẩu dùng để khóa file sao lưu này (có thể nhập giống mật khẩu mở sổ).</div>
        <div class="field">
          <label for="ee-pw">Mật khẩu bảo vệ file sao lưu</label>
          <input id="ee-pw" type="password" minlength="4" required placeholder="Ít nhất 4 ký tự">
        </div>
        <button type="submit" class="btn btn-primary btn-lg">Tải file sao lưu (.json)</button>
      </form>
    `,
    (body) => {
      body.querySelector('#export-enc-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const pw = body.querySelector('#ee-pw').value;
        const jsonStr = await VaultCrypto.encryptBackupJSON(state.ledger, pw);
        downloadFile(`so-vay-no-backup-${todayISO()}.json`, jsonStr, 'application/json');
        closeModal();
        showToast('Đã xuất file sao lưu mã hóa');
      });
    }
  );
}

function openImportConfirmModal(parsedData, isEncrypted) {
  const showModeChoice = (dataObj) => {
    const incoming = normalizeLedger(dataObj);
    openModal(
      'Nhập dữ liệu sao lưu',
      `
        <div class="stack">
          <div class="info-banner">
            Tìm thấy <strong>${incoming.people.length} người</strong> và <strong>${incoming.loans.length} khoản vay</strong> trong file sao lưu.
          </div>
          <button type="button" id="imp-merge" class="btn btn-primary">➕ Gộp thêm vào sổ hiện tại</button>
          <button type="button" id="imp-replace" class="btn btn-danger">♻️ Ghi đè toàn bộ sổ hiện tại</button>
        </div>
      `,
      (body) => {
        body.querySelector('#imp-merge').addEventListener('click', async () => {
          state.ledger = mergeOrReplaceLedger(state.ledger, incoming, 'merge');
          await persistLedger();
          closeModal();
          renderAllViews();
          showToast('Đã gộp dữ liệu sao lưu');
        });
        body.querySelector('#imp-replace').addEventListener('click', async () => {
          if (!confirm('Ghi đè toàn bộ dữ liệu hiện tại bằng file sao lưu?')) return;
          state.ledger = mergeOrReplaceLedger(state.ledger, incoming, 'replace');
          await persistLedger();
          closeModal();
          renderAllViews();
          showToast('Đã khôi phục toàn bộ dữ liệu');
        });
      }
    );
  };

  if (!isEncrypted) {
    showModeChoice(parsedData);
    return;
  }

  openModal(
    'Giải mã file sao lưu',
    `
      <form id="import-dec-form" class="stack">
        <div class="field">
          <label for="id-pw">Nhập mật khẩu của file sao lưu này</label>
          <input id="id-pw" type="password" required>
        </div>
        <div id="id-error" class="error-text hidden"></div>
        <button type="submit" class="btn btn-primary btn-lg">Giải mã &amp; Tiếp tục</button>
      </form>
    `,
    (body) => {
      body.querySelector('#import-dec-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = body.querySelector('#id-error');
        errEl.classList.add('hidden');
        try {
          const decrypted = await VaultCrypto.decryptBackupJSON(parsedData, body.querySelector('#id-pw').value);
          showModeChoice(decrypted);
        } catch (err) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
      });
    }
  );
}

// INITIALIZATION & EVENT WIRING
function bindStaticListeners() {
  document.querySelectorAll('.toggle-pw').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.target);
      const isPw = target.type === 'password';
      target.type = isPw ? 'text' : 'password';
      btn.textContent = isPw ? '🙈' : '👁️';
    });
  });

  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('setup-error');
    errEl.classList.add('hidden');
    const pw = $('setup-password').value;
    const confirmPw = $('setup-password-confirm').value;
    if (pw.length < 4) {
      errEl.textContent = 'Mật khẩu cần ít nhất 4 ký tự.';
      errEl.classList.remove('hidden');
      return;
    }
    if (pw !== confirmPw) {
      errEl.textContent = 'Hai lần nhập mật khẩu chưa khớp.';
      errEl.classList.remove('hidden');
      return;
    }

    const wantFaceId = state.biometricSupport.supported && $('setup-faceid-check').checked;
    const initialData = createEmptyLedger();
    const { dek, meta, recoveryKey } = await VaultCrypto.setupNewVault(pw, initialData);
    enterApp(dek, initialData, meta);
    showRecoveryKeyOnboardingModal(recoveryKey, wantFaceId);
  });

  $('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('unlock-error');
    errEl.classList.add('hidden');
    try {
      const { dek, data, meta } = await VaultCrypto.unlockWithPassword($('unlock-password').value);
      enterApp(dek, data, meta);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('btn-faceid-unlock').addEventListener('click', async () => {
    const errEl = $('unlock-error');
    errEl.classList.add('hidden');
    try {
      const { dek, data, meta } = await VaultCrypto.unlockWithFaceId();
      enterApp(dek, data, meta);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('btn-show-recovery').addEventListener('click', () => {
    $('unlock-panel').classList.add('hidden');
    $('recovery-form').classList.remove('hidden');
  });

  $('btn-back-unlock').addEventListener('click', () => {
    $('recovery-form').classList.add('hidden');
    $('unlock-panel').classList.remove('hidden');
  });

  $('recovery-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('recovery-error');
    errEl.classList.add('hidden');
    try {
      const res = await VaultCrypto.resetPasswordWithRecovery(
        $('recovery-code').value,
        $('recovery-new-password').value
      );
      enterApp(res.dek, res.data, res.meta);
      showRecoveryKeyOnboardingModal(res.newRecoveryKey, false);
      showToast('Đã khôi phục sổ & đổi mật khẩu');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-privacy-toggle').addEventListener('click', async () => {
    if (!state.ledger) return;
    state.ledger.settings.privacyMode = !state.ledger.settings.privacyMode;
    await persistLedger();
    renderAllViews();
  });

  $('btn-quick-lock').addEventListener('click', () => lockApp('Đã khóa sổ'));
  $('btn-add-loan-top').addEventListener('click', () => openLoanFormModal());

  $('modal-close').addEventListener('click', closeModal);
  $('modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('modal-overlay')) closeModal();
  });

  $('import-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const isEncrypted = parsed?.format === 'sovayno-encrypted-v1';
      if (!isEncrypted && !Array.isArray(parsed?.loans)) {
        throw new Error('File không đúng định dạng Sổ Vay Nợ.');
      }
      openImportConfirmModal(parsed, isEncrypted);
    } catch (err) {
      showToast(err.message || 'Không đọc được file sao lưu', true);
    }
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.ledger?.settings?.theme === 'system') applyTheme('system');
  });
}

async function boot() {
  applyTheme('system');
  bindStaticListeners();
  setupAutoLockListeners();

  if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  await renderAuthScreen();
}

boot();
