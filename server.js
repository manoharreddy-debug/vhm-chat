const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const pool = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(__dirname + '/public'));

// ---------------------------------------------------------------
// PRESENCE — in-memory map of userId -> Set of connected socket ids.
// A user only counts as "offline" after ALL their sockets have been gone
// for a short grace period, so a page refresh doesn't flicker their status.
// ---------------------------------------------------------------
const presence = new Map(); // userId -> Set<socketId>
const offlineTimers = new Map(); // userId -> Timeout

function broadcastPresence(userId, isOnline) {
    io.emit('presence:update', { userId, online: isOnline });
}

// ---------------------------------------------------------------
// AUTH BRIDGE — validate the one-time token minted by the PHP app.
// ---------------------------------------------------------------
async function consumeToken(token) {
    const conn = await pool.getConnection();
    try {
        const [rows] = await conn.query(
            'SELECT * FROM chat_auth_tokens WHERE token=? AND used=0 AND expires_at > NOW()',
            [token]
        );
        if (!rows.length) return null;
        await conn.query('UPDATE chat_auth_tokens SET used=1 WHERE token=?', [token]);

        const [users] = await conn.query(
            'SELECT id, name, role, title, department FROM users WHERE id=? AND status="active"',
            [rows[0].user_id]
        );
        return users[0] || null;
    } finally {
        conn.release();
    }
}

// ---------------------------------------------------------------
// SOCKET.IO
// ---------------------------------------------------------------
io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('No token provided.'));

    const user = await consumeToken(token);
    if (!user) return next(new Error('Link expired or invalid — go back and click Team Chat again.'));

    socket.data.user = user;
    next();
});

