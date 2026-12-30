const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("../config/database");
const adminAuth = require("../middleware/adminAuth");

const router = express.Router();

// One-time administrator setup page
router.get("/setup", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PIXEL DIGITAL SOLUTIONS - Admin Setup</title>
<style>
body{font-family:Arial,sans-serif;background:#071b35;color:#fff;
display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}
main{background:#102b4b;padding:25px;border-radius:15px;
width:100%;max-width:420px;box-sizing:border-box}
input,button{width:100%;padding:13px;margin:9px 0;
box-sizing:border-box;border-radius:7px;border:0}
button{background:#1769df;color:white;font-weight:bold}
p{line-height:1.5;color:#d8e4f5}
#message{overflow-wrap:anywhere}
</style>
</head>
<body>
<main>
<h2>PIXEL DIGITAL SOLUTIONS</h2>
<h3>Create Administrator Account</h3>
<p>This setup is available only until the first administrator account is created.</p>
<form id="setupForm">
<input name="name" placeholder="Administrator name" required>
<input name="email" type="email" placeholder="Administrator email" required>
<input name="password" type="password" minlength="12"
placeholder="Administrator password (12+ characters)" required>
<input name="setupSecret" type="password"
placeholder="Private setup secret" required>
<button type="submit">Create Admin Account</button>
</form>
<p id="message"></p>
<script>
document.getElementById("setupForm").addEventListener("submit", async function(e){
  e.preventDefault();
  const data = Object.fromEntries(new FormData(this).entries());
  const message = document.getElementById("message");
  message.textContent = "Creating account...";
  try {
    const response = await fetch("/api/admin/auth/setup", {
      method: "POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify(data)
    });
    const result = await response.json();
    message.textContent = result.message || "Request completed";
    if(response.ok) this.reset();
  } catch(error) {
    message.textContent = "Connection error. Please try again.";
  }
});
</script>
</main>
</body>
</html>`);
});

// One-time administrator creation
router.post("/setup", async (req, res) => {
  const { name, email, password, setupSecret } = req.body || {};
  const expectedSecret = process.env.ADMIN_SETUP_SECRET;

  if (!expectedSecret || expectedSecret.length < 32) {
    return res.status(503).json({
      success: false,
      message: "Administrator setup is not configured"
    });
  }

  if (
    typeof setupSecret !== "string" ||
    setupSecret.length !== expectedSecret.length ||
    !crypto.timingSafeEqual(
      Buffer.from(setupSecret),
      Buffer.from(expectedSecret)
    )
  ) {
    return res.status(403).json({
      success: false,
      message: "Invalid setup credentials"
    });
  }

  if (
    typeof name !== "string" ||
    typeof email !== "string" ||
    typeof password !== "string" ||
    !name.trim() ||
    !email.trim() ||
    password.length < 12
  ) {
    return res.status(400).json({
      success: false,
      message: "Enter a name, valid email and password of at least 12 characters"
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(728194)");

    const existing = await client.query(
      "SELECT id FROM admins LIMIT 1"
    );

    if (existing.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        message: "Administrator already exists. Setup is closed."
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await client.query(
      `INSERT INTO admins (name, email, password_hash)
       VALUES ($1, $2, $3)`,
      [name.trim(), email.trim().toLowerCase(), passwordHash]
    );

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Administrator created successfully. You can now log in."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Admin setup failed:", error.message);

    return res.status(500).json({
      success: false,
      message: "Administrator setup failed"
    });
  } finally {
    client.release();
  }
});

// Administrator login
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email.trim() ||
      !password
    ) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required"
      });
    }

    const result = await pool.query(
      `SELECT id, name, email, password_hash
       FROM admins WHERE email = $1`,
      [email.trim().toLowerCase()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password"
      });
    }

    const admin = result.rows[0];
    const valid = await bcrypt.compare(password, admin.password_hash);

    if (!valid) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password"
      });
    }

    const token = jwt.sign(
      { id: admin.id, email: admin.email, role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || "8h" }
    );

    res.json({
      success: true,
      message: "Login successful",
      token,
      admin: {
        id: admin.id,
        name: admin.name,
        email: admin.email
      }
    });
  } catch (error) {
    console.error("Admin login error:", error.message);
    res.status(500).json({
      success: false,
      message: "Unable to complete login"
    });
  }
});

// Verify administrator session
router.get("/me", adminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email, created_at
       FROM admins WHERE id = $1`,
      [req.admin.id]
    );

    if (!result.rows.length) {
      return res.status(401).json({
        success: false,
        message: "Administrator account not found"
      });
    }

    res.json({ success: true, admin: result.rows[0] });
  } catch (error) {
    console.error("Admin session error:", error.message);
    res.status(500).json({
      success: false,
      message: "Unable to verify session"
    });
  }
});

module.exports = router;
