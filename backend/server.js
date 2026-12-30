require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const pool = require("./config/database");
const adminAuthRoutes = require("./routes/adminAuth");
const adminPackagesRoutes = require("./routes/adminPackages");
const publicPackagesRoutes = require("./routes/publicPackages");
const app = express();
const mpesaRoutes = require("./routes/mpesa");
app.disable("x-powered-by");

app.use(helmet());

const allowedOrigins = (process.env.FRONTEND_ORIGIN || "")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json({ limit: "100kb" }));

app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

app.get("/", (req, res) => {
  res.json({
    name: "PIXEL DIGITAL SOLUTIONS API",
    status: "online",
    environment: process.env.NODE_ENV || "development"
  });
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "healthy",
      database: "connected"
    });
  } catch (error) {
    console.error("Health check failed:", error.message);

    res.status(503).json({
      status: "unhealthy",
      database: "disconnected"
    });
  }
});

app.use("/api/admin/auth", adminAuthRoutes);
app.use("/api/admin/packages", adminPackagesRoutes);
app.use("/api/packages", publicPackagesRoutes);
app.use("/api/mpesa", mpesaRoutes);
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found"
  });
});

app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (error.message === "Origin not allowed by CORS") {
    return res.status(403).json({
      success: false,
      message: "This website is not allowed to access the API"
    });
  }

  res.status(500).json({
    success: false,
    message: "Internal server error"
  });
});

const PORT = process.env.PORT || 10000;

app.listen(PORT, () => {
  console.log(`PIXEL DIGITAL SOLUTIONS API running on port ${PORT}`);
});
