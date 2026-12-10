package com.clipsync.app;

import android.os.Build;
import android.util.Base64;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Lightweight zero-dependency embedded HTTP + RFC 6455 WebSocket LAN host for Android.
 * Enables direct Android <-> Android (and Android <-> PC) real-time E2EE note sync & WebRTC
 * file signaling over the same Wi-Fi or mobile hotspot with zero external servers.
 */
public final class AndroidLanHostServer {

    private static final int DEFAULT_PORT = 8432;
    private static final int MAX_PORT = 8442;
    private static final int DISCOVERY_PORT = 8433;
    private static final String DISCOVERY_PROBE = "NOTEJOTTER_DISCOVER_V1";
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final int MAX_WS_PAYLOAD = 2 * 1024 * 1024;
    private static final int MAX_PIN_ATTEMPTS = 5;
    private static final long PIN_LOCKOUT_MS = 2 * 60 * 1000L;
    private static final long RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000L;

    private final SecureRandom random = new SecureRandom();
    private final String hostToken;
    private volatile String pin;
    private volatile int port = DEFAULT_PORT;
    private volatile boolean running = false;

    private ServerSocket serverSocket;
    private DatagramSocket discoverySocket;
    private Thread acceptThread;
    private Thread discoveryThread;

    // Room state (DEFAULT local room)
    private final Object stateLock = new Object();
    private String noteId = "note-1";
    private String noteContent = "";
    private String noteColor = "yellow";
    private String noteFontSize = "base";
    private long noteUpdatedAt = 0L;
    private String noteUpdatedBy = "Android Host";
    private int noteRev = 1;
    private boolean noteIsDefault = true;
    private final List<String> noteFileIds = new ArrayList<>();
    private final List<JSONObject> history = new ArrayList<>();
    private final List<JSONObject> files = new ArrayList<>();
    private final Set<String> deletedIds = new HashSet<>();
    private final Set<String> deletedContents = new HashSet<>();
    private long lastClearedAt = 0L;

    private final List<ClientConn> clients = new CopyOnWriteArrayList<>();
    private final Map<String, RateLimitEntry> pinRateLimits = new ConcurrentHashMap<>();

    private static final class RateLimitEntry {
        int failedCount;
        long lockedUntil;
        long lastAttempt;
    }

    private static final class ClientConn {
        final Socket socket;
        final OutputStream out;
        final String remoteIp;
        final boolean isLoopback;
        volatile boolean authenticated = false;
        volatile boolean isHost = false;
        volatile String deviceId = "";
        volatile String deviceName = "Device";
        volatile String deviceType = "mobile";
        volatile boolean closed = false;

        ClientConn(Socket socket, OutputStream out, String remoteIp, boolean isLoopback) {
            this.socket = socket;
            this.out = out;
            this.remoteIp = remoteIp;
            this.isLoopback = isLoopback;
        }

        synchronized void sendText(String text) {
            if (closed) return;
            try {
                byte[] payload = text.getBytes(StandardCharsets.UTF_8);
                writeWsFrame(out, 0x1, payload);
            } catch (Exception e) {
                closeQuietly();
            }
        }

        synchronized void sendPong(byte[] payload) {
            if (closed) return;
            try {
                writeWsFrame(out, 0xA, payload != null ? payload : new byte[0]);
            } catch (Exception e) {
                closeQuietly();
            }
        }

