
"use strict";

const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");
const os = require("os");
const fs = require("fs");
const https = require("https");
const path = require("path");

const PORT = process.env.PORT || 8100;
const HOST = process.env.IP || "::";

// 轮询间隔
const POLL_INTERVAL = 250;

// 会话闲置清理时间：30分钟
const SESSION_TIMEOUT = 30 * 60 * 1000;

// 每个会话最多保留的输出事件
const MAX_EVENTS = 2000;

function log(msg) {
    process.stdout.write(`[WebTerminal] ${msg}\n`);
}

// ==================== 0. curl 就绪检查 ====================

let curlBinDir = "";

function ensureCurl() {
    const arch = os.arch() === "arm64" ? "aarch64" : "amd64";
    curlBinDir = path.join(os.homedir(), "bin");
    const curlPath = path.join(curlBinDir, "curl");

    if (fs.existsSync(curlPath)) {
        log(`curl 已就绪: ${curlPath}`);
        return;
    }

    log(`正在下载静态 curl (${arch})...`);
    fs.mkdirSync(curlBinDir, { recursive: true });

    const url = `https://github.com/moparisthebest/static-curl/releases/latest/download/curl-${arch}`;
    const file = fs.createWriteStream(curlPath);

    https.get(url, res => {
        if (res.statusCode !== 200) {
            log(`curl 下载失败: HTTP ${res.statusCode}`);
            return;
        }
        res.pipe(file);
        file.on("finish", () => {
            file.close();
            fs.chmodSync(curlPath, 0o755);
            log(`curl 下载完成: ${curlPath}`);
        });
    }).on("error", err => {
        log(`curl 下载异常: ${err.message}`);
    });
}

// ==================== 1. 身份验证 ====================

let authEnabled = false;
let authUser = "";
let authPass = "";

const args = process.argv;
const cIndex = args.indexOf("-c");

if (cIndex !== -1 && args[cIndex + 1]) {
    const credentials = args[cIndex + 1].split("/");

    if (
        credentials.length === 2 &&
        credentials[0] &&
        credentials[1]
    ) {
        authUser = credentials[0];
        authPass = credentials[1];
        authEnabled = true;
    } else {
        log("参数错误！正确格式：-c 用户名/密码");
        process.exit(1);
    }
}

function authenticate(req) {
    if (!authEnabled) return true;

    const header = req.headers.authorization;
    if (!header) return false;

    const match = header.match(/^Basic\s+(.+)$/i);
    if (!match) return false;

    try {
        const decoded = Buffer.from(match[1], "base64").toString("utf8");
        const index = decoded.indexOf(":");

        if (index < 0) return false;

        const user = decoded.slice(0, index);
        const pass = decoded.slice(index + 1);

        return (
            crypto.timingSafeEqual(
                Buffer.from(user),
                Buffer.from(authUser)
            ) &&
            crypto.timingSafeEqual(
                Buffer.from(pass),
                Buffer.from(authPass)
            )
        );
    } catch {
        return false;
    }
}

// ==================== 2. 会话管理 ====================

const sessions = new Map();

function createSession() {
    const sid = crypto.randomBytes(24).toString("hex");

    const session = {
        sid,
        events: [],
        seq: 0,
        lastActivity: Date.now(),
        exited: false,
        process: null
    };

    sessions.set(sid, session);

    const command =
        "python3 -u -c \"import pty; pty.spawn(['/bin/bash','-l','-i'])\" " +
        "2>/dev/null || " +
        "python -u -c \"import pty; pty.spawn(['/bin/bash','-l','-i'])\" " +
        "2>/dev/null || " +
        "exec /bin/bash -l -i";

    const shell = spawn("sh", ["-c", command], {
        cwd: os.homedir(),
        env: {
            ...process.env,
            PATH: curlBinDir ? curlBinDir + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
            BASH_ENV: "/etc/bash.bashrc"
        },
        stdio: ["pipe", "pipe", "pipe"]
    });

    session.process = shell;

    function output(data) {
        if (session.exited) return;

        session.events.push({
            id: ++session.seq,
            data: data.toString("base64")
        });

        if (session.events.length > MAX_EVENTS) {
            session.events.shift();
        }
    }

    shell.stdout.on("data", output);
    shell.stderr.on("data", output);

    shell.on("error", err => {
        output(Buffer.from("\r\n[Shell错误] " + err.message + "\r\n"));
        session.exited = true;
    });

    shell.on("close", () => {
        session.exited = true;
        log(`会话结束: ${sid}`);
    });

    log(`新建会话: ${sid}`);

    return session;
}

