import { admin } from './_push.js';

// "Sorun bildir": oturum açmış herkes gönderebilir, yalnızca yönetici (api/admin) okur. Kayıt düşünce yöneticilere bildirim gider.
const ADMINS = (process.env.ADMIN_EMAILS || 'mustafataskin1986@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Yalnızca POST kabul edilir.' });
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return res.status(401).json({ error: 'Yetkisiz.' });
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (e) {
    return res.status(401).json({ error: 'Geçersiz oturum.' });
  }
  const b = req.body || {};
  const text = String(b.text || '').trim().slice(0, 1000);
  if (text.length < 5) return res.status(400).json({ error: 'Metin çok kısa.' });
  const name = String(b.name || '').slice(0, 100);
  const db = admin.firestore();
  try {
    // spam'i önle: aynı kişi 30 saniyede en çok bir sorun gönderir
    const recent = await db.collection('problems').where('by', '==', decoded.uid).limit(20).get();
    const now = Date.now();
    if (recent.docs.some((d) => (d.get('at') || 0) > now - 30000)) return res.status(200).json({ ok: true });
    await db.collection('problems').add({
      by: decoded.uid,
      name,
      text,
      info: String(b.info || '').slice(0, 200),
      at: now,
    });
    // yöneticilere bildirim (başarısız olursa kayıt yine de alınmıştır)
    try {
      const tokens = [];
      for (const em of ADMINS) {
        try {
          const au = await admin.auth().getUserByEmail(em);
          const ud = await db.collection('users').doc(au.uid).get();
          const u = ud.exists ? ud.data() : {};
          const t = u.fcmToken || u.fcm_token || u.pushToken || '';
          if (t) tokens.push(t);
        } catch (e) { /* bu yönetici bulunamadı */ }
      }
      if (tokens.length) {
        await admin.messaging().sendEachForMulticast({
          tokens,
          data: { kind: 'admin', open: 'problems', title: 'Yeni sorun bildirimi', body: `${name || 'Bir kullanıcı'}: ${text}`.slice(0, 200) },
          android: { priority: 'high', ttl: 86400000 },
        });
      }
    } catch (e) { /* bildirim gitmese de olur */ }
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: 'Kaydedilemedi.' });
  }
}