io.on('connection', (socket) => {
    const user = socket.data.user;
    socket.join(`user_${user.id}`); // personal room for cross-channel pushes

    // presence bookkeeping
    if (!presence.has(user.id)) presence.set(user.id, new Set());
    presence.get(user.id).add(socket.id);
    if (offlineTimers.has(user.id)) { clearTimeout(offlineTimers.get(user.id)); offlineTimers.delete(user.id); }
    if (presence.get(user.id).size === 1) broadcastPresence(user.id, true);

    socket.emit('me', user);

    // ---- Directory: everyone else, for starting new DMs/groups ----
    socket.on('directory:list', async () => {
        const [rows] = await pool.query(
            'SELECT id, name, role, title, department FROM users WHERE id != ? AND status="active" ORDER BY name',
            [user.id]
        );
        socket.emit('directory:list', rows.map(u => ({ ...u, online: presence.has(u.id) && presence.get(u.id).size > 0 })));
    });

    // ---- Channel list: DMs + groups this user belongs to, with unread counts ----
    async function sendChannelList() {
        const [rows] = await pool.query(`
            SELECT c.id, c.name, c.type, m.last_read_message_id,
                   (SELECT body FROM chat_messages WHERE channel_id=c.id ORDER BY id DESC LIMIT 1) AS last_body,
                   (SELECT created_at FROM chat_messages WHERE channel_id=c.id ORDER BY id DESC LIMIT 1) AS last_time,
                   (SELECT COUNT(*) FROM chat_messages WHERE channel_id=c.id AND id > m.last_read_message_id) AS unread
            FROM chat_channels c
            JOIN chat_channel_members m ON m.channel_id = c.id
            WHERE m.user_id = ?
        `, [user.id]);

        for (const row of rows) {
            if (row.type === 'dm') {
                const [[other]] = await pool.query(`
                    SELECT u.id, u.name FROM chat_channel_members cm
                    JOIN users u ON u.id = cm.user_id
                    WHERE cm.channel_id = ? AND cm.user_id != ?
                `, [row.id, user.id]);
                row.display_name = other ? other.name : 'Unknown';
                row.other_user_id = other ? other.id : null;
                row.online = other ? (presence.has(other.id) && presence.get(other.id).size > 0) : false;
            } else {
                row.display_name = row.name;
            }
        }
        rows.sort((a, b) => new Date(b.last_time || 0) - new Date(a.last_time || 0));
        socket.emit('channels:list', rows);
    }
    socket.on('channels:list', sendChannelList);

    // ---- Open/create a DM with someone ----
    socket.on('dm:open', async (otherUserId) => {
        otherUserId = parseInt(otherUserId, 10);
        if (!otherUserId || otherUserId === user.id) return;

        const [existing] = await pool.query(`
            SELECT c.id FROM chat_channels c
            JOIN chat_channel_members m1 ON m1.channel_id=c.id AND m1.user_id=?
            JOIN chat_channel_members m2 ON m2.channel_id=c.id AND m2.user_id=?
            WHERE c.type='dm' LIMIT 1
        `, [user.id, otherUserId]);

        let channelId;
        if (existing.length) {
            channelId = existing[0].id;
        } else {
            const [result] = await pool.query(
                'INSERT INTO chat_channels (type, created_by) VALUES ("dm", ?)', [user.id]
            );
            channelId = result.insertId;
            await pool.query('INSERT INTO chat_channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)',
                [channelId, user.id, channelId, otherUserId]);
        }
        socket.emit('dm:opened', { channelId });
        sendChannelList();
    });

    // ---- Create a group channel ----
    socket.on('group:create', async ({ name, memberIds }) => {
        name = (name || '').trim().slice(0, 100);
        if (!name || !Array.isArray(memberIds) || !memberIds.length) return;

        const [result] = await pool.query('INSERT INTO chat_channels (name, type, created_by) VALUES (?, "group", ?)', [name, user.id]);
        const channelId = result.insertId;
        const members = [...new Set([user.id, ...memberIds.map(Number)])];
        const values = members.map(id => [channelId, id]);
        await pool.query('INSERT INTO chat_channel_members (channel_id, user_id) VALUES ?', [values]);

        members.forEach(id => io.to(`user_${id}`).emit('channels:refresh'));
        socket.emit('dm:opened', { channelId });
    });

    // ---- Join a channel room (must be a member) ----
    socket.on('channel:join', async (channelId) => {
        channelId = parseInt(channelId, 10);
        const [rows] = await pool.query('SELECT 1 FROM chat_channel_members WHERE channel_id=? AND user_id=?', [channelId, user.id]);
        if (!rows.length) return socket.emit('error_message', 'Not a member of that channel.');
        socket.join(`channel_${channelId}`);
    });

    // ---- Load messages (most recent 50, or older with `before`) ----
    socket.on('messages:list', async ({ channelId, before }) => {
        channelId = parseInt(channelId, 10);
        const member = await pool.query('SELECT 1 FROM chat_channel_members WHERE channel_id=? AND user_id=?', [channelId, user.id]);
        if (!member[0].length) return;

        let rows;
        if (before) {
            [rows] = await pool.query(`
                SELECT m.*, u.name AS sender_name FROM chat_messages m JOIN users u ON u.id=m.sender_id
                WHERE m.channel_id=? AND m.id < ? ORDER BY m.id DESC LIMIT 50
            `, [channelId, before]);
        } else {
            [rows] = await pool.query(`
                SELECT m.*, u.name AS sender_name FROM chat_messages m JOIN users u ON u.id=m.sender_id
                WHERE m.channel_id=? ORDER BY m.id DESC LIMIT 50
            `, [channelId]);
        }
        rows.reverse();
        socket.emit('messages:list', { channelId, messages: rows, isFirstPage: !before });

        // mark read
        if (rows.length) {
            const maxId = Math.max(...rows.map(r => r.id));
            await pool.query('UPDATE chat_channel_members SET last_read_message_id=? WHERE channel_id=? AND user_id=? AND last_read_message_id < ?',
                [maxId, channelId, user.id, maxId]);
        }
    });

    // ---- Send a message ----
    socket.on('message:send', async ({ channelId, body }) => {
        channelId = parseInt(channelId, 10);
        body = (body || '').trim().slice(0, 4000);
        if (!body) return;

        const member = await pool.query('SELECT 1 FROM chat_channel_members WHERE channel_id=? AND user_id=?', [channelId, user.id]);
        if (!member[0].length) return;

        const [result] = await pool.query('INSERT INTO chat_messages (channel_id, sender_id, body) VALUES (?, ?, ?)', [channelId, user.id, body]);
        const msg = { id: result.insertId, channel_id: channelId, sender_id: user.id, sender_name: user.name, body, created_at: new Date().toISOString() };

        io.to(`channel_${channelId}`).emit('message:new', msg);
        await pool.query('UPDATE chat_channel_members SET last_read_message_id=? WHERE channel_id=? AND user_id=?', [msg.id, channelId, user.id]);

        // ping everyone in the channel (even if they're not actively viewing it) to refresh their sidebar
        const [members] = await pool.query('SELECT user_id FROM chat_channel_members WHERE channel_id=?', [channelId]);
        members.forEach(m => io.to(`user_${m.user_id}`).emit('channels:refresh'));
    });

    // ---- Typing indicator — ephemeral, never stored ----
    socket.on('typing:start', (channelId) => {
        socket.to(`channel_${channelId}`).emit('typing:update', { channelId, userId: user.id, name: user.name, typing: true });
    });
    socket.on('typing:stop', (channelId) => {
        socket.to(`channel_${channelId}`).emit('typing:update', { channelId, userId: user.id, name: user.name, typing: false });
    });

    // ---- Disconnect / presence grace period ----
    socket.on('disconnect', () => {
        const set = presence.get(user.id);
        if (!set) return;
        set.delete(socket.id);
        if (set.size === 0) {
            const timer = setTimeout(() => {
                if ((presence.get(user.id) || new Set()).size === 0) broadcastPresence(user.id, false);
                offlineTimers.delete(user.id);
            }, 10000); // 10s grace period
            offlineTimers.set(user.id, timer);
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`VHM Chat listening on port ${PORT}`));
