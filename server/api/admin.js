import { admin } from './_push.js';

// Yönetici e-postaları (virgülle ayrılmış). Vercel ortam değişkeni ADMIN_EMAILS ile değiştirilebilir.
const ADMINS = (process.env.ADMIN_EMAILS || 'mustafataskin1986@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

const MAX_TITLE = 100;
const MAX_BODY = 400;

function tokenOf(u) {
  return u.fcmToken || u.fcm_token || u.pushToken || '';
}

function ms(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v === 'number') return v;
  return 0;
}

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
  const email = String(decoded.email || '').toLowerCase();
  if (!email || decoded.email_verified === false || !ADMINS.includes(email)) {
    return res.status(403).json({ error: 'Yönetici değilsiniz.' });
  }

  const { action } = req.body || {};
  const db = admin.firestore();

  try {
    if (action === 'users') {
      const snap = await db.collection('users').limit(3000).get();
      // gerçek "son görülme": presence koleksiyonu (uygulama açıkken her 10 sn güncellenir). online=true ama 60 sn'den eski ise uygulama kapanmış demektir (kapanışta false yazılamadı), o zaman "şimdi" sayılmaz; yoksa son token yenileme
      const presSnap = await db.collection('presence').limit(3000).get();
      const pres = {};
      presSnap.docs.forEach((p) => { pres[p.id] = p.data(); });
      const privSnap = await db.collection('userPrivate').limit(3000).get();
      const priv = {};
      privSnap.docs.forEach((p) => { priv[p.id] = p.data(); });
      const users = snap.docs.map((d) => {
        const u = d.data();
        return {
          uid: d.id,
          name: u.name || '',
          email: (priv[d.id] && priv[d.id].email) || u.email || '',
          phone: (priv[d.id] && priv[d.id].phone) || u.phone || '',
          platform: u.platform || '',
          hasToken: !!tokenOf(u),
          prefs: u.appPrefs || null,
          lastSeen: (pres[d.id] && pres[d.id].online === true && Date.now() - ms(pres[d.id].lastSeen) < 60000) ? Date.now() : Math.max(ms(pres[d.id] && pres[d.id].lastSeen), ms(u.lastTokenUpdate), 0) || ms(u.lastSeen),
        };
      }).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      return res.status(200).json({ users });
    }

    if (action === 'reports') {
      const snap = await db.collection('reports').orderBy('at', 'desc').limit(300).get();
      const reports = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return res.status(200).json({ reports });
    }

    if (action === 'problems') {
      const snap = await db.collection('problems').orderBy('at', 'desc').limit(300).get();
      return res.status(200).json({ problems: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
    }

    if (action === 'problemDone') {
      const id = String((req.body || {}).id || '');
      if (!id) return res.status(400).json({ error: 'Kayıt yok.' });
      const note = String((req.body || {}).note || '').trim().slice(0, 200);
      const ref = db.collection('problems').doc(id);
      const pd = await ref.get();
      await ref.delete();
      // sorunu bildiren kişiye "çözüldü" bildirimi
      let notified = false;
      try {
        const by = pd.exists ? String(pd.get('by') || '') : '';
        if (by) {
          const ud = await db.collection('users').doc(by).get();
          const t = ud.exists ? tokenOf(ud.data()) : '';
          if (t) {
            const snip = String(pd.get('text') || '').replace(/\s+/g, ' ').slice(0, 80);
            await admin.messaging().send({
              token: t,
              data: { kind: 'admin', title: 'Sorunun çözüldü', body: note || `Bildirdiğin sorun çözüldü: "${snip}". Bildirdiğin için teşekkürler!` },
              android: { priority: 'high', ttl: 86400000 },
            });
            notified = true;
          }
        }
      } catch (e) { /* bildirim gitmese de kayıt silindi */ }
      return res.status(200).json({ ok: true, notified });
    }

    if (action === 'reportDone') {
      const id = String((req.body || {}).id || '');
      if (!id) return res.status(400).json({ error: 'Kayıt yok.' });
      await db.collection('reports').doc(id).delete();
      return res.status(200).json({ ok: true });
    }

    if (action === 'ban') {
      const uid = String((req.body || {}).uid || '');
      const id = String((req.body || {}).id || '');
      if (!uid) return res.status(400).json({ error: 'Kullanıcı yok.' });
      try { await admin.auth().updateUser(uid, { disabled: true }); } catch (e) {}
      try { await admin.auth().revokeRefreshTokens(uid); } catch (e) {}
      try { await db.collection('users').doc(uid).set({ banned: true, bannedAt: Date.now() }, { merge: true }); } catch (e) {}
      if (id) { try { await db.collection('reports').doc(id).delete(); } catch (e) {} }
      return res.status(200).json({ ok: true });
    }

    if (action === 'send') {
      const { title, body, mode, uids } = req.body;
      if (!title || !body) return res.status(400).json({ error: 'Başlık ve metin gerekli.' });
      const kind = mode === 'inapp' ? 'admin_inapp' : 'admin';
      let docs;
      if (Array.isArray(uids) && uids.length) {
        const refs = uids.slice(0, 500).map((u) => db.doc(`users/${String(u)}`));
        docs = await db.getAll(...refs);
        docs = docs.filter((d) => d.exists);
      } else {
        docs = (await db.collection('users').limit(3000).get()).docs;
      }
      const tokens = docs.map((d) => tokenOf(d.data())).filter(Boolean);
      const data = { kind, title: String(title).slice(0, MAX_TITLE), body: String(body).slice(0, MAX_BODY) };
      let sent = 0;
      let failed = 0;
      for (let i = 0; i < tokens.length; i += 500) {
        const batch = tokens.slice(i, i + 500);
        const r = await admin.messaging().sendEachForMulticast({
          tokens: batch,
          data,
          android: { priority: 'high', ttl: kind === 'admin_inapp' ? 60000 : 86400000 },
        });
        sent += r.successCount;
        failed += r.failureCount;
      }
      return res.status(200).json({ sent, failed, targets: docs.length, noToken: docs.length - tokens.length });
    }

    return res.status(400).json({ error: 'Bilinmeyen işlem.' });
  } catch (e) {
    console.error('admin hata', e && e.message);
    return res.status(500).json({ error: 'Sunucu hatası.', detail: String((e && e.message) || '').slice(0, 200) });
  }
}
