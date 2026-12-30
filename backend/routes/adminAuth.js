const express = require("express");
const adminAuth = require("../middleware/adminAuth");

const router = express.Router();

// Verify private administrator access
router.get("/me", adminAuth, (req, res) => {
  res.set("Cache-Control", "no-store");

  res.json({
    success: true,
    admin: {
      name: "PIXEL DIGITAL SOLUTIONS Administrator"
    }
  });
});

module.exports = router;
