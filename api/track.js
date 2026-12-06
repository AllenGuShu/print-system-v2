// api/track.js — 老師用訂單編號查詢自己的訂單
import { google } from 'googleapis';

async function getAuth() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const q0 = (req.query.q || req.query.orderId || '').toString().trim();
  if (!q0) {
    return res.status(400).json({ success: false, error: '請輸入訂單編號或客戶名' });
  }

  try {
    const auth   = await getAuth();
    const sheets = google.sheets({ version: 'v4', auth });
    const resp   = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: '訂單記錄!A:R',
    });

    const rows = (resp.data.values || []).filter(r => r[0] && r[0] !== '訂單編號');

    // 欄位: A訂單編號 B時間 C客戶 D教室 E教師 F取件 G檔名 H類型 I數量 J頁數
    //       K封面檔 L內頁檔 M備註 N需確認 O實際張數 P紙單價 Q單本金額 R總金額
    const isId = /^ORD-/i.test(q0);
    let matched;
    if (isId) {
      matched = rows.filter(r => r[0] === q0);
    } else {
      // 用客戶名查詢（不分大小寫、包含即可）；至少 2 個字，避免一次列出全部訂單
      if (q0.length < 2) {
        return res.status(400).json({ success: false, error: '客戶名請至少輸入 2 個字' });
      }
      const kw = q0.toLowerCase();
      matched = rows.filter(r => (r[2] || '').toString().toLowerCase().includes(kw));
    }

    // 依訂單編號分組
    const map = new Map();
    matched.forEach(r => {
      if (!map.has(r[0])) {
        map.set(r[0], {
          orderId: r[0], timestamp: r[1], customer: r[2],
          room: r[3], teacher: r[4], pickup: r[5], note: r[12], items: [],
        });
      }
      map.get(r[0]).items.push({
        name: r[6], type: r[7],
        qty: Number(r[8]) || 0, pages: Number(r[9]) || 0,
        coverLinks: r[10] ? r[10].split(' | ') : [],
        innerLinks: r[11] ? r[11].split(' | ') : [],
      });
    });
    const orders = Array.from(map.values())
      .sort((x, y) => new Date(y.timestamp) - new Date(x.timestamp))
      .slice(0, 30);

    return res.status(200).json({ success: true, order: orders[0] || null, orders });

  } catch (err) {
    console.error('Track error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
