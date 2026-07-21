const params = new URLSearchParams(window.location.search);
const token = params.get('token');

if (!token) {
    showAuthError('No access link found.');
} else {
    startApp();
}

function showAuthError(msg) {
    document.getElementById('authErrorMsg').textContent = msg;
    document.getElementById('authError').classList.remove('hidden');
}

function startApp() {
    const socket = io({ auth: { token } });

    let me = null;
    let channels = [];
    let directory = [];
    let activeChannelId = null;
    let typingTimeout = null;
    let selectedGroupMembers = new Set();

    socket.on('connect_error', (err) => showAuthError(err.message || 'Could not connect.'));

    socket.on('me', (user) => {
        me = user;
        document.getElementById('meName').textContent = user.name;
        document.getElementById('app').classList.remove('hidden');
        socket.emit('channels:list');
        socket.emit('directory:list');
    });

    socket.on('channels:refresh', () => socket.emit('channels:list'));

    socket.on('channels:list', (list) => {
        channels = list;
        renderChannelList();
    });

    socket.on('directory:list', (list) => {
        directory = list;
    });

    socket.on('presence:update', ({ userId, online }) => {
        directory.forEach(u => { if (u.id === userId) u.online = online; });
        channels.forEach(c => { if (c.other_user_id === userId) c.online = online; });
        renderChannelList();
        if (activeChannelId) {
            const active = channels.find(c => c.id === activeChannelId);
            if (active && active.other_user_id === userId) updatePresenceDot(online);
        }
    });

    socket.on('dm:opened', ({ channelId }) => {
        closeModal();
        socket.emit('channels:list');
        setTimeout(() => openChannel(channelId), 150); // give the list a moment to refresh with the new channel
    });

    socket.on('messages:list', ({ channelId, messages }) => {
        if (channelId !== activeChannelId) return;
        const box = document.getElementById('messages');
        box.innerHTML = messages.map(renderMessage).join('');
        box.scrollTop = box.scrollHeight;
    });

    socket.on('message:new', (msg) => {
        if (msg.channel_id !== activeChannelId) return;
        const box = document.getElementById('messages');
        box.insertAdjacentHTML('beforeend', renderMessage(msg));
        box.scrollTop = box.scrollHeight;
    });

    socket.on('typing:update', ({ channelId, name, typing }) => {
        if (channelId !== activeChannelId) return;
        const el = document.getElementById('typingIndicator');
        if (typing) {
            el.textContent = `${name} is typing...`;
            el.classList.remove('hidden');
        } else {
            el.classList.add('hidden');
        }
    });

    // ---------------- Rendering ----------------

    function initials(name) {
        return (name || '?').split(' ').map(p => p[0]).slice(0, 2).join('').toUpperCase();
    }

    function renderChannelList() {
        const box = document.getElementById('channelList');
        if (!channels.length) {
            box.innerHTML = '<p style="padding:16px;color:rgba(255,255,255,0.6);font-size:13px;">No conversations yet. Click + to start one.</p>';
            return;
        }
        box.innerHTML = channels.map(c => `
            <div class="channel-item ${c.id === activeChannelId ? 'active' : ''}" data-id="${c.id}">
                <div class="channel-avatar">
                    ${initials(c.display_name)}
                    ${c.type === 'dm' ? `<span class="dot ${c.online ? 'online' : ''}"></span>` : ''}
                </div>
                <div class="channel-info">
                    <div class="channel-name">${c.display_name}${c.type === 'group' ? ' (group)' : ''}</div>
                    <div class="channel-preview">${c.last_body ? escapeHtml(c.last_body) : 'No messages yet'}</div>
                </div>
                ${c.unread > 0 ? `<span class="unread-badge">${c.unread}</span>` : ''}
            </div>
        `).join('');

        box.querySelectorAll('.channel-item').forEach(el => {
            el.addEventListener('click', () => openChannel(parseInt(el.dataset.id, 10)));
        });
    }

    function renderMessage(m) {
        const mine = m.sender_id === me.id;
        const time = new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `
            <div class="msg ${mine ? 'mine' : ''}">
                ${!mine ? `<div class="msg-sender">${escapeHtml(m.sender_name)}</div>` : ''}
                <div class="msg-body">${escapeHtml(m.body)}</div>
                <div class="msg-time">${time}</div>
            </div>`;
    }

    function escapeHtml(s) {
        return (s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function updatePresenceDot(online) {
        const dot = document.getElementById('chatPresence');
        dot.className = 'presence-dot' + (online ? ' online' : '');
    }

    function openChannel(channelId) {
        activeChannelId = channelId;
        const c = channels.find(x => x.id === channelId);
        document.getElementById('emptyState').classList.add('hidden');
        document.getElementById('chatView').classList.remove('hidden');
        document.getElementById('chatTitle').textContent = c ? (c.display_name + (c.type === 'group' ? ' (group)' : '')) : 'Chat';
        updatePresenceDot(c ? !!c.online : false);
        document.getElementById('typingIndicator').classList.add('hidden');
        renderChannelList();

        socket.emit('channel:join', channelId);
        socket.emit('messages:list', { channelId });
    }

    // ---------------- Message form ----------------

    document.getElementById('messageForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const input = document.getElementById('messageInput');
        const body = input.value.trim();
        if (!body || !activeChannelId) return;
        socket.emit('message:send', { channelId: activeChannelId, body });
        socket.emit('typing:stop', activeChannelId);
        input.value = '';
    });

    document.getElementById('messageInput').addEventListener('input', () => {
        if (!activeChannelId) return;
        socket.emit('typing:start', activeChannelId);
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => socket.emit('typing:stop', activeChannelId), 2500);
    });

    // ---------------- New chat modal ----------------

    const modal = document.getElementById('newChatModal');
    function openModal() {
        modal.classList.remove('hidden');
        renderDirectory();
    }
    function closeModal() {
        modal.classList.add('hidden');
        selectedGroupMembers.clear();
        document.getElementById('groupNameInput').value = '';
    }
    document.getElementById('newChatBtn').addEventListener('click', openModal);
    document.getElementById('closeModalBtn').addEventListener('click', closeModal);

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            document.getElementById('dmTab').classList.toggle('hidden', btn.dataset.tab !== 'dm');
            document.getElementById('groupTab').classList.toggle('hidden', btn.dataset.tab !== 'group');
        });
    });

    function renderDirectory() {
        const dmBox = document.getElementById('directoryList');
        dmBox.innerHTML = directory.map(u => `
            <div class="directory-item" data-id="${u.id}" data-mode="dm">
                <div class="channel-avatar">${initials(u.name)}<span class="dot ${u.online ? 'online' : ''}"></span></div>
                <div><div class="name">${escapeHtml(u.name)}</div><div class="title">${escapeHtml(u.title || u.role)}</div></div>
            </div>
        `).join('');
        dmBox.querySelectorAll('.directory-item').forEach(el => {
            el.addEventListener('click', () => socket.emit('dm:open', parseInt(el.dataset.id, 10)));
        });

        const groupBox = document.getElementById('groupMemberList');
        groupBox.innerHTML = directory.map(u => `
            <label class="directory-item" style="cursor:pointer;">
                <input type="checkbox" value="${u.id}" style="margin-right:6px;">
                <div class="channel-avatar">${initials(u.name)}</div>
                <div><div class="name">${escapeHtml(u.name)}</div><div class="title">${escapeHtml(u.title || u.role)}</div></div>
            </label>
        `).join('');
        groupBox.querySelectorAll('input[type=checkbox]').forEach(cb => {
            cb.addEventListener('change', () => {
                const id = parseInt(cb.value, 10);
                if (cb.checked) selectedGroupMembers.add(id); else selectedGroupMembers.delete(id);
            });
        });
    }

    document.getElementById('createGroupBtn').addEventListener('click', () => {
        const name = document.getElementById('groupNameInput').value.trim();
        if (!name) return alert('Give the group a name.');
        if (selectedGroupMembers.size === 0) return alert('Pick at least one person.');
        socket.emit('group:create', { name, memberIds: [...selectedGroupMembers] });
    });
}
