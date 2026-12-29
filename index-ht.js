
"use strict";

const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");
const os = require("os");
const fs = require("fs");

const PORT = Number(process.env.PORT || 8100);
const HOST = process.env.IP || "::";
const POLL_INTERVAL = 200;
const SESSION_TIMEOUT = 30 * 60 * 1000;
const MAX_BUFFER = 2 * 1024 * 1024;
const MAX_BODY = 65536;

// ==================== 1. 日志 ====================

function log(msg) {
    console.log(`[WebTerminal] ${msg}`);
}

// ==================== 2. 身份验证 ====================

let authEnabled = false;
let authUser = "";
let authPass = "";

const args = process.argv;
const cIndex = args.indexOf("-c");

if (cIndex !== -1) {
    const value = args[cIndex + 1] || "";
    const index = value.indexOf("/");

    if (index <= 0 || index === value.length - 1) {
        log("参数错误，正确格式：node index-ht.js -c 用户名/密码");
        process.exit(1);
    }

    authUser = value.slice(0, index);
    authPass = value.slice(index + 1);
    authEnabled = true;
}

function authenticate(req) {
    if (!authEnabled) return true;

    try {
        const header = req.headers.authorization || "";
        const match = header.match(/^Basic\s+(.+)$/i);

        if (!match) return false;

        const decoded = Buffer.from(match[1], "base64").toString("utf8");
        const index = decoded.indexOf(":");

        if (index < 0) return false;

        const user = Buffer.from(decoded.slice(0, index));
        const pass = Buffer.from(decoded.slice(index + 1));
        const expectedUser = Buffer.from(authUser);
        const expectedPass = Buffer.from(authPass);

        return (
            user.length === expectedUser.length &&
            pass.length === expectedPass.length &&
            crypto.timingSafeEqual(user, expectedUser) &&
            crypto.timingSafeEqual(pass, expectedPass)
        );
    } catch {
        return false;
    }
}

// ==================== 3. Python PTY 辅助程序 ====================

const PYTHON_HELPER = String.raw`
import os
import sys
import pty
import fcntl
import termios
import struct
import select
import signal
import errno
import json
import time

shell = sys.argv[1]
rows = int(sys.argv[2])
cols = int(sys.argv[3])

child_pid = None
master_fd = None
running = True

def stop(signum, frame):
    global running
    running = False

    if child_pid:
        try:
            os.killpg(child_pid, signal.SIGTERM)
        except:
            try:
                os.kill(child_pid, signal.SIGTERM)
            except:
                pass

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)

def resize_terminal(fd, rows, cols):
    rows = max(2, min(int(rows), 500))
    cols = max(10, min(int(cols), 500))

    size = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)

# 创建真正的伪终端
child_pid, master_fd = pty.fork()

if child_pid == 0:
    try:
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = env.get("LANG", "C.UTF-8")
        env["HOME"] = os.path.expanduser("~")
        env["PS1"] = r"\u@\h:\w\$ "

        os.chdir(os.path.expanduser("~"))
        os.execvpe(shell, [shell, "-i"], env)
    except Exception as e:
        os.write(2, ("Shell启动失败: " + str(e) + "\r\n").encode())
        os._exit(127)

# Python 父进程负责转发数据
resize_terminal(master_fd, rows, cols)

stdin_fd = sys.stdin.fileno()
control_fd = 3

os.set_blocking(master_fd, False)
os.set_blocking(stdin_fd, False)
os.set_blocking(control_fd, False)

control_buffer = b""
stdin_open = True

try:
    while running:

        read_fds = [master_fd, control_fd]

        if stdin_open:
            read_fds.append(stdin_fd)

        try:
            ready, _, _ = select.select(read_fds, [], [], 0.5)
        except InterruptedError:
            continue

        for fd in ready:

            # 浏览器输入数据
            if fd == stdin_fd:
                try:
                    data = os.read(stdin_fd, 65536)

                    if not data:
                        stdin_open = False
                        continue

                    offset = 0

                    while offset < len(data):
                        try:
                            written = os.write(master_fd, data[offset:])
                            offset += written
                        except BlockingIOError:
                            select.select([], [master_fd], [], 1)
                        except OSError:
                            running = False
                            break

                except OSError:
                    stdin_open = False

            # 终端尺寸控制
            elif fd == control_fd:
                try:
                    data = os.read(control_fd, 4096)

                    if not data:
                        running = False
                        continue

                    control_buffer += data

                    while b"\n" in control_buffer:
                        line, control_buffer = control_buffer.split(b"\n", 1)

                        try:
                            message = json.loads(line.decode())

                            if message.get("type") == "resize":
                                resize_terminal(
                                    master_fd,
                                    message.get("rows", 24),
                                    message.get("cols", 80)
                                )
                        except:
                            pass

                except BlockingIOError:
                    pass
                except OSError:
                    running = False

            # 读取终端输出
            elif fd == master_fd:
                try:
                    data = os.read(master_fd, 65536)

                    if not data:
                        running = False
                        break

                    os.write(sys.stdout.fileno(), data)

                except BlockingIOError:
                    pass
                except OSError as e:
                    if e.errno == errno.EIO:
                        running = False
                    else:
                        running = False

        # 检查 Shell 是否退出
        try:
            result, status = os.waitpid(child_pid, os.WNOHANG)

            if result == child_pid:
                running = False
        except ChildProcessError:
            running = False

finally:
    try:
        os.close(master_fd)
    except:
        pass

    if child_pid:
        try:
            os.killpg(child_pid, signal.SIGTERM)
        except:
            pass

        try:
            os.waitpid(child_pid, os.WNOHANG)
        except:
            pass
`;

