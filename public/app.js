(function () {
  const $ = (id) => document.getElementById(id);
  const landing = $('landing');
  const authOverlay = $('authOverlay');
  const app = $('app');
  const searchBox = $('searchBox');
  const chatWindow = $('chatWindow');
  const messagesEl = $('messages');
  const statusDot = $('statusDot');
  const statusText = $('statusText');

  let socket = null;
  let currentPartnerUsername = null;
  let me = null;

  // ---------------- Auth modal wiring ----------------
  $('startBtn').addEventListener('click', () => { authOverlay.style.display = 'flex'; });
  $('cancelAuth').addEventListener('click', () => { authOverlay.style.display = 'none'; });

  $('tabLogin').addEventListener('click', () => switchTab('login'));
  $('tabRegister').addEventListener('click', () => switchTab('register'));
  function switchTab(which) {
    $('tabLogin').classList.toggle('active', which === 'login');
    $('tabRegister').classList.toggle('active', which === 'register');
    $('loginForm').style.display = which === 'login' ? 'block' : 'none';
    $('registerForm').style.display = which === 'register' ? 'block' : 'none';
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    const username = $('loginUsername').value.trim();
    const password = $('loginPassword').value;
    try {
      const r = await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await r.json();
      if (!r.ok) { $('loginError').textContent = data.error || 'خطأ'; return; }
      me = data.user;
      enterApp();
    } catch (err) { $('loginError').textContent = 'تعذر الاتصال بالخادم'; }
  });

  $('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('registerError').textContent = '';
    const username = $('regUsername').value.trim();
    const password = $('regPassword').value;
    const ageConfirmed = $('regAge').checked;
    const rules = $('regRules').checked;
    if (!ageConfirmed || !rules) { $('registerError').textContent = 'يجب الموافقة على الشرطين أعلاه'; return; }
    try {
      const r = await fetch('/api/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, ageConfirmed })
      });
      const data = await r.json();
      if (!r.ok) { $('registerError').textContent = data.error || 'خطأ'; return; }
      me = data.user;
      enterApp();
    } catch (err) { $('registerError').textContent = 'تعذر الاتصال بالخادم'; }
  });

  // ---------------- Enter the app / connect socket ----------------
  function enterApp() {
    authOverlay.style.display = 'none';
    landing.style.display = 'none';
    app.style.display = 'flex';
    $('navUser').textContent = me ? ('مسجل بصفة ' + me.username) : '';

    socket = io({ withCredentials: true });

    socket.on('connect_error', (err) => {
      if (err && err.message === 'unauthorized') {
        alert('انتهت الجلسة أو تم إيقاف الحساب. سجّل الدخول من جديد.');
        location.reload();
      }
    });

    socket.on('searching', () => setStatus(true, 'جاري البحث عن شريك…'));

    socket.on('matched', ({ partnerUsername }) => {
      currentPartnerUsername = partnerUsername;
      setStatus(false, 'متصل');
      searchBox.style.display = 'none';
      chatWindow.style.display = 'flex';
      $('reportBtn').style.display = 'inline-block';
      $('blockBtn').style.display = 'inline-block';
      messagesEl.innerHTML = '';
      $('strangerName').textContent = partnerUsername;
      $('strangerAvatar').textContent = partnerUsername.charAt(0).toUpperCase();
      addSystemMsg('تم ربطك بشريك جديد. كن لطيفًا 🙂');
    });

    socket.on('message', ({ text, from }) => addMsg(text, 'them'));
    socket.on('system', (text) => addSystemMsg(text));

    socket.on('partner_left', () => {
      addSystemMsg('غادر الطرف الآخر المحادثة.');
      $('reportBtn').style.display = 'none';
      $('blockBtn').style.display = 'none';
      setTimeout(findNext, 900);
    });

    socket.on('left', () => { /* self left cleanly */ });
    socket.on('banned', () => { alert('تم إيقاف حسابك بسبب عدة بلاغات.'); location.reload(); });

    findNext();
  }

  function setStatus(searching, label) {
    statusDot.classList.toggle('searching', searching);
    statusText.textContent = label;
    searchBox.style.display = searching ? 'flex' : 'none';
    chatWindow.style.display = searching ? 'none' : 'flex';
  }

  function findNext() {
    currentPartnerUsername = null;
    $('reportBtn').style.display = 'none';
    $('blockBtn').style.display = 'none';
    setStatus(true, 'جاري البحث عن شريك…');
    socket.emit('find');
  }

  function addMsg(text, who) {
    const div = document.createElement('div');
    div.className = 'msg ' + who;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  function addSystemMsg(text) {
    const div = document.createElement('div');
    div.className = 'msg system';
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  $('sendBtn').addEventListener('click', sendMessage);
  $('msgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMessage(); });
  function sendMessage() {
    const input = $('msgInput');
    const val = input.value.trim();
    if (!val || !socket) return;
    socket.emit('message', val);
    addMsg(val, 'me');
    input.value = '';
  }

  $('endBtn').addEventListener('click', () => { socket.emit('leave'); findNext(); });

  $('reportBtn').addEventListener('click', async () => {
    if (!currentPartnerUsername) return;
    const reason = prompt('وش سبب الإبلاغ؟ (اختياري)') || '';
    await fetch('/api/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reportedUsername: currentPartnerUsername, reason })
    });
    alert('تم إرسال البلاغ. شكرًا لمساعدتك في الحفاظ على أمان المجتمع.');
    socket.emit('leave'); findNext();
  });

  $('blockBtn').addEventListener('click', async () => {
    if (!currentPartnerUsername) return;
    await fetch('/api/block', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockedUsername: currentPartnerUsername })
    });
    socket.emit('leave'); findNext();
  });

  // If already logged in (session cookie), skip straight to the app.
  fetch('/api/me').then(r => r.json()).then(data => {
    if (data.user) { me = data.user; enterApp(); }
  });
})();