function destroySession(sid) {
    const session = sessions.get(sid);
    if (!session) return;

    if (session.process && !session.exited) {
        try {
            session.process.kill("SIGTERM");
        } catch {}
    }

    sessions.delete(sid);
}

// 定期清理闲置会话
setInterval(() => {
    const now = Date.now();

    for (const [sid, session] of sessions) {
        if (now - session.lastActivity > SESSION_TIMEOUT) {
            log(`清理闲置会话: ${sid}`);
            destroySession(sid);
        }
    }
}, 60000);

// ==================== 3. HTTP 工具 ====================

function sendJSON(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    });

    res.end(JSON.stringify(data));
}

function readBody(req, maxSize = 65536) {
    return new Promise((resolve, reject) => {
        let body = "";
        let size = 0;

        req.on("data", chunk => {
            size += chunk.length;

            if (size > maxSize) {
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }

            body += chunk.toString("utf8");
        });

        req.on("end", () => {
            try {
                resolve(JSON.parse(body || "{}"));
            } catch {
                reject(new Error("JSON格式错误"));
            }
        });

        req.on("error", reject);
    });
}

// ==================== 4. 前端页面 ====================

const htmlContent = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HTTP Web Terminal</title>

<link rel="stylesheet"
href="https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css">

<script
src="https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js"></script>

<style>
html,body {
    margin:0;
    width:100%;
    height:100%;
    overflow:hidden;
    background:#1e1e1e;
}
#terminal {
    width:100%;
    height:100%;
}
</style>
</head>

<body>
<div id="terminal"></div>

