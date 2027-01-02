// Telefon rehberi (gizlilik): numaralar artık herkese açık users/{uid} belgesinde değil, yalnızca sahibinin okuyabildiği userPrivate/{uid} belgesinde durur.
// Bu uç nokta, kimin numarasının kime gösterileceğine karar verir. POST /api/phone-directory  Authorization: Bearer <ID token>
//   {action:'match', phones:[...]}   -> {found:[{uid, phone}]}   gönderdiğin numaralardan kayıtlı olanlar (rehber eşleştirme)
//   {action:'phones', uids:[...]}    -> {phones:{uid:phone}}      yalnızca seninle aynı sohbet/gruptaki kişilerin numarası
//   {action:'taken', phone:'5xx…'}   -> {taken:true|false}        kayıt sırasında numara başka hesapta var mı
//   {action:'migrate'}               -> yönetici: users.phone/email -> userPrivate (tek seferlik, tekrar çalıştırılabilir)
import { admin } from './_push.js';

const ADMINS = (process.env.ADMIN_EMAILS || 'mustafataskin1986@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const MAX_MATCH = 3000;
const DAILY_LIMIT = 8000;

const digits = (s) => String(s || '').replace(/\D/g, '');
const key10 = (s) => { const d = digits(s); return d.length >= 10 ? d.slice(-10) : ''; };
const chunk = (a, n) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); return r; };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Yalnızca POST kabul edilir.' });
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return res.status(401).json({ error: 'Yetkisiz.' });
  let decoded;
  try { decoded = await admin.auth().verifyIdToken(idToken); }
  catch (e) { return res.status(401).json({ error: 'Geçersiz oturum.' }); }
  const uid = decoded.uid;
  const db = admin.firestore();
  const FV = admin.firestore.FieldValue;
  const body = req.body || {};

  try {
    // ---- rehber eşleştirme ----
    if (body.action === 'match') {
      const keys = [...new Set((Array.isArray(body.phones) ? body.phones : []).map(key10).filter(Boolean))].slice(0, MAX_MATCH);
      if (!keys.length) return res.status(200).json({ found: [] });
      // günlük sınır: numara taraması yapılamasın
      const day = new Date().toISOString().slice(0, 10);
      const rl = db.doc(`rateLimits/${uid}_${day}`);
      const used = ((await rl.get()).data() || {}).n || 0;
      if (used + keys.length > DAILY_LIMIT) return res.status(429).json({ error: 'Günlük sınır aşıldı.' });
      await rl.set({ n: FV.increment(keys.length), uid, day }, { merge: true });
      const snaps = await Promise.all(chunk(keys, 30).map((c) => db.collection('userPrivate').where('phoneKey', 'in', c).get()));
      let found = [];
      snaps.forEach((s) => s.forEach((d) => { if (d.id !== uid && d.data().phone) found.push({ uid: d.id, phone: d.data().phone }); }));
      // "numarayla bulunabilir" ayarı kapalı olanlar eşleştirmeye girmez
      if (found.length) {
        const refs = found.map((f) => db.doc(`users/${f.uid}`));
        const docs = await db.getAll(...refs);
        found = found.filter((f, i) => !(docs[i].exists && docs[i].data().findable === false));
      }
      return res.status(200).json({ found });
    }

    // ---- aynı sohbet / gruptaki kişilerin numarası ----
    if (body.action === 'phones') {
      const want = [...new Set((Array.isArray(body.uids) ? body.uids : []).map(String).filter((u) => /^[A-Za-z0-9_-]{1,128}$/.test(u) && u !== uid))].slice(0, 300);
      if (!want.length) return res.status(200).json({ phones: {} });
      const allowed = new Set();
      const groups = await db.collection('groups').where('members', 'array-contains', uid).get();
      groups.forEach((g) => (g.data().members || []).forEach((m) => allowed.add(m)));
      const rest = want.filter((u) => !allowed.has(u));
      if (rest.length) {
        const refs = rest.map((u) => db.doc(`users/${uid}/chats/${[uid, u].sort().join('_')}`));
        const docs = await db.getAll(...refs);
        docs.forEach((d, i) => { if (d.exists) allowed.add(rest[i]); });
      }
      const ok = want.filter((u) => allowed.has(u));
      const phones = {};
      if (ok.length) {
        const docs = await db.getAll(...ok.map((u) => db.doc(`userPrivate/${u}`)));
        docs.forEach((d, i) => { if (d.exists && d.data().phone) phones[ok[i]] = d.data().phone; });
      }
      return res.status(200).json({ phones });
    }

    // ---- kayıtta numara kullanımda mı ----
    if (body.action === 'taken') {
      const k = key10(body.phone);
      if (!k) return res.status(400).json({ error: 'Geçersiz numara.' });
      const priv = await db.collection('userPrivate').where('phoneKey', '==', k).limit(3).get();
      if (priv.docs.some((d) => d.id !== uid)) return res.status(200).json({ taken: true });
      // henüz taşınmamış eski hesaplar
      const old = await db.collection('users').where('phone', 'in', [k, '+90' + k, '0' + k]).limit(3).get();
      return res.status(200).json({ taken: old.docs.some((d) => d.id !== uid) });
    }

    // ---- yönetici: mevcut numaraları/e-postaları özel alana taşı ----
    if (body.action === 'migrate') {
      const email = String(decoded.email || '').toLowerCase();
      if (!email || decoded.email_verified === false || !ADMINS.includes(email)) return res.status(403).json({ error: 'Yönetici değilsiniz.' });
      const all = await db.collection('users').get();
      let n = 0;
      let batch = db.batch();
      let inBatch = 0;
      for (const d of all.docs) {
        const u = d.data();
        const phone = typeof u.phone === 'string' ? u.phone : '';
        const mail = typeof u.email === 'string' ? u.email : '';
        if (!phone && !mail) continue;
        batch.set(db.doc(`userPrivate/${d.id}`), { phone, phoneKey: key10(phone), email: mail, updatedAt: FV.serverTimestamp() }, { merge: true });
        // purge: true ise açık profildeki numara/e-posta silinir (özel alana aynı grupta yazıldığı için kayıp olmaz)
        if (body.purge === true) batch.update(d.ref, { phone: FV.delete(), email: FV.delete() });
        n++; inBatch++;
        if (inBatch >= 400) { await batch.commit(); batch = db.batch(); inBatch = 0; }
      }
      if (inBatch) await batch.commit();
      return res.status(200).json({ migrated: n, purged: body.purge === true });
    }

    return res.status(400).json({ error: 'Bilinmeyen işlem.' });
  } catch (err) {
    console.error('phone-directory hatası:', err);
    return res.status(500).json({ error: 'İşlem yapılamadı.' });
  }
}
