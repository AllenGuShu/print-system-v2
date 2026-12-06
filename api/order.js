// api/order.js — v8: 每個印刷項目各自有授課教師（支援多重下單不同老師）
import { google } from 'googleapis';
import crypto from 'crypto';
import { calcPrice } from '../lib/pricing.js';

const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;

async function getAuth() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
}

async function sendEmailViaAppsScript(payload) {
  try {
    await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'sendEmail', ...payload }),
      redirect: 'follow',
    });
  } catch (err) {
    console.error('Email send error:', err);
  }
}

const recentSubmissions = new Map();
function getSubmissionHash(room, customer, pickup, itemsStr) {
  return crypto.createHash('sha256').update(`${room}|${customer}|${pickup}|${itemsStr}`).digest('hex');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { room, teacherEmail, customer, pickup, note, items } = req.body;

    if (!room || !customer || !pickup || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: '缺少必要欄位' });
    }
    if (items.some(it => !it.teacher)) {
      return res.status(400).json({ success: false, error: '每個印刷項目都需要指定授課教師' });
    }

    // ── 防止重複送出 ──
    const itemsStr = JSON.stringify(items.map(i => ({ name: i.name, teacher: i.teacher, type: i.type, qty: i.qty, pages: i.pages })));
    const hash = getSubmissionHash(room, customer, pickup, itemsStr);
    const now = Date.now();
    for (const [key, v] of recentSubmissions.entries()) {
      if (now - v.ts > 5 * 60 * 1000) recentSubmissions.delete(key);
    }
    if (recentSubmissions.has(hash)) {
      return res.status(200).json({ success: true, orderId: recentSubmissions.get(hash).orderId, queryCode: recentSubmissions.get(hash).queryCode, duplicate: true });
    }

    const orderId = `ORD-${Date.now()}`;
    // 查詢碼：8 碼隨機（去除易混淆字元），查詢訂單時必須輸入
    const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const queryCode = Array.from(crypto.randomBytes(8), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
    recentSubmissions.set(hash, { orderId, queryCode, ts: now });

    // ── 計算金額 ──
    let grandTotal = 0;
    let hasReviewNeeded = false;
    const calculatedItems = items.map(item => {
      const result = calcPrice(item.type, item.pages, item.qty, item.teacher);
      grandTotal += result.total;
      if (result.needsReview) hasReviewNeeded = true;
      return {
        ...item, ...result,
        type: result.resolvedType || item.type,
        coverLinks: item.coverLink ? [item.coverLink] : [],
        innerLinks: item.innerLink ? [item.innerLink] : [],
      };
    });

    // 台灣時間 (UTC+8) ISO 格式，例如 2026-12-07T00:57:00.000+08:00
    const timestamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');

    // ── 寫入 Google Sheet（每個項目各自的老師）──
    const auth = await getAuth();
    const sheets = google.sheets({ version: 'v4', auth });

    const rows = calculatedItems.map(item => [
      orderId, timestamp, customer, room, item.teacher, pickup,
      item.name, item.type, item.qty, item.pages || '',
      item.coverLinks.join(' | '), item.innerLinks.join(' | '), note,
      item.needsReview ? '⚠需確認：' + (item.reviewReason || '') : '',
      item.sheets, item.rate, item.unit, item.total, queryCode,
    ]);

    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: `訂單記錄!A:S`,
      valueInputOption: 'RAW',
      requestBody: { values: rows },
    });

    // ── 寄信給你/印刷負責人（列出每項目對應的老師）──
    const allCoverLinks = calculatedItems.flatMap(i => i.coverLinks);
    const allInnerLinks = calculatedItems.flatMap(i => i.innerLinks);
    const sheetUrl = `https://docs.google.com/spreadsheets/d/${process.env.GOOGLE_SHEET_ID}`;
    const teacherList = [...new Set(calculatedItems.map(i => i.teacher))];

    await Promise.allSettled([
      sendAdminNotification({ orderId, timestamp, customer, room, teacherList, pickup, note, items: calculatedItems, grandTotal, hasReviewNeeded, coverLinks: allCoverLinks, innerLinks: allInnerLinks, sheetUrl }),
      (teacherEmail && teacherEmail.includes('@'))
        ? sendTeacherConfirmation({ orderId, queryCode, teacherEmail, room, customer, pickup, note, items: calculatedItems })
        : Promise.resolve(),
    ]);

    return res.status(200).json({ success: true, orderId, queryCode });

  } catch (err) {
    console.error('Order error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function sendAdminNotification({ orderId, timestamp, customer, room, teacherList, pickup, note, items, grandTotal, hasReviewNeeded, coverLinks, innerLinks, sheetUrl }) {
  const itemRows = items.map((it, i) => `
    <tr style="${it.needsReview ? 'background:#FEF2F2' : ''}">
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${i+1}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${it.name}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;font-size:11px">${it.teacher}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;font-size:11px">${it.type || '（未選擇）'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${it.qty}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${it.pages||'—'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;font-weight:600;color:${it.needsReview?'#DC2626':'#000'}">${it.needsReview ? '⚠ 需確認' : '$'+it.total.toLocaleString()}</td>
    </tr>`).join('');

  const warnBanner = hasReviewNeeded
    ? '<div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:8px;padding:12px 16px;margin-bottom:16px;font-size:13px;color:#DC2626;font-weight:600">⚠️ 此訂單有項目無法自動計價，請人工確認金額（標紅色的項目）</div>'
    : '';

  const teacherStr = teacherList.join('、');
  const subject = hasReviewNeeded
    ? `【⚠️需確認】印刷新訂單 — ${room} ${teacherStr}`
    : `【印刷新訂單】${room} — ${teacherStr}  NT$${grandTotal.toLocaleString()}`;

  const html = `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
    <div style="background:#18181a;padding:18px 24px;border-radius:12px 12px 0 0">
      <p style="color:#fff;font-size:15px;font-weight:700;margin:0">🖨️ 印刷新訂單通知</p>
      <p style="color:rgba(255,255,255,.4);font-size:11px;margin:3px 0 0">${orderId}</p>
    </div>
    <div style="padding:20px 24px;border:1px solid #eee;border-top:none">
      ${warnBanner}
      <p><b>客戶：</b>${customer}　<b>教室：</b>${room}</p>
      <p><b>授課教師：</b>${teacherStr}　<b>取件：</b>${pickup}</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:12px">
        <thead><tr style="background:#f5f5f5"><th style="padding:6px 8px;text-align:left">#</th><th style="padding:6px 8px;text-align:left">檔名</th><th style="padding:6px 8px;text-align:left">教師</th><th style="padding:6px 8px;text-align:left">類型</th><th style="padding:6px 8px">數量</th><th style="padding:6px 8px">頁數</th><th style="padding:6px 8px">金額</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div style="background:#eff6ff;padding:14px;border-radius:8px;margin-top:16px;display:flex;justify-content:space-between">
        <span>訂單總額</span><b style="font-size:20px;color:#1d4ed8">${hasReviewNeeded ? '部分待確認' : 'NT$ ' + grandTotal.toLocaleString()}</b>
      </div>
      <div style="margin-top:16px">
        ${coverLinks.map((l,i)=>`<a href="${l}" style="display:inline-block;margin:4px 4px 0 0;padding:8px 14px;background:#18181a;color:#fff;text-decoration:none;border-radius:6px;font-size:12px">📂 封面檔${i+1}</a>`).join('')}
        ${innerLinks.map((l,i)=>`<a href="${l}" style="display:inline-block;margin:4px 4px 0 0;padding:8px 14px;background:#18181a;color:#fff;text-decoration:none;border-radius:6px;font-size:12px">📄 內頁檔${i+1}</a>`).join('')}
        <a href="${sheetUrl}" style="display:inline-block;margin:4px 0 0;padding:8px 14px;background:#fff;border:1px solid #ddd;color:#18181a;text-decoration:none;border-radius:6px;font-size:12px">📊 查看Sheet</a>
      </div>
      ${note ? `<p style="margin-top:12px;color:#666;font-size:12px">備註：${note}</p>` : ''}
    </div>
  </div>`;

  const plain = `【印刷新訂單】\n訂單：${orderId}\n教室：${room}\n授課教師：${teacherStr}\n客戶：${customer}\n取件：${pickup}\n總額：${hasReviewNeeded?'部分待確認':'NT$'+grandTotal.toLocaleString()}`;

  await sendEmailViaAppsScript({ emailType: 'admin', subject, htmlBody: html, plainBody: plain });
}

async function sendTeacherConfirmation({ orderId, queryCode, teacherEmail, room, customer, pickup, note, items }) {
  const itemRows = items.map((it, i) => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${i+1}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${it.name}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;font-size:11px">${it.teacher}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;font-size:11px">${it.type || '（未選擇）'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${it.qty} 份</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${it.pages||'—'} 頁</td>
    </tr>`).join('');

  const html = `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
    <div style="background:#1D6E6B;padding:18px 24px;border-radius:12px 12px 0 0">
      <p style="color:#fff;font-size:15px;font-weight:700;margin:0">✓ 印刷訂單已送出</p>
      <p style="color:rgba(255,255,255,.7);font-size:11px;margin:3px 0 0">${orderId}</p>
    </div>
    <div style="padding:20px 24px;border:1px solid #eee;border-top:none">
      <p style="color:#333;font-size:14px;margin-bottom:14px">您的印刷訂單已成功送出，印刷廠已收到以下項目：</p>
      <p style="background:#F3F4F6;padding:10px 14px;border-radius:8px;font-size:14px"><b>查詢碼：</b><span style="font-family:monospace;font-size:18px;letter-spacing:2px">${queryCode}</span><br><span style="font-size:11px;color:#888">查詢訂單時需輸入，請妥善保管</span></p>
      <p><b>教室：</b>${room}　<b>客戶名：</b>${customer}</p>
      <p><b>取件時間：</b>${pickup}</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:12px">
        <thead><tr style="background:#f5f5f5"><th style="padding:6px 8px;text-align:left">#</th><th style="padding:6px 8px;text-align:left">檔名</th><th style="padding:6px 8px;text-align:left">教師</th><th style="padding:6px 8px;text-align:left">類型</th><th style="padding:6px 8px">數量</th><th style="padding:6px 8px">頁數</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      ${note ? `<p style="margin-top:14px;color:#666;font-size:12px">備註：${note}</p>` : ''}
      <p style="margin-top:18px;color:#999;font-size:11px">如需修改或有任何問題，請直接聯繫印刷廠</p>
    </div>
  </div>`;

  const plain = `【下單確認】\n訂單：${orderId}\n查詢碼：${queryCode}\n教室：${room}\n取件：${pickup}`;

  await sendEmailViaAppsScript({ emailType: 'teacher', teacherEmail, subject: `【下單確認】您的印刷訂單已送出 — ${room}`, htmlBody: html, plainBody: plain });
}
