const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { exec, execSync } = require("child_process");

const PORT = process.env.PORT || 3000;
const HTML_PATH = path.join(__dirname, "index.html");
const DB_PATH = path.join(__dirname, "db.json");
const WORKSPACES_DIR = path.join(__dirname, "vps_workspaces");

if (!fs.existsSync(WORKSPACES_DIR)) {
  fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
}

function readDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const data = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
      return {
        users: Array.isArray(data.users) ? data.users : [],
        vps: Array.isArray(data.vps) ? data.vps : []
      };
    }
  } catch (e) {}
  return { users: [], vps: [] };
}

function writeDB(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), "utf8");
}

function hasDocker() {
  try {
    execSync("docker info", { stdio: "ignore", timeout: 3000 });
    return true;
  } catch (e) {
    return false;
  }
}

function getHostIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(obj));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.length > 1024 * 1024 * 2) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function sendVpsEmail(vps) {
  const host = process.env.SMTP_HOST || (process.env.SMTP_USER ? "smtp.gmail.com" : "");
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER || "";
  const pass = process.env.SMTP_PASS || "";

  if (!host || !user || !pass) {
    return { sent: false, note: "Set SMTP_USER & SMTP_PASS env vars for auto-email" };
  }

  try {
    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });

    await transporter.sendMail({
      from: `"Flora VPS" <${user}>`,
      to: vps.email,
      subject: `Your Real Flora VPS Ready: ${vps.name}`,
      text: [
        "Hello,",
        "",
        "Your Real VPS has been created on Flora VPS!",
        `VPS Name: ${vps.name}`,
        `Access Code: ${vps.code}`,
        `OS: ${vps.os}`,
        `Specs: ${vps.cpu} Cores | ${vps.ram} GB RAM | ${vps.disk} GB Disk`,
        `IP Address: ${vps.ip}`,
        `SSH Port: ${vps.sshPort}`,
        "Username: root",
        `Root Password: ${vps.rootPass}`
      ].join("\n")
    });
    return { sent: true, note: "Email delivered" };
  } catch (err) {
    return { sent: false, note: err.message || "Email failed" };
  }
}

function runShell(cmd, cwd) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shellCmd = isWin ? cmd : `bash -c ${JSON.stringify(cmd)}`;
    const workDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
    exec(shellCmd, { cwd: workDir, timeout: 20000, maxBuffer: 1024 * 1024 * 5 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : 0,
        stdout: stdout || "",
        stderr: stderr || (err ? err.message : ""),
        cwd: workDir
      });
    });
  });
}

