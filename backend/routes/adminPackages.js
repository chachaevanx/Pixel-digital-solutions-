const express = require("express");
const pool = require("../config/database");
const adminAuth = require("../middleware/adminAuth");

const router = express.Router();

router.use(adminAuth);

// Validate package details
function validatePackage(body) {
  const { network, service_type, name, price } = body;

  if (!["SAFARICOM", "AIRTEL"].includes(network)) {
    return "Select a valid network";
  }

  if (!["DATA", "MINUTES"].includes(service_type)) {
    return "Select DATA or MINUTES";
  }

  if (!name || typeof name !== "string" || name.trim().length > 120) {
    return "Package name is required (maximum 120 characters)";
  }

  if (
    price === undefined ||
    price === null ||
    !Number.isFinite(Number(price)) ||
    Number(price) <= 0 ||
    Number(price) > 1000000
  ) {
    return "Enter a valid package price";
  }

  return null;
}

// GET: View all packages
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, network, service_type, name, description,
             price, supplier_code, is_active, created_at
      FROM packages
      ORDER BY created_at DESC
    `);

    res.json({
      success: true,
      packages: result.rows
    });
  } catch (error) {
    console.error("Load packages:", error.message);
    res.status(500).json({
      success: false,
      message: "Could not load packages"
    });
  }
});

// POST: Add a package
router.post("/", async (req, res) => {
  const errorMessage = validatePackage(req.body);

  if (errorMessage) {
    return res.status(400).json({
      success: false,
      message: errorMessage
    });
  }

  const {
    network,
    service_type,
    name,
    description,
    price,
    supplier_code
  } = req.body;

  try {
    const result = await pool.query(
      `INSERT INTO packages
       (network, service_type, name, description, price, supplier_code)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        network,
        service_type,
        name.trim(),
        description || null,
        Number(price),
        supplier_code || null
      ]
    );

    res.status(201).json({
      success: true,
      message: "Package added successfully",
      package: result.rows[0]
    });
  } catch (error) {
    console.error("Add package:", error.message);
    res.status(500).json({
      success: false,
      message: "Could not add package"
    });
  }
});

// PUT: Edit a package
router.put("/:id", async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid package ID"
    });
  }

  const errorMessage = validatePackage(req.body);

  if (errorMessage) {
    return res.status(400).json({
      success: false,
      message: errorMessage
    });
  }

  const {
    network,
    service_type,
    name,
    description,
    price,
    supplier_code
  } = req.body;

  try {
    const result = await pool.query(
      `UPDATE packages
       SET network = $1,
           service_type = $2,
           name = $3,
           description = $4,
           price = $5,
           supplier_code = $6
       WHERE id = $7
       RETURNING *`,
      [
        network,
        service_type,
        name.trim(),
        description || null,
        Number(price),
        supplier_code || null,
        id
      ]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Package not found"
      });
    }

    res.json({
      success: true,
      message: "Package updated successfully",
      package: result.rows[0]
    });
  } catch (error) {
    console.error("Update package:", error.message);
    res.status(500).json({
      success: false,
      message: "Could not update package"
    });
  }
});

// PATCH: Activate or deactivate a package
router.patch("/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  const { is_active } = req.body;

  if (!Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid package ID"
    });
  }

  if (typeof is_active !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "is_active must be true or false"
    });
  }

  try {
    const result = await pool.query(
      `UPDATE packages
       SET is_active = $1
       WHERE id = $2
       RETURNING *`,
      [is_active, id]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Package not found"
      });
    }

    res.json({
      success: true,
      message: "Package status updated",
      package: result.rows[0]
    });
  } catch (error) {
    console.error("Package status:", error.message);
    res.status(500).json({
      success: false,
      message: "Could not update package status"
    });
  }
});

module.exports = router;
