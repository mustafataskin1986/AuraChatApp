// Grup davet bağlantısı: https://aurachat-amber.vercel.app/api/g?c=KOD
// Telefonda AuraChat yüklüyse uygulamayı açar (gruba katılma penceresi gelir), değilse bilgi sayfası gösterir.
module.exports = (req, res) => {
  const c = String((req.query && req.query.c) || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  const intent = 'intent://g/' + c + '#Intent;scheme=aurachat;package=com.aurachat;end';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AuraChat</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="AuraChat">
<meta property="og:title" content="AuraChat grubuna katıl">
<meta property="og:description" content="Bu bağlantıyla AuraChat grubuna katılabilirsin">
<meta property="og:image" content="https://aurachat-amber.vercel.app/aurachat-card.png">
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b141a;color:#e9edef;font-family:system-ui,sans-serif;text-align:center}
.c{padding:28px;max-width:360px}
h1{font-size:22px;margin:0 0 10px}
p{color:#8696a0;font-size:15px;line-height:1.5;margin:0 0 22px}
a{display:inline-block;background:#22c55e;color:#04210f;text-decoration:none;font-weight:600;padding:13px 28px;border-radius:50px;font-size:16px}
</style></head><body><div class="c">
<h1>AuraChat grubuna davet edildin</h1>
<p>AuraChat yüklüyse uygulama otomatik açılır ve gruba katılabilirsin.</p>
<a id="open" href="${intent}" style="display:none">AuraChat'te aç</a>
</div>
<script>
var btn = document.getElementById('open');
${c ? `setTimeout(function(){ location.href = ${JSON.stringify(intent)}; }, 250);
var shown = false;
function showBtn(){ if (!shown && !document.hidden) { shown = true; btn.style.display = 'inline-block'; } }
document.addEventListener('visibilitychange', function(){ if (document.hidden) shown = true; });
setTimeout(showBtn, 2200);` : `btn.style.display = 'inline-block';`}
</script></body></html>`);
};