function getWorkspaceDir(vpsId) {
  const dir = path.join(WORKSPACES_DIR, vpsId ? String(vpsId).replace(/[^a-zA-Z0-9_-]/g, "") : "host_default");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    fs.readFile(HTML_PATH, "utf8", (err, html) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Place index.html next to server.js");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    return;
  }

  if (req.method === "GET" && req.url === "/api/state") {
    const db = readDB();
    return sendJson(res, 200, { ok: true, users: db.users, vps: db.vps, cwd: process.cwd() });
  }

  if (req.method === "POST" && req.url === "/api/signup") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const email = String(body.email || "").trim().toLowerCase();
      if (!email || !body.name || !body.pass) return sendJson(res, 400, { ok: false, error: "Missing fields" });
      if (!db.users.some((u) => u.email === email)) {
        db.users.push({
          name: String(body.name).trim(),
          email,
          pass: String(body.pass),
          time: new Date().toLocaleTimeString()
        });
        writeDB(db);
      }
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/login") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const email = String(body.email || "").trim().toLowerCase();
      const pass = String(body.pass || "");
      const u = db.users.find((x) => x.email === email && x.pass === pass);
      if (!u) return sendJson(res, 401, { ok: false, error: "Invalid credentials" });
      return sendJson(res, 200, { ok: true, user: { name: u.name, email: u.email } });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/create-vps") {
    try {
      const body = await parseBody(req);
      const name = String(body.name || "").trim();
      const code = String(body.code || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const osImg = String(body.os || "ubuntu:24.04");
      const cpu = Math.max(1, Number(body.cpu || 2));
      const ram = Math.max(1, Number(body.ram || 4));
      const disk = Math.max(1, Number(body.disk || 40));
      const rootPass = String(body.rootPass || "Flora@12345");

      const id = "vps_" + Date.now();
      const containerName =
        "flora_" +
        name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) +
        "_" +
        Math.floor(100 + Math.random() * 900);
      const sshPort = Math.floor(2200 + Math.random() * 6500);
      const ip = getHostIp();
      let mode = "linux-workspace";

      getWorkspaceDir(id);

      if (hasDocker()) {
        try {
          execSync(
            `docker run -d --name ${containerName} --cpus="${cpu}" --memory="${ram}g" -p ${sshPort}:22 ${osImg} sleep infinity`,
            { stdio: "ignore", timeout: 25000 }
          );
          mode = "docker-real";
        } catch (dockerErr) {
          mode = "linux-workspace";
        }
      }

      const vpsObj = {
        id,
        name,
        code,
        email,
        os: osImg,
        cpu,
        ram,
        disk,
        rootPass,
        ip,
        sshPort,
        containerName,
        mode,
        status: "Online",
        load: 18,
        ramU: (ram * 0.25).toFixed(1),
        diskU: 4,
        bak: "Just provisioned",
        ports: ["22 (SSH)", "80/443 (Web)"],
        snaps: ["Initial Image"]
      };

      const db = readDB();
      db.vps.push(vpsObj);
      writeDB(db);

      const mailRes = await sendVpsEmail(vpsObj);
      return sendJson(res, 200, {
        ok: true,
        vps: vpsObj,
        emailSent: mailRes.sent,
        emailNote: mailRes.note
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/resend-email") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const v = db.vps.find((x) => x.id === body.id);
      if (!v) return sendJson(res, 404, { ok: false, error: "VPS not found" });
      const mailRes = await sendVpsEmail(v);
      return sendJson(res, 200, { ok: true, emailSent: mailRes.sent, emailNote: mailRes.note });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/power") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const v = db.vps.find((x) => x.id === body.id);
      if (!v) return sendJson(res, 404, { ok: false, error: "Not found" });

      if (v.mode === "docker-real" && v.containerName) {
        try {
          if (body.action === "stop") execSync(`docker stop ${v.containerName}`, { stdio: "ignore" });
          if (body.action === "start") execSync(`docker start ${v.containerName}`, { stdio: "ignore" });
          if (body.action === "restart") execSync(`docker restart ${v.containerName}`, { stdio: "ignore" });
        } catch (e) {}
      }

      v.status = body.action === "stop" ? "Offline" : "Online";
      v.load = body.action === "stop" ? 0 : body.action === "restart" ? 40 : 18;
      writeDB(db);
      return sendJson(res, 200, { ok: true, vps: v });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/delete-vps") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const v = db.vps.find((x) => x.id === body.id);
      if (v && v.mode === "docker-real" && v.containerName) {
        try {
          execSync(`docker rm -f ${v.containerName}`, { stdio: "ignore" });
        } catch (e) {}
      }
      db.vps = db.vps.filter((x) => x.id !== body.id);
      writeDB(db);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/exec") {
    try {
      const body = await parseBody(req);
      const cmd = String(body.command || "").trim();
      if (!cmd) return sendJson(res, 400, { ok: false, stderr: "Empty command" });

      const db = readDB();
      const v = body.vpsId ? db.vps.find((x) => x.id === body.vpsId) : null;

      if (v && v.mode === "docker-real" && v.containerName) {
        const resCmd = await runShell(
          `docker exec ${v.containerName} sh -c ${JSON.stringify(cmd)}`,
          process.cwd()
        );
        return sendJson(res, 200, { ...resCmd, cwd: body.cwd || "/root" });
      }

      const workDir = v
        ? getWorkspaceDir(v.id)
        : body.cwd && fs.existsSync(body.cwd)
          ? body.cwd
          : process.cwd();

      if (cmd === "cd" || cmd.startsWith("cd ")) {
        const target = cmd === "cd" ? workDir : cmd.slice(3).trim().replace(/^["']|["']$/g, "");
        const nextDir = path.resolve(workDir, target || workDir);
        if (nextDir.startsWith(workDir) && fs.existsSync(nextDir) && fs.statSync(nextDir).isDirectory()) {
          return sendJson(res, 200, { ok: true, code: 0, stdout: "", stderr: "", cwd: nextDir });
        }
        return sendJson(res, 200, {
          ok: false,
          code: 1,
          stdout: "",
          stderr: `cd: ${target}: No such file or directory`,
          cwd: workDir
        });
      }

      const resCmd = await runShell(cmd, workDir);
      return sendJson(res, 200, resCmd);
    } catch (e) {
      return sendJson(res, 500, { ok: false, stderr: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/files") {
    try {
      const body = await parseBody(req);
      const dir = getWorkspaceDir(body.vpsId);
      const names = fs.readdirSync(dir);
      const files = names.map((n) => {
        const p = path.join(dir, n);
        const st = fs.statSync(p);
        return { name: n, size: st.size, isDir: st.isDirectory() };
      });
      return sendJson(res, 200, { ok: true, files });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/files/read") {
    try {
      const body = await parseBody(req);
      const dir = getWorkspaceDir(body.vpsId);
      const safeName = path.basename(String(body.name || ""));
      const full = path.join(dir, safeName);
      if (!fs.existsSync(full)) return sendJson(res, 404, { ok: false, error: "File not found" });
      return sendJson(res, 200, { ok: true, content: fs.readFileSync(full, "utf8") });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/files/save") {
    try {
      const body = await parseBody(req);
      const dir = getWorkspaceDir(body.vpsId);
      const safeName = path.basename(String(body.name || ""));
      if (!safeName) return sendJson(res, 400, { ok: false, error: "Invalid file name" });
      fs.writeFileSync(path.join(dir, safeName), String(body.content ?? ""), "utf8");
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/files/delete") {
    try {
      const body = await parseBody(req);
      const dir = getWorkspaceDir(body.vpsId);
      const safeName = path.basename(String(body.name || ""));
      const full = path.join(dir, safeName);
      if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Flora VPS Server running at http://localhost:${PORT}`);
});