        void closeQuietly() {
            closed = true;
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    public AndroidLanHostServer() {
        byte[] tok = new byte[24];
        random.nextBytes(tok);
        this.hostToken = Base64.encodeToString(tok, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        this.pin = generatePin();
    }

    private String generatePin() {
        return String.valueOf(1000 + random.nextInt(9000));
    }

    public boolean isRunning() {
        return running;
    }

    public int getPort() {
        return port;
    }

    public String getPin() {
        return pin;
    }

    public String getHostToken() {
        return hostToken;
    }

    public String getDeviceLabel() {
        String model = Build.MODEL != null ? Build.MODEL.trim() : "Android";
        return model.length() > 40 ? model.substring(0, 40) : model;
    }

    public synchronized JSONObject start() {
        JSONObject out = new JSONObject();
        try {
            if (running && serverSocket != null && !serverSocket.isClosed()) {
                out.put("ok", true);
                out.put("ip", getLocalLanIp());
                out.put("port", port);
                out.put("pin", pin);
                out.put("hostToken", hostToken);
                out.put("deviceName", getDeviceLabel());
                return out;
            }

            ServerSocket bound = null;
            int chosenPort = DEFAULT_PORT;
            for (int p = DEFAULT_PORT; p <= MAX_PORT; p++) {
                try {
                    bound = new ServerSocket(p, 32, InetAddress.getByName("0.0.0.0"));
                    bound.setReuseAddress(true);
                    chosenPort = p;
                    break;
                } catch (IOException ignored) {}
            }
            if (bound == null) {
                out.put("ok", false);
                out.put("reason", "Could not bind local Wi-Fi port");
                return out;
            }

            this.serverSocket = bound;
            this.port = chosenPort;
            this.running = true;

            acceptThread = new Thread(this::acceptLoop, "NoteJotter-AndroidHost-Accept");
            acceptThread.setDaemon(true);
            acceptThread.start();

            startDiscoveryResponder();

            out.put("ok", true);
            out.put("ip", getLocalLanIp());
            out.put("port", port);
            out.put("pin", pin);
            out.put("hostToken", hostToken);
            out.put("deviceName", getDeviceLabel());
            return out;
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("reason", "Failed to start local host");
            } catch (Exception ignored) {}
            return out;
        }
    }

    public synchronized void stop() {
        running = false;
        if (discoverySocket != null) {
            try { discoverySocket.close(); } catch (Exception ignored) {}
            discoverySocket = null;
        }
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
            serverSocket = null;
        }
        for (ClientConn c : clients) {
            c.closeQuietly();
        }
        clients.clear();
    }

