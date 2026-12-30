const crypto = require("crypto");

function adminAuth(req, res, next) {
  const expectedSecret = process.env.ADMIN_ACCESS_SECRET;
  const header = req.headers.authorization || "";

  if (!expectedSecret || expectedSecret.length < 32) {
    return res.status(503).json({
      success: false,
      message: "Private administrator access is not configured"
    });
  }

  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      message: "Private administrator access required"
    });
  }

  const suppliedSecret = header.slice(7);

  const expected = Buffer.from(expectedSecret);
  const supplied = Buffer.from(suppliedSecret);

  if (
    supplied.length !== expected.length ||
    !crypto.timingSafeEqual(supplied, expected)
  ) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired private access link"
    });
  }

  req.admin = {
    id: null,
    email: "private-link-admin"
  };

  next();
}

module.exports = adminAuth;
