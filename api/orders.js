import { google } from 'googleapis';
import { calcPrice } from '../lib/pricing.js';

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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const token = req.headers['x-admin-token'];
  if (token !== (process.env.ADMIN_TOKEN || 'token_demo')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const auth   = await getAuth();
    const sheets = google.sheets({ version: 'v4', auth });
    const resp   = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: '訂單記錄!A:R',
    });

    const rows = (resp.data.values || []).filter(r => r[0] && r[0] !== '訂單編號');
    const orderMap = new Map();

    // 新欄位順序：A訂單編號 B時間 C客戶 D教室 E教師 F取件 G檔名 H類型 I數量 J頁數
    //             K封面檔 L內頁檔 M備註 N需確認 O實際張數 P紙單價 Q單本金額 R總金額
    rows.forEach(r => {
      const [orderId, timestamp, customer, room, teacher, pickup,
             itemName, itemType, itemQty, itemPages,
             coverLinks, innerLinks, note, needsReview,
             sheetsN, rate, unit, total] = r;
      if (!orderMap.has(orderId)) {
        orderMap.set(orderId, {
          orderId, timestamp, customer, room, teacher, pickup, note,
          coverLinks: coverLinks ? coverLinks.split(' | ') : [],
          innerLinks: innerLinks ? innerLinks.split(' | ') : [],
          grandTotal: 0, items: [], hasReviewNeeded: false,
        });
      }
      const order = orderMap.get(orderId);
      // 金額一律依「表單目前的」類型/數量/頁數/老師即時重算，
      // 後台改了資料，這裡馬上跟著變，不必重新計算
      const stored = Number(total) || 0;
      const c = calcPrice(itemType, itemPages, itemQty, teacher);
      const live = !c.needsReview;
      const t = live ? c.total : stored;
      const changed = live && Math.abs(t - stored) > 0.5;
      order.grandTotal += t;
      const flagged = !live;
      if (flagged) order.hasReviewNeeded = true;
      if (changed) order.hasRecalc = true;
      order.items.push({
        name: itemName, type: itemType, teacher: teacher || '',
        qty: Number(itemQty) || 0, pages: Number(itemPages) || 0,
        unit: live ? c.unit : (Number(unit) || 0), total: t,
        storedTotal: stored, changed,
        needsReview: flagged, reviewReason: live ? '' : (c.reviewReason || needsReview || ''),
      });
    });

    return res.status(200).json({ orders: Array.from(orderMap.values()) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message, orders: [] });
  }
}
