import { admin, ID_RE, deliverPush } from './_push.js';

// İşletme hesabı otomatik cevabı: karşılama (14 günde bir) ve uzakta (günde bir) mesajı.
// Mesajı gönderen kişinin uygulaması çağırır; mesaj işletme hesabı adına sunucuda yazılır.
// Mesai içinde mi? (Türkiye saati; yalnız "sadece mesai dışında" açıksa)
function withinHours(biz) {
  if (biz.awayOutside !== true) return false;
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const a = toMin(biz.from), b = toMin(biz.to);
  if (a === null || b === null) return false;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = +parts.find((p) => p.type === 'hour').value % 24, mi = +parts.find((p) => p.type === 'minute').value;
  const cur = h * 60 + mi;
  return a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Yalnızca POST kabul edilir.' });

  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return res.status(401).json({ error: 'Yetkisiz.' });

  let senderUid;
  try {
    senderUid = (await admin.auth().verifyIdToken(idToken)).uid;
  } catch (err) {
    return res.status(401).json({ error: 'Geçersiz oturum.' });
  }

  const { receiverUid } = req.body || {};
  if (typeof receiverUid !== 'string' || !ID_RE.test(receiverUid) || receiverUid === senderUid) {
    return res.status(400).json({ error: 'Geçersiz alıcı.' });
  }

  const db = admin.firestore();
  const FV = admin.firestore.FieldValue;
  const bizSnap = await db.doc(`users/${receiverUid}`).get();
  if (!bizSnap.exists) return res.status(200).json({ sent: 0 });
  const biz = (bizSnap.data() || {}).biz;
  if (!biz || biz.on !== true) return res.status(200).json({ sent: 0 });

  const chatId = [senderUid, receiverUid].sort().join('_');
  const chatRef = db.doc(`chats/${chatId}`);
  const cs = await chatRef.get();
  const auto = (cs.exists ? cs.data().bizAuto : null) || {};
  const now = Date.now();

  let text = '';
  let kind = '';
  if (biz.greetOn === true && typeof biz.greet === 'string' && biz.greet.trim() && !(auto.greetAt > now - 14 * 86400000)) {
    text = biz.greet.trim(); kind = 'greetAt';
  } else if (biz.awayOn === true && typeof biz.away === 'string' && biz.away.trim() && !(auto.awayAt > now - 86400000) && !withinHours(biz)) {
    text = biz.away.trim(); kind = 'awayAt';
  }
  if (!text) return res.status(200).json({ sent: 0 });
  text = text.slice(0, 300);

  await chatRef.set({ bizAuto: { [kind]: now } }, { merge: true });

  const bizName = (bizSnap.data().name || '').toString();
  const sSnap = await db.doc(`users/${senderUid}`).get();
  const senderName = ((sSnap.data() || {}).name || '').toString();

  const msgRef = chatRef.collection('messages').doc();
  await msgRef.set({
    type: 'text', text, senderUid: receiverUid, senderName: bizName,
    createdAt: FV.serverTimestamp(), read: false, auto: true
  });

  await db.doc(`users/${receiverUid}/chats/${chatId}`).set({
    otherUid: senderUid, otherName: senderName, lastMessage: text.slice(0, 100),
    lastMessageTime: FV.serverTimestamp(), lastSenderUid: receiverUid, lastMessageRead: true,
    unreadCount: 0, updatedAt: FV.serverTimestamp()
  }, { merge: true });
  await db.doc(`users/${senderUid}/chats/${chatId}`).set({
    otherUid: receiverUid, otherName: bizName, lastMessage: text.slice(0, 100),
    lastMessageTime: FV.serverTimestamp(), lastSenderUid: receiverUid, lastMessageRead: false,
    unreadCount: FV.increment(1), updatedAt: FV.serverTimestamp()
  }, { merge: true });

  try {
    await deliverPush({
      senderUid: receiverUid, receiverUid: senderUid, title: bizName || 'AuraChat', body: text,
      data: { chatId, otherUid: receiverUid, otherName: bizName, msgType: 'text', msgId: msgRef.id }, tag: `msg-${msgRef.id}`
    });
  } catch (e) { /* bildirim gitmezse mesaj yine de yazıldı */ }

  return res.status(200).json({ sent: 1 });
}
