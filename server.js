const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { exec, execSync } = require("child_process");

const PORT = process.env.PORT || 3000;
const HTML_PATH = path.join(__dirname, "index.html");
const DB_PATH = path.join(__dirname, "db.json");
const WORKSPACES_DIR = path.join(__dirname, "vps_workspaces");

const ALLOWED_PLANS = {
  tier_starter: { title: "Starter Tier", cpu: 1, ram: 2, disk: 20, cost: 20 },
  tier_standard: { title: "Standard Tier", cpu: 2, ram: 4, disk: 40, cost: 40 },
  tier_pro: { title: "Pro Tier", cpu: 4, ram: 8, disk: 80, cost: 80 },
  tier_ultra: { title: "Mega 10GB Tier", cpu: 6, ram: 10, disk: 100, cost: 100 }
};

if (!fs.existsSync(WORKSPACES_DIR)) {
  fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
}

function readDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const data = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
      return {
        users: Array.isArray(data.users) ? data.users : [],
        vps: Array.isArray(data.vps) ? data.vps : [],
        coins: data.coins && typeof data.coins === "object" ? data.coins : {},
        logs: Array.isArray(data.logs) ? data.logs : [],
        settings: data.settings && typeof data.settings === "object"
          ? data.settings
          : { brandName: "Flora Cloud", vpsCoinCost: 40, adCoinReward: 30 }
      };
    }
  } catch (e) {}
  return {
    users: [],
    vps: [],
    coins: {},
    logs: ["Flora Cloud server started."],
    settings: { brandName: "Flora Cloud", vpsCoinCost: 40, adCoinReward: 30 }
  };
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

function getWorkspaceDir(vpsId) {
  const cleanId = vpsId ? String(vpsId).replace(/[^a-zA-Z0-9_-]/g, "") : "host_default";
  const dir = path.join(WORKSPACES_DIR, cleanId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "welcome.txt"), `Flora Cloud Workspace: ${cleanId}\n`, "utf8");
  }
  return dir;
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
    return sendJson(res, 200, {
      ok: true,
      users: db.users,
      vps: db.vps,
      coins: db.coins,
      logs: db.logs,
      settings: db.settings,
      cwd: process.cwd()
    });
  }

  if (req.method === "POST" && req.url === "/api/signup") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const email = String(body.email || "").trim().toLowerCase();
      if (!email || !body.name || !body.pass) {
        return sendJson(res, 400, { ok: false, error: "Missing fields" });
      }
      if (!db.users.some((u) => u.email === email)) {
        db.users.push({
          name: String(body.name).trim(),
          email,
          pass: String(body.pass),
          created: new Date().toLocaleDateString()
        });
      }
      if (db.coins[email] === undefined) db.coins[email] = 100;
      db.logs.unshift(`[${new Date().toLocaleTimeString()}] Signup: ${email}`);
      writeDB(db);
      return sendJson(res, 200, { ok: true, coins: db.coins[email] });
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

  if (req.method === "POST" && req.url === "/api/coins") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const email = String(body.email || "").trim().toLowerCase();
      if (email) {
        db.coins[email] = Math.max(0, Number(body.coins || 0));
        writeDB(db);
      }
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/settings") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      if (body.settings && typeof body.settings === "object") {
        db.settings = { ...db.settings, ...body.settings };
        writeDB(db);
      }
      return sendJson(res, 200, { ok: true, settings: db.settings });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/create-vps") {
    try {
      const body = await parseBody(req);
      const plan = ALLOWED_PLANS[body.planId] || ALLOWED_PLANS.tier_standard;
      const name = String(body.name || "").trim() || (`flora-${plan.ram}gb-` + Math.floor(100 + Math.random() * 900));
      const owner = String(body.owner || "user@floracloud.com").trim().toLowerCase();
      const osImg = String(body.os || "ubuntu:24.04");
      const cpu = plan.cpu;
      const ram = plan.ram;
      const disk = plan.disk;
      const cost = plan.cost;

      const id = "vps_" + Date.now();
      const containerName =
        "flora_" +
        name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) +
        "_" +
        Math.floor(100 + Math.random() * 900);
      const sshPort = Math.floor(2200 + Math.random() * 6500);
      const ip = getHostIp();
      let mode = "workspace";

      getWorkspaceDir(id);

      if (hasDocker()) {
        try {
          execSync(
            `docker run -d --name ${containerName} --cpus="${cpu}" --memory="${ram}g" -p ${sshPort}:22 ${osImg} sleep infinity`,
            { stdio: "ignore", timeout: 25000 }
          );
          mode = "docker";
        } catch (e) {
          mode = "workspace";
        }
      }

      const vpsObj = {
        id,
        name,
        owner,
        nodeId: "node-local",
        os: osImg,
        cpu,
        ram,
        disk,
        planTitle: plan.title,
        cost,
        ip,
        sshPort,
        containerName,
        mode,
        rootPass: "Flora@" + Math.floor(10000 + Math.random() * 89999),
        status: "Running",
        expires: new Date(Date.now() + 14 * 86400000).toLocaleDateString()
      };

      const db = readDB();
      db.vps.push(vpsObj);
      db.logs.unshift(`[${new Date().toLocaleTimeString()}] Created VPS ${name} (${plan.title}, ${mode})`);
      writeDB(db);

      return sendJson(res, 200, { ok: true, vps: vpsObj });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/power") {
    try {
      const body = await parseBody(req);
      const db = readDB();
      const v = db.vps.find((x) => x.id === body.id);
      if (!v) return sendJson(res, 404, { ok: false, error: "VPS not found" });

      if (v.mode === "docker" && v.containerName) {
        try {
          if (body.action === "stop") execSync(`docker stop ${v.containerName}`, { stdio: "ignore" });
          if (body.action === "start") execSync(`docker start ${v.containerName}`, { stdio: "ignore" });
        } catch (e) {}
      }

      v.status = body.action === "stop" ? "Stopped" : "Running";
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
      if (v && v.mode === "docker" && v.containerName) {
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

      if (v && v.mode === "docker" && v.containerName) {
        const out = await runShell(
          `docker exec ${v.containerName} sh -c ${JSON.stringify(cmd)}`,
          process.cwd()
        );
        return sendJson(res, 200, out);
      }

      const workDir = v ? getWorkspaceDir(v.id) : process.cwd();
      const out = await runShell(cmd, workDir);
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, 500, { ok: false, stderr: e.message });
    }
  }

  if (req.method === "POST" && req.url === "/api/files") {
    try {
      const body = await parseBody(req);
      const dir = getWorkspaceDir(body.vpsId);
      const files = fs.readdirSync(dir).map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, size: st.size, isDir: st.isDirectory() };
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
  console.log(`Flora Cloud Server running at http://localhost:${PORT}`);
});