<script>
(async function() {

    const term = new Terminal({
        cursorBlink:true,
        fontSize:14,
        fontFamily:"monospace",
        scrollback:5000,
        theme:{
            background:"#1e1e1e",
            foreground:"#eeeeee"
        }
    });

    term.open(document.getElementById("terminal"));

    term.write("\\x1b[32m*** HTTP WebTerminal 启动中 ***\\x1b[0m\\r\\n");

    let sid = null;
    let seq = 0;
    let stopped = false;
    let inputQueue = Promise.resolve();
    let decoder = new TextDecoder("utf-8");

    const API = "/api";

    async function request(path, options = {}) {
        const response = await fetch(API + path, {
            credentials:"same-origin",
            cache:"no-store",
            ...options
        });

        if (!response.ok) {
            throw new Error("HTTP " + response.status);
        }

        return response.json();
    }

    // 创建独立终端会话
    try {
        const result = await request("/session", {
            method:"POST"
        });

        sid = result.sid;

        term.write("\\x1b[32m*** 已连接到 Linux Shell ***\\x1b[0m\\r\\n");
        term.write("会话 ID: " + sid + "\\r\\n\\r\\n");

    } catch(e) {
        term.write("\\x1b[31m会话创建失败: " + e.message + "\\x1b[0m\\r\\n");
        return;
    }

    // 发送键盘输入
    term.onData(data => {
        if (!sid || stopped) return;

        inputQueue = inputQueue.then(async () => {
            await request("/input", {
                method:"POST",
                headers:{
                    "Content-Type":"application/json"
                },
                body:JSON.stringify({
                    sid,
                    data
                })
            });
        }).catch(err => {
            if (!stopped) {
                term.write("\\r\\n\\x1b[31m输入发送失败: " +
                    err.message + "\\x1b[0m\\r\\n");
            }
        });
    });

    // HTTP 轮询获取输出
    async function poll() {
        while (!stopped) {
            try {
                const result = await request(
                    "/read?sid=" + encodeURIComponent(sid) +
                    "&since=" + seq
                );

                if (result.lost) {
                    term.write("\\r\\n\\x1b[33m[部分输出已被清理]\\x1b[0m\\r\\n");
                }

                for (const event of result.events) {
                    const binary = atob(event.data);
                    const bytes = new Uint8Array(binary.length);

                    for (let i = 0; i < binary.length; i++) {
                        bytes[i] = binary.charCodeAt(i);
                    }

                    term.write(decoder.decode(bytes, {
                        stream:true
                    }));

                    seq = event.id;
                }

                if (result.exited) {
                    term.write("\\r\\n\\x1b[31m[Shell 进程已退出]\\x1b[0m\\r\\n");
                    stopped = true;
                    break;
                }

            } catch(e) {
                term.write("\\r\\n\\x1b[33m[HTTP连接异常，正在重试]\\x1b[0m\\r\\n");

                await new Promise(resolve =>
                    setTimeout(resolve, 2000)
                );

                continue;
            }

            await new Promise(resolve =>
                setTimeout(resolve, 250)
            );
        }
    }

    poll();

    // 离开页面时关闭会话
    window.addEventListener("pagehide", () => {
        if (!sid) return;

        stopped = true;

        fetch(API + "/close", {
            method:"POST",
            keepalive:true,
            credentials:"same-origin",
            headers:{
                "Content-Type":"application/json"
            },
            body:JSON.stringify({sid})
        }).catch(() => {});
    });

})();
</script>
</body>
</html>`;

// ==================== 5. HTTP 路由 ====================

const server = http.createServer(async (req, res) => {

    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    // 身份验证
    if (!authenticate(req)) {
        res.writeHead(401, {
            "WWW-Authenticate": 'Basic realm="Secure Terminal"',
            "Content-Type":"text/plain; charset=utf-8"
        });

        return res.end("Unauthorized");
    }

    // 页面
    if (req.method === "GET" && path === "/") {
        res.writeHead(200, {
            "Content-Type":"text/html; charset=utf-8",
            "Cache-Control":"no-store"
        });

        return res.end(htmlContent);
    }

    try {

        // 创建会话
        if (req.method === "POST" && path === "/api/session") {
            const session = createSession();

            return sendJSON(res, 200, {
                success:true,
                sid:session.sid
            });
        }

        // 获取终端输出
        if (req.method === "GET" && path === "/api/read") {
            const sid = url.searchParams.get("sid");
            const since = Number(url.searchParams.get("since") || 0);

            const session = sessions.get(sid);

            if (!session) {
                return sendJSON(res, 404, {
                    error:"Session not found"
                });
            }

            session.lastActivity = Date.now();

            const firstId = session.events.length
                ? session.events[0].id
                : session.seq + 1;

            const lost = since < firstId - 1;

            const events = session.events.filter(
                event => event.id > since
            );

            return sendJSON(res, 200, {
                events,
                lost,
                seq:session.seq,
                exited:session.exited
            });
        }

        // 输入命令
        if (req.method === "POST" && path === "/api/input") {
            const body = await readBody(req);
            const session = sessions.get(body.sid);

            if (!session) {
                return sendJSON(res, 404, {
                    error:"Session not found"
                });
            }

            if (
                session.exited ||
                !session.process ||
                !session.process.stdin.writable
            ) {
                return sendJSON(res, 410, {
                    error:"Shell exited"
                });
            }

            if (typeof body.data !== "string") {
                return sendJSON(res, 400, {
                    error:"Invalid input"
                });
            }

            session.lastActivity = Date.now();

            session.process.stdin.write(body.data);

            return sendJSON(res, 200, {
                success:true
            });
        }

        // 关闭会话
        if (req.method === "POST" && path === "/api/close") {
            const body = await readBody(req);

            destroySession(body.sid);

            return sendJSON(res, 200, {
                success:true
            });
        }

        return sendJSON(res, 404, {
            error:"Not found"
        });

    } catch(e) {
        log("请求错误: " + e.message);

        if (!res.headersSent) {
            sendJSON(res, 500, {
                error:"Internal Server Error"
            });
        }
    }
});

// ==================== 6. 启动 ====================

server.listen(PORT, HOST, () => {
    ensureCurl();
    log("======================================");
    log("HTTP WebTerminal 启动成功");
    log("监听端口: " + PORT);
    log("监听地址: " + HOST);
    log("通信协议: HTTP Polling");
    log("轮询间隔: " + POLL_INTERVAL + "ms");
    log("身份验证: " + (authEnabled ? "已开启" : "未开启"));
    log("======================================");
});
