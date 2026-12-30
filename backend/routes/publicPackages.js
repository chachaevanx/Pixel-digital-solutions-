const express = require("express");
const pool = require("../config/database");

const router = express.Router();

router.get("/", async (req, res) => {
  const { network, service_type } = req.query;

  if (network && !["SAFARICOM", "AIRTEL"].includes(network)) {
    return res.status(400).json({
      success: false,
      message: "Invalid network"
    });
  }

  if (service_type && !["DATA", "MINUTES"].includes(service_type)) {
    return res.status(400).json({
      success: false,
      message: "Invalid service type"
    });
  }

  try {
    const result = await pool.query(
      `SELECT id, network, service_type, name, description, price
       FROM packages
       WHERE is_active = TRUE
       AND ($1::text IS NULL OR network = $1)
       AND ($2::text IS NULL OR service_type = $2)
       ORDER BY price ASC`,
      [network || null, service_type || null]
    );

    res.json({
      success: true,
      packages: result.rows
    });
  } catch (error) {
    console.error("Public packages:", error.message);
    res.status(500).json({
      success: false,
      message: "Could not load available packages"
    });
  }
});

module.exports = router;
