import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pdfMod = require('pdf-parse');

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 1000;

export function validatePdfBuffer(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length < 8) {
    throw new Error('Empty or invalid file');
  }
  if (buf.length > MAX_PDF_BYTES) {
    throw new Error('PDF exceeds 5 MB limit');
  }
  const header = buf.subarray(0, 5).toString('ascii');
  if (header !== '%PDF-') {
    throw new Error('File is not a valid PDF');
  }
}

function detectHeaderYear(text) {
  // e.g. "(01 Aug 2023 - 31 Aug 2023)" or "31 Aug'23"
  const full = text.match(/\(\s*\d{1,2}\s+[A-Za-z]{3}\s+(\d{4})\s*-/);
  if (full) return full[1];
  const any4 = text.match(/\b(20\d{2})\b/);
  if (any4) return any4[1];
  const shortYr = text.match(/[A-Za-z]{3}'(\d{2})\b/);
  if (shortYr) return `20${shortYr[1]}`;
  return String(new Date().getFullYear());
}

function normalizeDate(raw, defaultYear) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  // 09 Dec 2026
  let m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, '0')}`;
  }
  // 01 Aug (yearless -> use statement header year)
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${defaultYear}-${mon}-${m[1].padStart(2, '0')}`;
  }
  // 2026-12-09
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  // 09/12/2026 or 09-12-2026
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function parseNum(token) {
  const clean = String(token || '').replace(/,/g, '').replace(/₹/g, '').trim();
  if (!clean) return 0;
  const n = Number(clean);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function cleanCell(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function parseFromTables(tableResult, defaultYear, existingSet) {
  const entries = [];
  const pages = tableResult?.pages || [];
  for (const page of pages) {
    for (const table of page.tables || []) {
      for (const row of table) {
        if (entries.length >= MAX_IMPORT_ROWS) break;
        if (!Array.isArray(row) || row.length < 4) continue;

        const c0 = cleanCell(row[0]);
        if (!c0 || /^(date|grand\s+total|total)/i.test(c0)) continue;

        const dateIso = normalizeDate(c0, defaultYear);
        if (!dateIso) continue;

        let customerName = '';
        let remark = '';
        let debit = 0;
        let credit = 0;

        if (row.length >= 5) {
          customerName = cleanCell(row[1]);
          remark = cleanCell(row[2]);
          debit = parseNum(row[3]);
          credit = parseNum(row[4]);
        } else {
          customerName = cleanCell(row[1]);
          debit = parseNum(row[2]);
          credit = parseNum(row[3]);
        }

        if (debit === 0 && credit === 0) continue;
        if (remark === '-' || remark === '—') remark = '';
        if (!customerName) customerName = 'Unknown';

        const type = credit > 0 ? 'jama' : 'udhar';
        const amount = credit > 0 ? credit : debit;

        entries.push({
          date: dateIso,
          customer_name: customerName.slice(0, 120),
          remark: remark.slice(0, 240),
          type,
          category: 'gold',
          fine: 0,
          weight: 0,
          amount,
          is_new_customer: !existingSet.has(customerName.toLowerCase()),
        });
      }
    }
  }
  return entries;
}

function parseFromText(text, defaultYear, existingCustomers, existingSet) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const sortedCustomerNames = existingCustomers
    .map((c) => c.name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const entries = [];
  for (const line of lines) {
    if (entries.length >= MAX_IMPORT_ROWS) break;
    if (
      /^(date\s+name|grand\s+total|total\s+(debit|credit)|net\s+balance|account\s+statement|no\.\s*of\s*entries|report\s+generated|start\s+using|page\s+\d+)/i.test(
        line
      )
    ) {
      continue;
    }

    const dateMatch = line.match(
      /^(\d{1,2}\s+[A-Za-z]{3}\s+\d{4}|\d{1,2}\s+[A-Za-z]{3}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\s+(.+)$/
    );
    if (!dateMatch) continue;

    const dateIso = normalizeDate(dateMatch[1], defaultYear);
    if (!dateIso) continue;

    const rest = dateMatch[2].trim();
    let middle = '';
    let debit = 0;
    let credit = 0;

    const twoNums = rest.match(/^(.*?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)$/);
    if (twoNums) {
      middle = twoNums[1].trim();
      debit = parseNum(twoNums[2]);
      credit = parseNum(twoNums[3]);
    } else {
      const oneNum = rest.match(/^(.*?)\s+([\d,]+(?:\.\d+)?)$/);
      if (!oneNum) continue;
      middle = oneNum[1].trim();
      debit = parseNum(oneNum[2]);
    }

    if (debit === 0 && credit === 0) continue;

    const type = credit > 0 ? 'jama' : 'udhar';
    const amount = credit > 0 ? credit : debit;

    let customerName = '';
    let remark = '';
    const lowerMid = middle.toLowerCase();
    const matched = sortedCustomerNames.find(
      (cn) => lowerMid.startsWith(cn.toLowerCase() + ' ') || lowerMid === cn.toLowerCase()
    );
    if (matched) {
      customerName = matched;
      remark = middle.slice(matched.length).trim();
    } else if (middle.includes(' - ')) {
      const idx = middle.indexOf(' - ');
      customerName = middle.slice(0, idx).trim();
      remark = middle.slice(idx + 3).trim();
    } else {
      const parts = middle.split(' ');
      customerName = parts[0] || 'Unknown';
      remark = parts.slice(1).join(' ').trim();
    }

    if (remark === '-' || remark === '—') remark = '';
    if (!customerName) customerName = 'Unknown';

    entries.push({
      date: dateIso,
      customer_name: customerName.slice(0, 120),
      remark: remark.slice(0, 240),
      type,
      category: 'gold',
      fine: 0,
      weight: 0,
      amount,
      is_new_customer: !existingSet.has(customerName.toLowerCase()),
    });
  }
  return entries;
}

/**
 * Parses statement lines matching Khatabook / Kitaab PDF exports:
 *   Date | Name | Details (Remark) | Debit(-) | Credit(+)
 */
export async function parseStatementPdf(buffer, existingCustomers = []) {
  validatePdfBuffer(buffer);
  const existingSet = new Set(existingCustomers.map((c) => c.name.trim().toLowerCase()));

  let text = '';
  let tableResult = null;
  if (typeof pdfMod?.PDFParse === 'function') {
    const parser = new pdfMod.PDFParse({ data: buffer });
    try {
      const tRes = await parser.getText();
      text = String(tRes?.text || '');
      tableResult = await parser.getTable().catch(() => null);
    } finally {
      await parser.destroy().catch(() => {});
    }
  } else {
    const fn = typeof pdfMod === 'function' ? pdfMod : pdfMod?.default;
    if (typeof fn !== 'function') throw new Error('PDF parser unavailable');
    const res = await fn(buffer, { max: 50 });
    text = String(res?.text || '');
  }

  const defaultYear = detectHeaderYear(text);
  let entries = parseFromTables(tableResult, defaultYear, existingSet);
  if (!entries.length) {
    entries = parseFromText(text, defaultYear, existingCustomers, existingSet);
  }

  const totalDebit = entries
    .filter((e) => e.type === 'udhar')
    .reduce((a, b) => a + b.amount, 0);
  const totalCredit = entries
    .filter((e) => e.type === 'jama')
    .reduce((a, b) => a + b.amount, 0);

  return {
    entries,
    summary: {
      total_entries: entries.length,
      total_debit: totalDebit,
      total_credit: totalCredit,
      net_amount: totalCredit - totalDebit,
      new_customers: [...new Set(entries.filter((e) => e.is_new_customer).map((e) => e.customer_name))],
      skipped_lines: 0,
    },
  };
}
