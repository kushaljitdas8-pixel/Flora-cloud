const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;
const DB_FILE = path.join(ROOT_DIR, "db.json");

function hashPassword(pass) {
  return crypto.createHash("sha256").update(String(pass)).digest("hex");
}

const defaultDb = {
  users: [
    {
      id: "admin-1",
      name: "Admin",
      email: "admin@floracloud.local",
      passwordHash: hashPassword("admin123"),
      role: "admin",
      coins: 9999
    }
  ],
  containers: []
};

function loadDb() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(defaultDb, null, 2));
    return JSON.parse(JSON.stringify(defaultDb));
  }
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch {
    return JSON.parse(JSON.stringify(defaultDb));
  }
}

function saveDb(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
}

function runDocker(args) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: 60000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || "Docker command failed").trim()));
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (req.method === "GET" && (urlPath === "/" || urlPath === "/index.html" || urlPath === "/admin-dashboard")) {
    const htmlPath = path.join(ROOT_DIR, "index.html");
    if (!fs.existsSync(htmlPath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("index.html not found.");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(fs.readFileSync(htmlPath, "utf8"));
  }

  // Check real Docker daemon status
  if (req.method === "GET" && urlPath === "/api/docker-health") {
    try {
      const info = await runDocker(["info", "--format", "{{.ServerVersion}}"]);
      return sendJson(res, 200, { ok: true, engineVersion: info.stdout });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  // Register
  if (req.method === "POST" && urlPath === "/api/register") {
    try {
      const { name, email, password } = await readBody(req);
      if (!email || !password) return sendJson(res, 400, { error: "Email and password required" });
      const db = loadDb();
      if (db.users.some((u) => u.email.toLowerCase() === String(email).toLowerCase())) {
        return sendJson(res, 409, { error: "Email already registered" });
      }
      const user = {
        id: "u-" + crypto.randomBytes(4).toString("hex"),
        name: (name || "User").trim(),
        email: String(email).trim().toLowerCase(),
        passwordHash: hashPassword(password),
        role: "user",
        coins: 250
      };
      db.users.push(user);
      saveDb(db);
      return sendJson(res, 200, {
        user: { id: user.id, name: user.name, email: user.email, role: user.role, coins: user.coins }
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // Login
  if (req.method === "POST" && urlPath === "/api/login") {
    try {
      const { email, password } = await readBody(req);
      const db = loadDb();
      const user = db.users.find(
        (u) => u.email.toLowerCase() === String(email || "").toLowerCase() && u.passwordHash === hashPassword(password || "")
      );
      if (!user) return sendJson(res, 401, { error: "Invalid email or password" });
      return sendJson(res, 200, {
        user: { id: user.id, name: user.name, email: user.email, role: user.role, coins: user.coins }
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // AFK 30s coin claim
  if (req.method === "POST" && urlPath === "/api/afk-claim") {
    try {
      const { userId, reward } = await readBody(req);
      const db = loadDb();
      const user = db.users.find((u) => u.id === userId);
      if (!user) return sendJson(res, 404, { error: "User not found" });
      const add = Math.max(1, Math.min(50, Number(reward) || 15));
      user.coins += add;
      saveDb(db);
      return sendJson(res, 200, { coins: user.coins, added: add });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // State + live Docker inspect status
  if (req.method === "GET" && urlPath === "/api/state") {
    const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
    const userId = reqUrl.searchParams.get("userId");
    const db = loadDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return sendJson(res, 404, { error: "User not found" });

    const list = user.role === "admin" ? db.containers : db.containers.filter((c) => c.ownerId === user.id);
    for (const item of list) {
      try {
        const resInspect = await runDocker(["inspect", "-f", "{{.State.Status}}", item.containerName]);
        item.status = resInspect.stdout || "unknown";
      } catch {
        item.status = "removed";
      }
    }
    saveDb(db);

    return sendJson(res, 200, {
      user: { id: user.id, name: user.name, email: user.email, role: user.role, coins: user.coins },
      containers: list
    });
  }

  // Create REAL Docker container
  if (req.method === "POST" && urlPath === "/api/create-container") {
    try {
      const { userId, name, image, memoryMb, cpus, cost, mode, targetEmail } = await readBody(req);
      const db = loadDb();
      const actor = db.users.find((u) => u.id === userId);
      if (!actor) return sendJson(res, 404, { error: "User not found" });

      let owner = actor;
      let finalCost = Math.max(0, Number(cost) || 0);

      if (mode === "admin-free") {
        if (actor.role !== "admin") return sendJson(res, 403, { error: "Admin only" });
        if (targetEmail) {
          const found = db.users.find((u) => u.email.toLowerCase() === String(targetEmail).toLowerCase());
          if (found) owner = found;
        }
        finalCost = 0;
      } else if (mode === "coin") {
        if (actor.coins < finalCost) return sendJson(res, 400, { error: "Insufficient coins" });
        actor.coins -= finalCost;
      } else if (mode === "discord") {
        finalCost = 0;
      }

      const safeImage = ["ubuntu:24.04", "debian:12-slim", "alpine:3.20"].includes(image) ? image : "ubuntu:24.04";
      const mem = Math.max(128, Math.min(4096, Number(memoryMb) || 512));
      const cpu = Math.max(0.5, Math.min(4, Number(cpus) || 1));
      const shortId = crypto.randomBytes(3).toString("hex");
      const containerName = `flora-vps-${shortId}`;

      // Run real detached container with resource limits
      const runOut = await runDocker([
        "run",
        "-d",
        "--name",
        containerName,
        `--memory=${mem}m`,
        `--cpus=${cpu}`,
        "--restart=unless-stopped",
        safeImage,
        "sh",
        "-c",
        "while true; do sleep 3600; done"
      ]);

      let containerIp = "docker-bridge";
      try {
        const ipOut = await runDocker([
          "inspect",
          "-f",
          "{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
          containerName
        ]);
        if (ipOut.stdout) containerIp = ipOut.stdout;
      } catch {}

      const record = {
        id: shortId,
        containerId: runOut.stdout.slice(0, 12),
        containerName,
        label: (name || containerName).trim(),
        image: safeImage,
        memoryMb: mem,
        cpus: cpu,
        ip: containerIp,
        mode: mode || "coin",
        cost: finalCost,
        status: "running",
        ownerId: owner.id,
        ownerEmail: owner.email,
        createdAt: new Date().toISOString()
      };

      db.containers.unshift(record);
      saveDb(db);
      return sendJson(res, 200, { container: record, coins: actor.coins });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // Real Docker start / stop / restart
  if (req.method === "POST" && urlPath === "/api/container-action") {
    try {
      const { userId, id, action } = await readBody(req);
      if (!["start", "stop", "restart"].includes(action)) {
        return sendJson(res, 400, { error: "Invalid action" });
      }
      const db = loadDb();
      const actor = db.users.find((u) => u.id === userId);
      const item = db.containers.find((c) => c.id === id);
      if (!actor || !item) return sendJson(res, 404, { error: "Container not found" });
      if (actor.role !== "admin" && item.ownerId !== actor.id) return sendJson(res, 403, { error: "Forbidden" });

      await runDocker([action, item.containerName]);
      const inspectRes = await runDocker(["inspect", "-f", "{{.State.Status}}", item.containerName]);
      item.status = inspectRes.stdout || item.status;
      saveDb(db);
      return sendJson(res, 200, { container: item });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // Real Docker logs
  if (req.method === "GET" && urlPath === "/api/container-logs") {
    try {
      const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
      const userId = reqUrl.searchParams.get("userId");
      const id = reqUrl.searchParams.get("id");
      const db = loadDb();
      const actor = db.users.find((u) => u.id === userId);
      const item = db.containers.find((c) => c.id === id);
      if (!actor || !item) return sendJson(res, 404, { error: "Not found" });
      if (actor.role !== "admin" && item.ownerId !== actor.id) return sendJson(res, 403, { error: "Forbidden" });

      const logsRes = await runDocker(["logs", "--tail", "40", item.containerName]);
      return sendJson(res, 200, { logs: logsRes.stdout || "Container running cleanly (no output logs yet)." });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // Real Docker remove (-f)
  if (req.method === "POST" && urlPath === "/api/container-delete") {
    try {
      const { userId, id } = await readBody(req);
      const db = loadDb();
      const actor = db.users.find((u) => u.id === userId);
      const idx = db.containers.findIndex((c) => c.id === id);
      if (!actor || idx === -1) return sendJson(res, 404, { error: "Not found" });
      const item = db.containers[idx];
      if (actor.role !== "admin" && item.ownerId !== actor.id) return sendJson(res, 403, { error: "Forbidden" });

      try {
        await runDocker(["rm", "-f", item.containerName]);
      } catch {}

      db.containers.splice(idx, 1);
      saveDb(db);
      return sendJson(res, 200, { deleted: id });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  sendJson(res, 404, { error: "Route not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Real Docker VPS Panel running on http://0.0.0.0:${PORT}`);
});