// ==================== 4. 会话管理 ====================

const sessions = new Map();

const shellPath = fs.existsSync("/bin/bash")
    ? "/bin/bash"
    : "/bin/sh";

function createSession() {
    const sid = crypto.randomBytes(24).toString("hex");

    const session = {
        sid,
        events: [],
        seq: 0,
        bufferSize: 0,
        lastActivity: Date.now(),
        exited: false,
        process: null,
        control: null
    };

    sessions.set(sid, session);

    const child = spawn(
        process.env.PYTHON || "python3",
        [
            "-u",
            "-c",
            PYTHON_HELPER,
            shellPath,
            "24",
            "80"
        ],
        {
            cwd: os.homedir(),
            env: {
                ...process.env,
                TERM: "xterm-256color"
            },
            stdio: ["pipe", "pipe", "pipe", "pipe"]
        }
    );

    session.process = child;
    session.control = child.stdio[3];

    function addOutput(data) {
        if (session.exited) return;

        const event = {
            id: ++session.seq,
            data: data.toString("base64")
        };

        const size = data.length;

        session.events.push(event);
        session.bufferSize += size;

        while (session.bufferSize > MAX_BUFFER &&
               session.events.length > 0) {

            const old = session.events.shift();

            session.bufferSize -= Buffer.byteLength(
                old.data,
                "utf8"
            ) * 3 / 4;
        }
    }

    child.stdout.on("data", addOutput);

    child.stderr.on("data", data => {
        addOutput(data);
    });

    child.on("error", err => {
        addOutput(Buffer.from(
            "\r\n[PTY启动错误] " + err.message + "\r\n"
        ));

        session.exited = true;
    });

    child.on("close", (code, signal) => {
        session.exited = true;

        log(`会话结束: ${sid}, code=${code}, signal=${signal}`);
    });

    log(`创建PTY会话: ${sid}`);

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

// ==================== 5. HTTP 工具 ====================

function sendJSON(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    });

    res.end(JSON.stringify(data));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";
        let size = 0;
        let failed = false;

        req.on("data", chunk => {
            size += chunk.length;

            if (size > MAX_BODY) {
                failed = true;
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }

            body += chunk.toString("utf8");
        });

        req.on("end", () => {
            if (failed) return;

            try {
                resolve(JSON.parse(body || "{}"));
            } catch {
                reject(new Error("JSON格式错误"));
            }
        });

        req.on("error", reject);
    });
}

// ==================== 6. 前端 HTML ====================

const htmlContent = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HTTP WebTerminal</title>

<link rel="stylesheet"
href="https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css">

<script src="https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js"></script>

<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.js"></script>

<style>
* {
    box-sizing:border-box;
}

html,body {
    margin:0;
    width:100%;
    height:100%;
    overflow:hidden;
    background:#1e1e1e;
}

#terminal {
    position:absolute;
    inset:0;
    width:100%;
    height:100%;
    padding:5px;
}

.xterm {
    height:100%;
}

.xterm-viewport {
    overflow-y:auto !important;
}
</style>
</head>

<body>
<div id="terminal"></div>

