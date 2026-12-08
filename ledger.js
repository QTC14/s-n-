export function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function newId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

export function createEmptyLedger() {
  return {
    version: 1,
    settings: {
      theme: 'system',
      autoLockSeconds: 60,
      privacyMode: false,
      jpyToVndRate: 165
    },
    people: [],
    loans: [],
    payments: []
  };
}

export function normalizeLedger(raw) {
  const base = createEmptyLedger();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {})
    },
    people: Array.isArray(raw.people) ? raw.people : [],
    loans: Array.isArray(raw.loans) ? raw.loans : [],
    payments: Array.isArray(raw.payments) ? raw.payments : []
  };
}

export function parseMoneyInput(val) {
  const digits = String(val ?? '').replace(/[^\d]/g, '');
  return digits ? Number(digits) : 0;
}

export function formatMoneyInput(val, currency = 'VND') {
  const num = parseMoneyInput(val);
  if (!num) return '';
  if (currency === 'JPY') {
    return new Intl.NumberFormat('en-US').format(num);
  }
  return new Intl.NumberFormat('vi-VN').format(num);
}

export function formatMoney(amount, currency = 'VND', privacyMode = false) {
  const sym = currency === 'JPY' ? '¥' : '₫';
  if (privacyMode) {
    return currency === 'JPY' ? '¥••••••' : '•••••• ₫';
  }
  const rounded = Math.round(Number(amount) || 0);
  const absFormatted = currency === 'JPY'
    ? new Intl.NumberFormat('en-US').format(Math.abs(rounded))
    : new Intl.NumberFormat('vi-VN').format(Math.abs(rounded));
  const sign = rounded < 0 ? '-' : '';
  return currency === 'JPY' ? `${sign}¥${absFormatted}` : `${sign}${absFormatted} ${sym}`;
}

export function formatDateVN(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return '';
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function daysBetween(startISO, endISO) {
  if (!startISO || !endISO) return 0;
  const [y1, m1, d1] = startISO.split('-').map(Number);
  const [y2, m2, d2] = endISO.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / 86400000);
}

function calcSimpleInterest(principal, rate, unit, startISO, endISO) {
  if (!rate || rate <= 0 || !unit || unit === 'none') return 0;
  const days = Math.max(0, daysBetween(startISO, endISO));
  if (days === 0) return 0;
  if (unit === 'month') {
    return Math.round(principal * (rate / 100) * (days / 30));
  }
  if (unit === 'year') {
    return Math.round(principal * (rate / 100) * (days / 365));
  }
  return 0;
}

export function computeLoanMetrics(loan, allPayments, asOf = todayISO()) {
  const principal = Math.round(Number(loan.principal) || 0);
  const rate = Number(loan.interestRate) || 0;
  const unit = loan.interestUnit || 'none';

  const loanPayments = (allPayments || [])
    .filter((p) => p.loanId === loan.id)
    .slice()
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  const paid = loanPayments.reduce((sum, p) => sum + Math.round(Number(p.amount) || 0), 0);

  let interestAmount = 0;
  if (rate > 0 && unit !== 'none') {
    const lastPayDate = loanPayments.length ? loanPayments[loanPayments.length - 1].date : null;
    const interestAtLastPay = lastPayDate
      ? calcSimpleInterest(principal, rate, unit, loan.loanDate, lastPayDate)
      : 0;
    if (lastPayDate && paid >= principal + interestAtLastPay) {
      interestAmount = interestAtLastPay;
    } else {
      interestAmount = calcSimpleInterest(principal, rate, unit, loan.loanDate, asOf);
    }
  }

  const totalDue = principal + interestAmount;
  const remaining = Math.max(0, totalDue - paid);
  const progress = totalDue > 0 ? Math.min(100, Math.round((paid / totalDue) * 100)) : 100;

  let status = 'active';
  let daysToDue = null;
  if (remaining <= 0) {
    status = 'settled';
  } else if (loan.dueDate) {
    daysToDue = daysBetween(asOf, loan.dueDate);
    if (daysToDue < 0) status = 'overdue';
    else if (daysToDue <= 3) status = 'due_soon';
  }

  return {
    principal,
    interestAmount,
    totalDue,
    paid,
    remaining,
    progress,
    status,
    daysToDue,
    payments: loanPayments
  };
}

