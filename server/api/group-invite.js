// Grup davet bağlantısı / QR: bağlantı al, sıfırla, bilgi gör, katıl. Firebase Admin ile çalışır (Firestore kuralları gevşetilmez).
// POST /api/group-invite   Authorization: Bearer <Firebase ID token>
//   {action:'get',   groupId}  -> {code}            (yönetici ya da üye ekleme izni açıksa üye)
//   {action:'reset', groupId}  -> {code}            (yalnızca yönetici; eski bağlantı ölür)
//   {action:'info',  code}     -> {groupId,name,photo,count,isMember}
//   {action:'join',  code}     -> {groupId,name}
import crypto from 'crypto';
import { admin, ID_RE } from './_push.js';

const CODE_RE = /^[A-Za-z0-9]{16,40}$/;
const MAX_MEMBERS = 1024;

function newCode() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const b = crypto.randomBytes(22);
  let s = '';
  for (let i = 0; i < 22; i++) s += abc[b[i] % abc.length];
  return s;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Yalnızca POST kabul edilir.' });
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return res.status(401).json({ error: 'Yetkisiz.' });
  let uid;
  try { uid = (await admin.auth().verifyIdToken(idToken)).uid; }
  catch (e) { return res.status(401).json({ error: 'Geçersiz oturum.' }); }

  const db = admin.firestore();
  const FV = admin.firestore.FieldValue;
  const { action } = req.body || {};

  try {
    // ---- bağlantıyı al / sıfırla ----
    if (action === 'get' || action === 'reset') {
      const groupId = String((req.body || {}).groupId || '');
      if (!ID_RE.test(groupId)) return res.status(400).json({ error: 'Geçersiz grup.' });
      const ref = db.doc(`groups/${groupId}`);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'Grup yok.' });
      const g = snap.data();
      const members = Array.isArray(g.members) ? g.members : [];
      if (!members.includes(uid)) return res.status(403).json({ error: 'İzin yok.' });
      const isAdmin = g.createdBy === uid || (Array.isArray(g.admins) && g.admins.includes(uid));
      if (action === 'reset' && !isAdmin) return res.status(403).json({ error: 'Yalnızca yöneticiler sıfırlayabilir.' });
      if (!isAdmin && g.permAdd === false) return res.status(403).json({ error: 'Yalnızca yöneticiler davet bağlantısı alabilir.' });
      let code = typeof g.inviteCode === 'string' && CODE_RE.test(g.inviteCode) ? g.inviteCode : '';
      if (action === 'reset' && code) { await db.doc(`groupInvites/${code}`).delete().catch(() => {}); code = ''; }
      if (!code) {
        code = newCode();
        await db.doc(`groupInvites/${code}`).set({ groupId, createdBy: uid, createdAt: FV.serverTimestamp() });
        await ref.update({ inviteCode: code });
      }
      return res.status(200).json({ code });
    }

    // ---- bağlantıdan grubu bul ----
    const code = String((req.body || {}).code || '');
    if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Geçersiz bağlantı.' });
    const inv = await db.doc(`groupInvites/${code}`).get();
    if (!inv.exists) return res.status(404).json({ error: 'Bu bağlantı geçersiz ya da sıfırlanmış.' });
    const groupId = inv.data().groupId;
    const ref = db.doc(`groups/${groupId}`);
    const snap = await ref.get();
    if (!snap.exists || snap.data().inviteCode !== code) return res.status(404).json({ error: 'Bu bağlantı geçersiz ya da sıfırlanmış.' });
    const g = snap.data();
    const members = Array.isArray(g.members) ? g.members : [];

    if (action === 'info') {
      return res.status(200).json({ groupId, name: g.name || 'Grup', photo: typeof g.photo === 'string' && g.photo.length < 200000 ? g.photo : '', count: members.length, isMember: members.includes(uid) });
    }

    if (action === 'join') {
      if (members.includes(uid)) return res.status(200).json({ groupId, name: g.name || 'Grup', already: true });
      if (members.length >= MAX_MEMBERS) return res.status(409).json({ error: 'Grup dolu.' });
      const u = await db.doc(`users/${uid}`).get();
      const myName = (u.exists && u.data().name) || 'Biri';
      const text = `${myName} bağlantıyla katıldı`;
      await ref.update({ members: FV.arrayUnion(uid), former: FV.arrayRemove(uid) });
      const batch = db.batch();
      // katılanın listesi
      batch.set(db.doc(`users/${uid}/chats/${groupId}`), {
        isGroup: true, groupName: g.name || 'Grup', lastMessage: text, lastMessageTime: FV.serverTimestamp(),
        lastSenderUid: uid, lastSenderName: myName, lastMessageRead: true, lastMessageDelivered: true,
        unreadCount: 0, clearedAt: FV.delete(), notMember: false, updatedAt: FV.serverTimestamp()
      }, { merge: true });
      // diğer üyelerin listesi
      for (const m of members) {
        batch.set(db.doc(`users/${m}/chats/${groupId}`), {
          isGroup: true, groupName: g.name || 'Grup', lastMessage: text, lastMessageTime: FV.serverTimestamp(),
          lastSenderUid: uid, lastSenderName: myName, lastMessageRead: false, lastMessageDelivered: false,
          unreadCount: FV.increment(1), lastSys: 'add', lastSysUids: [uid], lastSysNames: [myName], lastSysText: text,
          updatedAt: FV.serverTimestamp()
        }, { merge: true });
      }
      batch.set(db.collection(`chats/${groupId}/messages`).doc(), {
        type: 'system', text, senderUid: uid, senderName: myName, mentions: [uid], mentionNames: [myName],
        createdAt: FV.serverTimestamp(), read: false
      });
      await batch.commit();
      return res.status(200).json({ groupId, name: g.name || 'Grup' });
    }
    return res.status(400).json({ error: 'Bilinmeyen işlem.' });
  } catch (err) {
    console.error('group-invite hatası:', err);
    return res.status(500).json({ error: 'İşlem yapılamadı.' });
  }
}