<script>
(async function() {

    const terminalElement = document.getElementById("terminal");

    if (!window.Terminal || !window.FitAddon) {
        document.body.innerText =
            "xterm.js 或 FitAddon 加载失败，请检查 CDN 网络。";
        return;
    }

    const term = new Terminal({
        cursorBlink:true,
        cursorStyle:"block",
        fontSize:14,
        fontFamily:"Menlo, Monaco, Consolas, monospace",
        lineHeight:1.15,
        scrollback:10000,
        convertEol:false,
        allowProposedApi:true,
        theme:{
            background:"#1e1e1e",
            foreground:"#eeeeee",
            cursor:"#ffffff",
            selectionBackground:"#555555"
        }
    });

    const fitAddon = new FitAddon.FitAddon();

    term.loadAddon(fitAddon);
    term.open(terminalElement);

    function fitTerminal() {
        try {
            fitAddon.fit();

            if (sid) {
                resizePTY();
            }
        } catch(e) {}
    }

    let sid = null;
    let seq = 0;
    let stopped = false;
    let pollDelay = 200;
    let inputQueue = Promise.resolve();
    let resizeTimer = null;

    const API = "/api";

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    async function request(path, options = {}) {
        const response = await fetch(API + path, {
            cache:"no-store",
            credentials:"same-origin",
            ...options
        });

        if (!response.ok) {
            throw new Error("HTTP " + response.status);
        }

        return response.json();
    }

    function saveState() {
        try {
            sessionStorage.setItem("webterminal_sid", sid);
            sessionStorage.setItem("webterminal_seq", String(seq));
        } catch(e) {}
    }

    // ==================== 会话恢复 ====================

    async function connect() {
        let oldSid = null;

        try {
            oldSid = sessionStorage.getItem("webterminal_sid");
            seq = Number(
                sessionStorage.getItem("webterminal_seq") || 0
            );
        } catch(e) {}

        if (oldSid) {
            try {
                const result = await request(
                    "/session?sid=" + encodeURIComponent(oldSid)
                );

                if (result.exists && !result.exited) {
                    sid = oldSid;
                    term.write(
                        "\\x1b[32m*** 已恢复原有终端会话 ***\\x1b[0m\\r\\n"
                    );
                    return true;
                }
            } catch(e) {}
        }

        const result = await request("/session", {
            method:"POST"
        });

        sid = result.sid;
        seq = 0;
        saveState();

        term.write(
            "\\x1b[32m*** 已创建新的 Linux PTY 终端 ***\\x1b[0m\\r\\n"
        );

        return true;
    }

    // ==================== 终端尺寸同步 ====================

    async function resizePTY() {
        if (!sid || stopped) return;

        const cols = term.cols;
        const rows = term.rows;

        if (!cols || !rows) return;

        try {
            await request("/resize", {
                method:"POST",
                headers:{
                    "Content-Type":"application/json"
                },
                body:JSON.stringify({
                    sid,
                    cols,
                    rows
                })
            });
        } catch(e) {}
    }

    function scheduleResize() {
        clearTimeout(resizeTimer);

        resizeTimer = setTimeout(() => {
            fitTerminal();
        }, 150);
    }

    window.addEventListener("resize", scheduleResize);

    if (window.ResizeObserver) {
        const observer = new ResizeObserver(scheduleResize);
        observer.observe(terminalElement);
    }

    // ==================== 键盘输入 ====================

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
                term.write(
                    "\\r\\n\\x1b[31m输入错误: " +
                    err.message +
                    "\\x1b[0m\\r\\n"
                );
            }
        });
    });

    // ==================== 输出轮询 ====================

    async function poll() {

        while (!stopped) {

            try {
                const result = await request(
                    "/read?sid=" +
                    encodeURIComponent(sid) +
                    "&since=" + seq
                );

                pollDelay = 200;

                if (result.lost) {
                    term.write(
                        "\\r\\n\\x1b[33m[警告：部分历史输出已超出缓冲区]\\x1b[0m\\r\\n"
                    );
                }

                for (const event of result.events) {

                    if (event.id <= seq) continue;

                    const binary = atob(event.data);
                    const bytes = new Uint8Array(binary.length);

                    for (let i = 0; i < binary.length; i++) {
                        bytes[i] = binary.charCodeAt(i);
                    }

                    term.write(bytes);

                    seq = event.id;
                    saveState();
                }

                if (result.exited) {
                    term.write(
                        "\\r\\n\\x1b[31m[Shell 已退出]\\x1b[0m\\r\\n"
                    );

                    stopped = true;
                    break;
                }

            } catch(e) {

                if (!stopped) {
                    term.write(
                        "\\r\\n\\x1b[33m[通信暂时中断，正在恢复... ]\\x1b[0m\\r\\n"
                    );
                }

                await sleep(pollDelay);

                pollDelay = Math.min(
                    pollDelay * 2,
                    5000
                );

                continue;
            }

            await sleep(POLL_INTERVAL);
        }
    }

    // ==================== 启动 ====================

    try {
        await connect();

        await new Promise(resolve =>
            requestAnimationFrame(() => {
                fitTerminal();
                resolve();
            })
        );

        await resizePTY();

        term.focus();

        term.write(
            "会话 ID: " + sid + "\\r\\n\\r\\n"
        );

        poll();

    } catch(e) {

        term.write(
            "\\x1b[31m终端连接失败: " +
            e.message +
            "\\x1b[0m\\r\\n"
        );
    }

    // 页面隐藏时不关闭会话。
    // 允许刷新页面后通过 sessionStorage 恢复。
    window.addEventListener("pagehide", () => {
        stopped = true;
    });

})();
</script>
</body>
</html>`;

// ==================== 7. HTTP API ====================

const server = http.createServer(async (req, res) => {

    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    if (!authenticate(req)) {
        res.writeHead(401, {
            "WWW-Authenticate": 'Basic realm="Secure Terminal"',
            "Content-Type":"text/plain; charset=utf-8"
        });

        return res.end("Unauthorized");
    }

    if (req.method === "GET" && path === "/") {
        res.writeHead(200, {
            "Content-Type":"text/html; charset=utf-8",
            "Cache-Control":"no-store"
        });

        return res.end(htmlContent);
    }

    try {

        // 创建新会话
        if (req.method === "POST" && path === "/api/session") {

            const session = createSession();

            return sendJSON(res, 200, {
                success:true,
                sid:session.sid
            });
        }

        // 恢复旧会话
        if (req.method === "GET" && path === "/api/session") {

            const sid = url.searchParams.get("sid");
            const session = sessions.get(sid);

            if (!session) {
                return sendJSON(res, 200, {
                    exists:false
                });
            }

            session.lastActivity = Date.now();

            return sendJSON(res, 200, {
                exists:true,
                exited:session.exited,
                seq:session.seq
            });
        }

        // 获取输出
        if (req.method === "GET" && path === "/api/read") {

            const sid = url.searchParams.get("sid");
            const since = Number(url.searchParams.get("since") || 0);

            if (!Number.isSafeInteger(since) || since < 0) {
                return sendJSON(res, 400, {
                    error:"Invalid sequence"
                });
            }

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

            const events = session.events
                .filter(event => event.id > since)
                .slice(0, 256);

            return sendJSON(res, 200, {
                events,
                lost,
                seq:session.seq,
                exited:session.exited
            });
        }

        // 输入数据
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

            if (Buffer.byteLength(body.data, "utf8") > MAX_BODY) {
                return sendJSON(res, 413, {
                    error:"Input too large"
                });
            }

            session.lastActivity = Date.now();

            session.process.stdin.write(body.data);

            return sendJSON(res, 200, {
                success:true
            });
        }

        // 调整 PTY 尺寸
        if (req.method === "POST" && path === "/api/resize") {

            const body = await readBody(req);
            const session = sessions.get(body.sid);

            if (!session || session.exited) {
                return sendJSON(res, 404, {
                    error:"Session not found"
                });
            }

            const cols = Number(body.cols);
            const rows = Number(body.rows);

            if (
                !Number.isInteger(cols) ||
                !Number.isInteger(rows) ||
                cols < 10 ||
                cols > 500 ||
                rows < 2 ||
                rows > 500
            ) {
                return sendJSON(res, 400, {
                    error:"Invalid terminal size"
                });
            }

            session.lastActivity = Date.now();

            if (session.control && session.control.writable) {
                session.control.write(
                    JSON.stringify({
                        type:"resize",
                        cols,
                        rows
                    }) + "\n"
                );
            }

            return sendJSON(res, 200, {
                success:true
            });
        }

        // 手动关闭会话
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

        log("请求异常: " + e.message);

        if (!res.headersSent) {
            sendJSON(res, 500, {
                error:"Internal Server Error"
            });
        }
    }
});

// ==================== 8. 错误处理与启动 ====================

server.on("clientError", (err, socket) => {
    if (socket.writable) {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    }
});

server.listen(PORT, HOST, () => {

    log("========================================");
    log("HTTP WebTerminal 已启动");
    log("通信协议: HTTP Polling");
    log("PTY: Python pty.fork()");
    log("Shell: " + shellPath);
    log("端口: " + PORT);
    log("监听: " + HOST);
    log("轮询间隔: " + POLL_INTERVAL + "ms");
    log("会话超时: " + SESSION_TIMEOUT / 60000 + "分钟");
    log("认证: " + (authEnabled ? "已开启" : "未开启"));
    log("========================================");
});