export function computePersonSummaries(ledger, asOf = todayISO()) {
  const peopleMap = new Map();
  for (const person of ledger.people) {
    peopleMap.set(person.id, {
      person,
      VND: { lend: 0, borrow: 0, net: 0 },
      JPY: { lend: 0, borrow: 0, net: 0 },
      activeCount: 0,
      settledCount: 0,
      overdueCount: 0,
      dueSoonCount: 0,
      nextDueDate: null,
      latestActivity: person.createdAt || ''
    });
  }

  for (const loan of ledger.loans) {
    const entry = peopleMap.get(loan.personId);
    if (!entry) continue;
    const m = computeLoanMetrics(loan, ledger.payments, asOf);
    const cur = loan.currency === 'JPY' ? 'JPY' : 'VND';

    if (loan.updatedAt && loan.updatedAt > entry.latestActivity) {
      entry.latestActivity = loan.updatedAt;
    }

    if (m.status === 'settled') {
      entry.settledCount += 1;
    } else {
      entry.activeCount += 1;
      if (loan.direction === 'lend') {
        entry[cur].lend += m.remaining;
      } else {
        entry[cur].borrow += m.remaining;
      }
      if (m.status === 'overdue') entry.overdueCount += 1;
      if (m.status === 'due_soon') entry.dueSoonCount += 1;
      if (loan.dueDate && (!entry.nextDueDate || loan.dueDate < entry.nextDueDate)) {
        entry.nextDueDate = loan.dueDate;
      }
    }
    entry[cur].net = entry[cur].lend - entry[cur].borrow;
  }

  return Array.from(peopleMap.values()).sort((a, b) => {
    if (a.overdueCount !== b.overdueCount) return b.overdueCount - a.overdueCount;
    if (a.activeCount > 0 && b.activeCount === 0) return -1;
    if (a.activeCount === 0 && b.activeCount > 0) return 1;
    return (b.latestActivity || '').localeCompare(a.latestActivity || '');
  });
}

export function computeDashboardTotals(ledger, asOf = todayISO()) {
  const totals = {
    lend: { VND: 0, JPY: 0 },
    borrow: { VND: 0, JPY: 0 },
    net: { VND: 0, JPY: 0 },
    activeLoans: 0,
    settledLoans: 0,
    alerts: []
  };

  const peopleById = new Map(ledger.people.map((p) => [p.id, p]));

  for (const loan of ledger.loans) {
    const m = computeLoanMetrics(loan, ledger.payments, asOf);
    const cur = loan.currency === 'JPY' ? 'JPY' : 'VND';
    if (m.status === 'settled') {
      totals.settledLoans += 1;
    } else {
      totals.activeLoans += 1;
      if (loan.direction === 'lend') totals.lend[cur] += m.remaining;
      else totals.borrow[cur] += m.remaining;

      if (m.status === 'overdue' || m.status === 'due_soon') {
        totals.alerts.push({
          loan,
          metrics: m,
          person: peopleById.get(loan.personId) || { name: 'Không rõ' }
        });
      }
    }
  }

  totals.net.VND = totals.lend.VND - totals.borrow.VND;
  totals.net.JPY = totals.lend.JPY - totals.borrow.JPY;

  const rate = Number(ledger.settings?.jpyToVndRate) || 0;
  totals.estimatedVnd = {
    lend: totals.lend.VND + Math.round(totals.lend.JPY * rate),
    borrow: totals.borrow.VND + Math.round(totals.borrow.JPY * rate),
    net: totals.net.VND + Math.round(totals.net.JPY * rate)
  };

  totals.alerts.sort((a, b) => (a.loan.dueDate || '').localeCompare(b.loan.dueDate || ''));
  return totals;
}

export function exportLedgerCSV(ledger, asOf = todayISO()) {
  const peopleById = new Map(ledger.people.map((p) => [p.id, p]));
  const statusLabels = {
    active: 'Đang theo dõi',
    due_soon: 'Sắp đến hạn',
    overdue: 'Quá hạn',
    settled: 'Đã trả xong'
  };

  const esc = (v) => {
    const s = String(v ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const rows = [
    ['Người', 'SĐT', 'Chiều giao dịch', 'Tiền tệ', 'Số tiền gốc', 'Lãi ước tính', 'Đã trả', 'Còn lại', 'Ngày vay', 'Hạn trả', 'Trạng thái', 'Ghi chú']
  ];

  for (const loan of ledger.loans) {
    const person = peopleById.get(loan.personId) || {};
    const m = computeLoanMetrics(loan, ledger.payments, asOf);
    rows.push([
      person.name || 'Không rõ',
      person.phone || '',
      loan.direction === 'lend' ? 'Cho vay' : 'Đi vay',
      loan.currency || 'VND',
      m.principal,
      m.interestAmount,
      m.paid,
      m.remaining,
      loan.loanDate || '',
      loan.dueDate || '',
      statusLabels[m.status] || m.status,
      loan.note || ''
    ]);
  }

  return '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
}

export function mergeOrReplaceLedger(current, incomingRaw, mode = 'merge') {
  const incoming = normalizeLedger(incomingRaw);
  if (mode === 'replace') {
    return {
      ...incoming,
      settings: { ...current.settings, ...incoming.settings }
    };
  }

  const mergeById = (existingList, newList) => {
    const map = new Map(existingList.map((item) => [item.id, item]));
    for (const item of newList) {
      if (item?.id && !map.has(item.id)) {
        map.set(item.id, item);
      }
    }
    return Array.from(map.values());
  };

  return {
    version: 1,
    settings: current.settings,
    people: mergeById(current.people, incoming.people),
    loans: mergeById(current.loans, incoming.loans),
    payments: mergeById(current.payments, incoming.payments)
  };
}