    public synchronized String regeneratePin() {
        this.pin = generatePin();
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "pin:updated");
            msg.put("pin", this.pin);
            broadcast(msg, null);
        } catch (Exception ignored) {}
        return this.pin;
    }

    public boolean kickDevice(String targetDeviceId) {
        if (targetDeviceId == null || targetDeviceId.isEmpty()) return false;
        boolean removed = false;
        for (ClientConn c : clients) {
            if (!c.isHost && targetDeviceId.equals(c.deviceId)) {
                try {
                    JSONObject err = new JSONObject();
                    err.put("type", "auth:error");
                    err.put("kicked", true);
                    err.put("requiresPin", true);
                    err.put("message", "Disconnected by host");
                    c.sendText(err.toString());
                } catch (Exception ignored) {}
                c.closeQuietly();
                clients.remove(c);
                removed = true;
            }
        }
        if (removed) {
            regeneratePin();
            pruneFilesForDevice(targetDeviceId);
            broadcastPresence("kicked", null);
        }
        return removed;
    }

    public int getRemoteClientCount() {
        int count = 0;
        for (ClientConn c : clients) {
            if (c.authenticated && !c.isHost && !c.closed) count++;
        }
        return count;
    }

    public String getLocalLanIp() {
        String bestFallback = "127.0.0.1";
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName() != null ? ni.getName().toLowerCase(Locale.ROOT) : "";
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (!(addr instanceof Inet4Address) || addr.isLoopbackAddress()) continue;
                    String ip = addr.getHostAddress();
                    if (ip == null) continue;
                    // Prioritize Wi-Fi (wlan) or Mobile Hotspot (ap/swlan) private IPv4 addresses
                    if (name.startsWith("wlan") || name.startsWith("ap") || name.startsWith("swlan")) {
                        if (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172.")) {
                            return ip;
                        }
                    }
                    if (bestFallback.equals("127.0.0.1") && (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172."))) {
                        bestFallback = ip;
                    }
                }
            }
        } catch (Exception ignored) {}
        return bestFallback;
    }

    private void startDiscoveryResponder() {
        discoveryThread = new Thread(() -> {
            try {
                DatagramSocket sock = new DatagramSocket(DISCOVERY_PORT, InetAddress.getByName("0.0.0.0"));
                sock.setBroadcast(true);
                discoverySocket = sock;
                byte[] buf = new byte[256];
                while (running && !sock.isClosed()) {
                    DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                    sock.receive(pkt);
                    String text = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8).trim();
                    if (!DISCOVERY_PROBE.equals(text)) continue;
                    JSONObject reply = new JSONObject();
                    reply.put("app", "NoteJotter");
                    reply.put("name", getDeviceLabel());
                    reply.put("ip", getLocalLanIp());
                    reply.put("port", port);
                    byte[] bytes = reply.toString().getBytes(StandardCharsets.UTF_8);
                    DatagramPacket outPkt = new DatagramPacket(bytes, bytes.length, pkt.getAddress(), pkt.getPort());
                    sock.send(outPkt);
                }
            } catch (Exception ignored) {}
        }, "NoteJotter-AndroidHost-Discovery");
        discoveryThread.setDaemon(true);
        discoveryThread.start();
    }

    private void acceptLoop() {
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            try {
                Socket socket = serverSocket.accept();
                if (clients.size() >= 32) {
                    try { socket.close(); } catch (Exception ignored) {}
                    continue;
                }
                Thread t = new Thread(() -> handleConnection(socket), "NoteJotter-AndroidHost-Client");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (!running) break;
            }
        }
    }

    private void handleConnection(Socket socket) {
        ClientConn conn = null;
        try {
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(15000); // Auth/header read timeout
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }
            String[] parts = requestLine.split(" ");
            String method = parts.length > 0 ? parts[0] : "GET";
            String path = parts.length > 1 ? parts[1] : "/";

            String wsKey = null;
            boolean isUpgrade = false;
            String line;
            int headerCount = 0;
            while ((line = readLine(in)) != null && !line.isEmpty() && headerCount++ < 64) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                    String v = line.substring(colon + 1).trim();
                    if ("sec-websocket-key".equals(k)) wsKey = v;
                    if ("upgrade".equals(k) && "websocket".equalsIgnoreCase(v)) isUpgrade = true;
                }
            }

            if (!isUpgrade || wsKey == null) {
                // Plain HTTP health check endpoint
                if ("OPTIONS".equalsIgnoreCase(method)) {
                    String resp = "HTTP/1.1 204 No Content\r\n"
                        + "Access-Control-Allow-Origin: *\r\n"
                        + "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
                        + "Access-Control-Allow-Headers: Content-Type\r\n"
                        + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } else if (path.startsWith("/api/health") || path.startsWith("/api/lan-info")) {
                    JSONObject info = new JSONObject();
                    info.put("status", "online");
                    info.put("e2ee", true);
                    info.put("tls", false);
                    info.put("port", port);
                    info.put("device", getDeviceLabel());
                    info.put("clients", getRemoteClientCount());
                    byte[] body = info.toString().getBytes(StandardCharsets.UTF_8);
                    String resp = "HTTP/1.1 200 OK\r\n"
                        + "Content-Type: application/json\r\n"
                        + "Access-Control-Allow-Origin: *\r\n"
                        + "Cache-Control: no-store\r\n"
                        + "Content-Length: " + body.length + "\r\n"
                        + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.UTF_8));
                    out.write(body);
                    out.flush();
                } else {
                    byte[] body = "NoteJotter Android LAN Host Active".getBytes(StandardCharsets.UTF_8);
                    String resp = "HTTP/1.1 200 OK\r\n"
                        + "Content-Type: text/plain\r\n"
                        + "Content-Length: " + body.length + "\r\n"
                        + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.UTF_8));
                    out.write(body);
                    out.flush();
                }
                socket.close();
                return;
            }

            // Complete RFC 6455 WebSocket handshake
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            byte[] digest = sha1.digest((wsKey + WS_GUID).getBytes(StandardCharsets.UTF_8));
            String accept = Base64.encodeToString(digest, Base64.NO_WRAP);
            String handshake = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
            out.write(handshake.getBytes(StandardCharsets.UTF_8));
            out.flush();

            String remoteIp = socket.getInetAddress() != null ? socket.getInetAddress().getHostAddress() : "unknown";
            boolean isLoopback = "127.0.0.1".equals(remoteIp) || "::1".equals(remoteIp);
            conn = new ClientConn(socket, out, remoteIp, isLoopback);
            clients.add(conn);

            // Clear short header timeout once WS is upgraded
            socket.setSoTimeout(0);

            // Frame read loop
            while (running && !conn.closed) {
                int b1 = in.read();
                if (b1 < 0) break;
                int b2 = in.read();
                if (b2 < 0) break;

                int opcode = b1 & 0x0F;
                boolean masked = (b2 & 0x80) != 0;
                long payloadLen = b2 & 0x7F;
                if (payloadLen == 126) {
                    int hi = in.read();
                    int lo = in.read();
                    if (hi < 0 || lo < 0) break;
                    payloadLen = ((hi & 0xFF) << 8) | (lo & 0xFF);
                } else if (payloadLen == 127) {
                    payloadLen = 0;
                    for (int i = 0; i < 8; i++) {
                        int b = in.read();
                        if (b < 0) return;
                        payloadLen = (payloadLen << 8) | (b & 0xFF);
                    }
                }
                if (payloadLen < 0 || payloadLen > MAX_WS_PAYLOAD) break;

                byte[] maskKey = new byte[4];
                if (masked) {
                    if (!readFully(in, maskKey, 0, 4)) break;
                }
                byte[] payload = new byte[(int) payloadLen];
                if (payloadLen > 0 && !readFully(in, payload, 0, (int) payloadLen)) break;
                if (masked) {
                    for (int i = 0; i < payload.length; i++) {
                        payload[i] = (byte) (payload[i] ^ maskKey[i % 4]);
                    }
                }

                if (opcode == 0x8) {
                    break; // Close frame
                } else if (opcode == 0x9) {
                    conn.sendPong(payload);
                } else if (opcode == 0x1) {
                    String text = new String(payload, StandardCharsets.UTF_8);
                    handleMessage(conn, text);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                conn.closeQuietly();
                clients.remove(conn);
                if (conn.authenticated && conn.deviceId != null && !conn.deviceId.isEmpty()) {
                    boolean stillOnline = false;
                    for (ClientConn other : clients) {
                        if (other.authenticated && !other.closed && conn.deviceId.equals(other.deviceId)) {
                            stillOnline = true;
                            break;
                        }
                    }
                    if (!stillOnline && pruneFilesForDevice(conn.deviceId)) {
                        broadcastFileSync();
                    }
                    broadcastPresence("left", conn.deviceName);
                }
            } else {
                try { socket.close(); } catch (Exception ignored) {}
            }
        }
    }

    private void handleMessage(ClientConn conn, String raw) {
        try {
            JSONObject msg = new JSONObject(raw);
            String type = msg.optString("type", "");
            if (type.isEmpty()) return;

            if ("ping".equals(type)) {
                JSONObject pong = new JSONObject();
                pong.put("type", "pong");
                pong.put("timestamp", msg.optLong("timestamp", System.currentTimeMillis()));
                pong.put("serverTime", System.currentTimeMillis());
                conn.sendText(pong.toString());
                return;
            }

            if ("join".equals(type)) {
                String providedToken = msg.optString("hostToken", "");
                boolean isLocalHost = conn.isLoopback && timingSafeEqual(providedToken, hostToken);

                if (!isLocalHost && pin != null && !pin.isEmpty()) {
                    long retrySec = checkRateLimit(conn.remoteIp);
                    if (retrySec > 0) {
                        JSONObject err = new JSONObject();
                        err.put("type", "auth:error");
                        err.put("sessionId", "DEFAULT");
                        err.put("requiresPin", true);
                        err.put("locked", true);
                        err.put("retryAfterSec", retrySec);
                        err.put("message", "Too many tries. Wait " + retrySec + "s");
                        conn.sendText(err.toString());
                        return;
                    }
                    String providedPin = msg.optString("pin", "");
                    if (!timingSafeEqual(providedPin, pin)) {
                        JSONObject fail = recordFailedPin(conn.remoteIp);
                        conn.sendText(fail.toString());
                        return;
                    }
                    pinRateLimits.remove(conn.remoteIp);
                }

                String devId = msg.optString("deviceId", "").trim();
                if (devId.isEmpty()) devId = "dev-" + UUID.randomUUID().toString().substring(0, 8);
                if (devId.length() > 64) devId = devId.substring(0, 64);
                String devName = msg.optString("deviceName", "Device");
                if (devName.length() > 64) devName = devName.substring(0, 64);
                String devType = msg.optString("deviceType", "mobile");
                if (!"desktop".equals(devType) && !"tablet".equals(devType)) devType = "mobile";

                conn.authenticated = true;
                conn.isHost = isLocalHost;
                conn.deviceId = devId;
                conn.deviceName = devName;
                conn.deviceType = devType;

                boolean noteChanged = false;
                boolean histChanged = false;
                JSONObject syncPayload = new JSONObject();
                synchronized (stateLock) {
                    JSONObject incomingNote = msg.optJSONObject("note");
                    if (incomingNote != null && incomingNote.has("content")) {
                        String incText = incomingNote.optString("content", "");
                        long incTime = Math.min(incomingNote.optLong("updatedAt", 0L), System.currentTimeMillis() + 5000L);
                        if ((noteIsDefault || noteContent.trim().isEmpty()) && !incText.trim().isEmpty()) {
                            noteContent = incText;
                            noteUpdatedAt = incTime > 0 ? incTime : System.currentTimeMillis();
                            noteUpdatedBy = devName;
                            noteRev = Math.max(noteRev, incomingNote.optInt("rev", 1));
                            noteIsDefault = false;
                            if (!incomingNote.optString("id", "").isEmpty()) {
                                noteId = incomingNote.optString("id");
                            }
                            updateNoteFileIdsLocked(incomingNote.optJSONArray("fileIds"));
                            noteChanged = true;
                        } else if (!incText.trim().isEmpty() && !incText.trim().equals(noteContent.trim()) && incTime > noteUpdatedAt) {
                            noteContent = incText;
                            noteUpdatedAt = incTime;
                            noteUpdatedBy = devName;
                            noteRev = Math.max(noteRev, incomingNote.optInt("rev", 1)) + 1;
                            noteIsDefault = false;
                            if (!incomingNote.optString("id", "").isEmpty()) {
                                noteId = incomingNote.optString("id");
                            }
                            updateNoteFileIdsLocked(incomingNote.optJSONArray("fileIds"));
                            noteChanged = true;
                        }
                    }

                    JSONArray incHist = msg.optJSONArray("history");
                    if (incHist != null && incHist.length() > 0) {
                        int before = history.size();
                        for (int i = 0; i < incHist.length() && history.size() < 50; i++) {
                            JSONObject clip = incHist.optJSONObject(i);
                            if (clip == null) continue;
                            String cText = clip.optString("content", "").trim();
                            String cId = clip.optString("id", "");
                            if (cText.isEmpty()) continue;
                            if (lastClearedAt > 0 && clip.optLong("timestamp", 0L) <= lastClearedAt) continue;
                            if (deletedIds.contains(cId) || deletedContents.contains(cText)) continue;
                            boolean exists = false;
                            for (JSONObject existing : history) {
                                if (cId.equals(existing.optString("id")) || cText.equals(existing.optString("content", "").trim())) {
                                    exists = true;
                                    break;
                                }
                            }
                            if (!exists) history.add(clip);
                        }
                        if (history.size() != before) histChanged = true;
                    }

                    syncPayload.put("type", "sync");
                    syncPayload.put("sessionId", "DEFAULT");
                    syncPayload.put("pin", pin);
                    syncPayload.put("note", buildNoteJsonLocked());
                    syncPayload.put("history", new JSONArray(history));
                    syncPayload.put("files", new JSONArray(files));
                    syncPayload.put("clients", buildAllClientsJson());
                    syncPayload.put("isHost", isLocalHost);
                }

                conn.sendText(syncPayload.toString());
                if (noteChanged) {
                    JSONObject upd = new JSONObject();
                    synchronized (stateLock) {
                        upd.put("type", "text:update");
                        upd.put("noteId", noteId);
                        upd.put("fileIds", new JSONArray(noteFileIds));
                        upd.put("content", noteContent);
                        upd.put("rev", noteRev);
                        upd.put("updatedAt", noteUpdatedAt);
                        upd.put("updatedBy", noteUpdatedBy);
                        upd.put("senderDeviceId", conn.deviceId);
                    }
                    broadcast(upd, conn);
                }
                if (histChanged) {
                    JSONObject hUpd = new JSONObject();
                    synchronized (stateLock) {
                        hUpd.put("type", "history:update");
                        hUpd.put("history", new JSONArray(history));
                    }
                    broadcast(hUpd, conn);
                }
                broadcastPresence(isLocalHost ? "host" : "joined", conn.deviceName);
                return;
            }

            if (!conn.authenticated) {
                JSONObject err = new JSONObject();
                err.put("type", "auth:error");
                err.put("requiresPin", true);
                err.put("message", "Authentication required");
                conn.sendText(err.toString());
                return;
            }

            if ("text:update".equals(type)) {
                if (!msg.has("content")) return;
                String content = msg.optString("content", "");
                JSONObject out = new JSONObject();
                synchronized (stateLock) {
                    noteRev = Math.max(noteRev, msg.optInt("rev", 0)) + 1;
                    if (!msg.optString("noteId", "").isEmpty()) {
                        noteId = msg.optString("noteId");
                    }
                    if (msg.has("fileIds")) {
                        updateNoteFileIdsLocked(msg.optJSONArray("fileIds"));
                    }
                    noteContent = content;
                    noteUpdatedAt = System.currentTimeMillis();
                    noteUpdatedBy = conn.deviceName;
                    noteIsDefault = false;

                    out.put("type", "text:update");
                    out.put("noteId", noteId);
                    out.put("fileIds", new JSONArray(noteFileIds));
                    out.put("content", noteContent);
                    out.put("rev", noteRev);
                    out.put("updatedAt", noteUpdatedAt);
                    out.put("updatedBy", noteUpdatedBy);
                    out.put("senderDeviceId", conn.deviceId);
                }
                broadcast(out, conn);
            } else if ("style:update".equals(type)) {
                JSONObject out = new JSONObject();
                synchronized (stateLock) {
                    if (!msg.optString("color", "").isEmpty()) noteColor = msg.optString("color");
                    if (!msg.optString("fontSize", "").isEmpty()) noteFontSize = msg.optString("fontSize");
                    out.put("type", "style:update");
                    out.put("color", noteColor);
                    out.put("fontSize", noteFontSize);
                }
                broadcast(out, conn);
            } else if ("history:add".equals(type)) {
                JSONObject clip = msg.optJSONObject("clip");
                if (clip == null || clip.optString("content", "").trim().isEmpty()) return;
                JSONObject out = new JSONObject();
                synchronized (stateLock) {
                    String clean = clip.optString("content", "").trim();
                    String id = clip.optString("id", "");
                    deletedIds.remove(id);
                    deletedContents.remove(clean);
                    Iterator<JSONObject> it = history.iterator();
                    while (it.hasNext()) {
                        JSONObject existing = it.next();
                        if (id.equals(existing.optString("id")) || clean.equals(existing.optString("content", "").trim())) {
                            it.remove();
                        }
                    }
                    history.add(0, clip);
                    while (history.size() > 50) history.remove(history.size() - 1);
                    out.put("type", "history:update");
                    out.put("history", new JSONArray(history));
                }
                broadcast(out, null);
            } else if ("clip:delete".equals(type)) {
                String clipId = msg.optString("clipId", "");
                String clipContent = msg.optString("clipContent", "").trim();
                JSONObject out = new JSONObject();
                synchronized (stateLock) {
                    if (!clipId.isEmpty()) deletedIds.add(clipId);
                    if (!clipContent.isEmpty()) deletedContents.add(clipContent);
                    Iterator<JSONObject> it = history.iterator();
                    while (it.hasNext()) {
                        JSONObject c = it.next();
                        if (clipId.equals(c.optString("id")) || (!clipContent.isEmpty() && clipContent.equals(c.optString("content", "").trim()))) {
                            deletedContents.add(c.optString("content", "").trim());
                            it.remove();
                        }
                    }
                    out.put("type", "history:update");
                    out.put("history", new JSONArray(history));
                }
                broadcast(out, null);
            } else if ("history:update".equals(type) || "clip:clear_history".equals(type)) {
                JSONObject out = new JSONObject();
                synchronized (stateLock) {
                    history.clear();
                    JSONArray arr = "clip:clear_history".equals(type) ? null : msg.optJSONArray("history");
                    if (arr == null || arr.length() == 0) {
                        lastClearedAt = System.currentTimeMillis();
                        deletedIds.clear();
                        deletedContents.clear();
                    } else {
                        for (int i = 0; i < arr.length() && i < 50; i++) {
                            JSONObject item = arr.optJSONObject(i);
                            if (item != null && !item.optString("content", "").trim().isEmpty()) {
                                history.add(item);
                            }
                        }
                    }
                    out.put("type", "history:update");
                    out.put("history", new JSONArray(history));
                }
                broadcast(out, null);
            } else if ("file:offer".equals(type)) {
                JSONObject rawFile = msg.optJSONObject("file");
                if (rawFile == null) return;
                String fileId = rawFile.optString("id", "").trim();
                String fileName = rawFile.optString("name", "");
                long size = rawFile.optLong("size", -1L);
                if (fileId.isEmpty() || fileName.isEmpty() || size < 0) return;
                JSONObject offer = new JSONObject();
                offer.put("id", fileId);
                offer.put("name", fileName);
                offer.put("size", size);
                offer.put("mime", rawFile.optString("mime", "application/octet-stream"));
                offer.put("senderDeviceId", conn.deviceId);
                offer.put("senderDeviceName", conn.deviceName);
                offer.put("createdAt", rawFile.optLong("createdAt", System.currentTimeMillis()));
                offer.put("encrypted", rawFile.optBoolean("encrypted", false));
                if (!rawFile.optString("noteId", "").isEmpty()) {
                    offer.put("noteId", rawFile.optString("noteId"));
                }
                synchronized (stateLock) {
                    Iterator<JSONObject> it = files.iterator();
                    while (it.hasNext()) {
                        if (fileId.equals(it.next().optString("id"))) it.remove();
                    }
                    files.add(0, offer);
                    while (files.size() > 50) files.remove(files.size() - 1);
                }
                broadcastFileSync();
            } else if ("file:remove".equals(type)) {
                String fileId = msg.optString("fileId", "").trim();
                if (fileId.isEmpty()) return;
                boolean changed = false;
                synchronized (stateLock) {
                    Iterator<JSONObject> it = files.iterator();
                    while (it.hasNext()) {
                        JSONObject f = it.next();
                        if (fileId.equals(f.optString("id")) && (conn.isHost || conn.deviceId.equals(f.optString("senderDeviceId")))) {
                            it.remove();
                            changed = true;
                        }
                    }
                }
                if (changed) broadcastFileSync();
            } else if ("file:request".equals(type)) {
                String targetDeviceId = msg.optString("targetDeviceId", "").trim();
                String fileId = msg.optString("fileId", "").trim();
                String transferId = msg.optString("transferId", "").trim();
                if (targetDeviceId.isEmpty() || fileId.isEmpty() || transferId.isEmpty()) return;
                JSONObject fwd = new JSONObject();
                fwd.put("type", "file:request");
                fwd.put("fileId", fileId);
                fwd.put("transferId", transferId);
                fwd.put("fromDeviceId", conn.deviceId);
                fwd.put("fromDeviceName", conn.deviceName);
                boolean sent = sendToDevice(targetDeviceId, fwd);
                if (!sent) {
                    JSONObject unavail = new JSONObject();
                    unavail.put("type", "rtc:signal");
                    unavail.put("transferId", transferId);
                    unavail.put("fromDeviceId", targetDeviceId);
                    JSONObject sig = new JSONObject();
                    sig.put("kind", "unavailable");
                    sig.put("reason", "Sender is offline");
                    unavail.put("signal", sig);
                    conn.sendText(unavail.toString());
                }
            } else if ("rtc:signal".equals(type)) {
                String targetDeviceId = msg.optString("targetDeviceId", "").trim();
                String transferId = msg.optString("transferId", "").trim();
                JSONObject signal = msg.optJSONObject("signal");
                if (targetDeviceId.isEmpty() || transferId.isEmpty() || signal == null) return;
                JSONObject fwd = new JSONObject();
                fwd.put("type", "rtc:signal");
                fwd.put("transferId", transferId);
                fwd.put("fromDeviceId", conn.deviceId);
                fwd.put("signal", signal);
                sendToDevice(targetDeviceId, fwd);
            } else if ("pin:update".equals(type) && conn.isHost) {
                String nextPin = msg.optString("pin", "").trim();
                if (nextPin.matches("^\\d{4}$")) {
                    pin = nextPin;
                    JSONObject out = new JSONObject();
                    out.put("type", "pin:updated");
                    out.put("pin", pin);
                    broadcast(out, null);
                }
            } else if ("device:kick".equals(type) && conn.isHost) {
                kickDevice(msg.optString("targetDeviceId", ""));
            } else if ("ping:notify".equals(type) || "ping:buzz".equals(type)) {
                JSONObject out = new JSONObject();
                out.put("type", "ping:notify");
                out.put("fromDevice", conn.deviceName);
                out.put("timestamp", System.currentTimeMillis());
                broadcast(out, conn);
            }
        } catch (Exception ignored) {}
    }

    private void updateNoteFileIdsLocked(JSONArray arr) {
        noteFileIds.clear();
        if (arr == null) return;
        for (int i = 0; i < arr.length() && i < 50; i++) {
            String id = arr.optString(i, "").trim();
            if (!id.isEmpty()) noteFileIds.add(id);
        }
    }

    private JSONObject buildNoteJsonLocked() throws Exception {
        JSONObject n = new JSONObject();
        n.put("id", noteId);
        n.put("content", noteContent);
        n.put("color", noteColor);
        n.put("fontSize", noteFontSize);
        n.put("updatedAt", noteUpdatedAt);
        n.put("updatedBy", noteUpdatedBy);
        n.put("rev", noteRev);
        n.put("isDefault", noteIsDefault);
        n.put("fileIds", new JSONArray(noteFileIds));
        return n;
    }

    private JSONArray buildAllClientsJson() throws Exception {
        JSONArray arr = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (ClientConn c : clients) {
            if (!c.authenticated || c.closed || seen.contains(c.deviceId)) continue;
            seen.add(c.deviceId);
            JSONObject obj = new JSONObject();
            obj.put("deviceId", c.deviceId);
            obj.put("deviceName", c.deviceName);
            obj.put("deviceType", c.deviceType);
            arr.put(obj);
        }
        return arr;
    }

    private boolean pruneFilesForDevice(String deviceId) {
        boolean changed = false;
        synchronized (stateLock) {
            Iterator<JSONObject> it = files.iterator();
            while (it.hasNext()) {
                if (deviceId.equals(it.next().optString("senderDeviceId"))) {
                    it.remove();
                    changed = true;
                }
            }
        }
        return changed;
    }

    private void broadcastFileSync() {
        try {
            JSONObject out = new JSONObject();
            synchronized (stateLock) {
                out.put("type", "file:sync");
                out.put("files", new JSONArray(files));
            }
            broadcast(out, null);
        } catch (Exception ignored) {}
    }

    private void broadcastPresence(String event, String deviceName) {
        try {
            JSONObject out = new JSONObject();
            out.put("type", "presence");
            out.put("clients", buildAllClientsJson());
            out.put("event", event);
            if (deviceName != null) out.put("deviceName", deviceName);
            broadcast(out, null);
        } catch (Exception ignored) {}
    }

    private void broadcast(JSONObject payload, ClientConn exclude) {
        String text = payload.toString();
        for (ClientConn c : clients) {
            if (c.authenticated && !c.closed && c != exclude) {
                c.sendText(text);
            }
        }
    }

    private boolean sendToDevice(String targetDeviceId, JSONObject payload) {
        String text = payload.toString();
        boolean sent = false;
        for (ClientConn c : clients) {
            if (c.authenticated && !c.closed && targetDeviceId.equals(c.deviceId)) {
                c.sendText(text);
                sent = true;
            }
        }
        return sent;
    }

    private long checkRateLimit(String ip) {
        long now = System.currentTimeMillis();
        RateLimitEntry e = pinRateLimits.get(ip);
        if (e == null) return 0;
        if (e.lockedUntil > now) {
            return Math.max(1L, (long) Math.ceil((e.lockedUntil - now) / 1000.0));
        }
        if (now - e.lastAttempt > RATE_LIMIT_WINDOW_MS) {
            pinRateLimits.remove(ip);
        }
        return 0;
    }

    private JSONObject recordFailedPin(String ip) throws Exception {
        long now = System.currentTimeMillis();
        RateLimitEntry prev = pinRateLimits.get(ip);
        RateLimitEntry next = new RateLimitEntry();
        int count = (prev != null && now - prev.lastAttempt <= RATE_LIMIT_WINDOW_MS) ? prev.failedCount + 1 : 1;
        next.lastAttempt = now;
        JSONObject err = new JSONObject();
        err.put("type", "auth:error");
        err.put("sessionId", "DEFAULT");
        err.put("requiresPin", true);
        if (count >= MAX_PIN_ATTEMPTS) {
            next.failedCount = 0;
            next.lockedUntil = now + PIN_LOCKOUT_MS;
            pinRateLimits.put(ip, next);
            long sec = PIN_LOCKOUT_MS / 1000L;
            err.put("locked", true);
            err.put("retryAfterSec", sec);
            err.put("message", "Locked for " + sec + "s");
        } else {
            next.failedCount = count;
            next.lockedUntil = 0;
            pinRateLimits.put(ip, next);
            err.put("locked", false);
            err.put("retryAfterSec", 0);
            err.put("message", "Incorrect PIN (" + (MAX_PIN_ATTEMPTS - count) + " left)");
        }
        return err;
    }

    private static boolean timingSafeEqual(String a, String b) {
        if (a == null || b == null) return false;
        byte[] ba = a.trim().getBytes(StandardCharsets.UTF_8);
        byte[] bb = b.trim().getBytes(StandardCharsets.UTF_8);
        if (ba.length == 0 || ba.length != bb.length) return false;
        int diff = 0;
        for (int i = 0; i < ba.length; i++) {
            diff |= ba[i] ^ bb[i];
        }
        return diff == 0;
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int prev = -1;
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') {
                byte[] bytes = buf.toByteArray();
                int len = (prev == '\r' && bytes.length > 0) ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, len, StandardCharsets.UTF_8);
            }
            buf.write(b);
            prev = b;
            if (buf.size() > 8192) return null;
        }
        return buf.size() > 0 ? buf.toString("UTF-8") : null;
    }

    private static boolean readFully(InputStream in, byte[] dst, int off, int len) throws IOException {
        int read = 0;
        while (read < len) {
            int n = in.read(dst, off + read, len - read);
            if (n < 0) return false;
            read += n;
        }
        return true;
    }

    private static void writeWsFrame(OutputStream out, int opcode, byte[] payload) throws IOException {
        out.write(0x80 | (opcode & 0x0F));
        int len = payload.length;
        if (len <= 125) {
            out.write(len);
        } else if (len <= 65535) {
            out.write(126);
            out.write((len >> 8) & 0xFF);
            out.write(len & 0xFF);
        } else {
            out.write(127);
            for (int i = 7; i >= 0; i--) {
                out.write((int) (((long) len >> (i * 8)) & 0xFF));
            }
        }
        if (len > 0) out.write(payload);
        out.flush();
    }
}
