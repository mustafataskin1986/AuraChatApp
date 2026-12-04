import { admin, ID_RE } from './_push.js';

// Kanalda yeni paylaşım yapılınca kanalı takip edenlere bildirim gönderir.
// Takip: users/{alıcı}.channelFollows dizisi (alıcının kendi belgesi).
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Yalnızca POST kabul edilir.' });
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return res.status(401).json({ error: 'Yetkisiz.' });
  let senderUid;
  try {
    senderUid = (await admin.auth().verifyIdToken(idToken)).uid;
  } catch (e) {
    return res.status(401).json({ error: 'Geçersiz oturum.' });
  }
  const channelId = String((req.body || {}).channelId || '');
  const postId = String((req.body || {}).postId || '');
  if (!ID_RE.test(channelId) || !ID_RE.test(postId)) return res.status(400).json({ error: 'Geçersiz kanal.' });

  try {
    const db = admin.firestore();
    const chSnap = await db.doc(`channels/${channelId}`).get();
    if (!chSnap.exists) return res.status(404).json({ error: 'Kanal yok.' });
    const ch = chSnap.data();
    const admins = Array.isArray(ch.admins) ? ch.admins : [];
    // yalnızca kanalın sahibi / yöneticileri bildirim tetikleyebilir
    if (ch.owner !== senderUid && !admins.includes(senderUid)) return res.status(403).json({ error: 'İzin yok.' });
    // yeni düzen: kanal paylaşımları chats/ch_<kanal>/messages altında (tüm mesaj türleri); eski: channels/<kanal>/posts
    let text = '';
    let kind = 'text';
    let created = 0;
    const msg = await db.doc(`chats/ch_${channelId}/messages/${postId}`).get();
    if (msg.exists) {
      const d = msg.data();
      if (d.senderUid !== senderUid) return res.status(403).json({ error: 'İzin yok.' });
      created = d.createdAt && d.createdAt.toMillis ? d.createdAt.toMillis() : Date.now();
      kind = String(d.type || 'text');
      text = String(d.text || d.question || '').trim();
    } else {
      const post = await db.doc(`channels/${channelId}/posts/${postId}`).get();
      if (!post.exists || post.data().uid !== senderUid) return res.status(403).json({ error: 'İzin yok.' });
      created = post.data().createdAt || 0;
      text = String(post.data().text || '').trim();
      kind = post.data().image ? 'image' : 'text';
    }
    // yalnızca yeni (son 10 dk) paylaşım için
    if (Date.now() - created > 10 * 60 * 1000 + 60000) return res.status(200).json({ success: false, reason: 'old' });

    const title = String(ch.name || 'Kanal').slice(0, 100);
    const labels = { image: 'Fotoğraf', video: 'Video', audio: 'Sesli mesaj', poll: 'Anket', location: 'Konum', contact: 'Kişi', document: 'Belge' };
    const label = labels[kind] || 'Yeni paylaşım';
    const body = (kind === 'poll' ? (label + (text ? ': ' + text : '')) : (text ? text : label)).slice(0, 120);

    const subs = await db.collection('users').where('channelFollows', 'array-contains', channelId).limit(500).get();
    let sent = 0;
    await Promise.all(subs.docs.map(async (doc) => {
      const u = doc.data();
      const uid = doc.id;
      if (uid === senderUid) return;
      const token = u.fcmToken || u.fcm_token || u.pushToken;
      if (!token) return;
      const data = { kind: 'channel', title, body, channelId };
      const platformStr = String(u.platform || '').toLowerCase();
      const isWeb = platformStr.includes('pwa') || platformStr.includes('web');
      const message = (isWeb || u.nativeMsgStyle === true)
        ? { data, android: { priority: 'high' }, token }
        : { notification: { title, body }, data, android: { priority: 'high', notification: { channelId: 'aurachat-messages' } }, token };
      try {
        await admin.messaging().send(message);
        sent++;
      } catch (err) {
        const code = (err && err.code) || '';
        if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
          try { await db.doc(`users/${uid}`).update({ fcmToken: admin.firestore.FieldValue.delete() }); } catch (e) {}
        }
      }
    }));
    return res.status(200).json({ success: true, sent });
  } catch (error) {
    console.error('channel-notify hatası:', error && error.message);
    return res.status(500).json({ error: 'Bildirim gönderilemedi.' });
  }
}
