const express = require("express");
const crypto = require("crypto");
const pool = require("../config/database");

const router = express.Router();

const MPESA_BASE_URL = "https://api.safaricom.co.ke";

function getMpesaConfig() {
  const required = [
    "MPESA_CONSUMER_KEY",
    "MPESA_CONSUMER_SECRET",
    "MPESA_BUSINESS_SHORT_CODE",
    "MPESA_TILL_NUMBER",
    "MPESA_PASSKEY",
    "MPESA_CALLBACK_URL"
  ];

  const missing = required.filter(name => !process.env[name]);

  if (missing.length) {
    throw new Error(`Missing M-Pesa configuration: ${missing.join(", ")}`);
  }

  return {
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_BUSINESS_SHORT_CODE,
    till: process.env.MPESA_TILL_NUMBER,
    passkey: process.env.MPESA_PASSKEY,
    callbackUrl: process.env.MPESA_CALLBACK_URL
  };
}

function normalizePhone(phone) {
  let value = String(phone || "").replace(/\D/g, "");

  if (value.startsWith("0")) {
    value = "254" + value.substring(1);
  } else if (value.startsWith("7") || value.startsWith("1")) {
    value = "254" + value;
  }

  if (!/^254[17]\d{8}$/.test(value)) {
    throw new Error("Enter a valid Kenyan phone number.");
  }

  return value;
}

function getTimestamp() {
  const date = new Date(
    new Date().toLocaleString("en-US", { timeZone: "Africa/Nairobi" })
  );

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");

  return `${year}${month}${day}${hour}${minute}${second}`;
}

function createPassword(shortcode, passkey, timestamp) {
  return Buffer.from(shortcode + passkey + timestamp).toString("base64");
}

async function getAccessToken() {
  const config = getMpesaConfig();

  const credentials = Buffer.from(
    `${config.consumerKey}:${config.consumerSecret}`
  ).toString("base64");

  const response = await fetch(
    `${MPESA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${credentials}`
      }
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error("Could not authenticate with Safaricom.");
  }

  return data.access_token;
}

async function stkQuery(checkoutRequestId) {
  const config = getMpesaConfig();
  const token = await getAccessToken();
  const timestamp = getTimestamp();

  const response = await fetch(
    `${MPESA_BASE_URL}/mpesa/stkpushquery/v1/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        BusinessShortCode: config.shortcode,
        Password: createPassword(
          config.shortcode,
          config.passkey,
          timestamp
        ),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error("Safaricom payment verification request failed.");
  }

  return data;
}

function extractCallbackMetadata(callback) {
  const items = callback?.CallbackMetadata?.Item || [];

  const getValue = name => {
    const item = items.find(entry => entry.Name === name);
    return item ? item.Value : null;
  };

  return {
    amount: getValue("Amount"),
    phone: getValue("PhoneNumber"),
    receipt: getValue("MpesaReceiptNumber")
  };
}

async function updatePaymentStatus(
  checkoutRequestId,
  newStatus,
  callbackMetadata = null,
  resultDescription = null
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT
          p.id AS payment_id,
          p.order_id,
          p.status AS payment_status,
          p.amount AS payment_amount,
          p.phone AS payment_phone,
          o.amount AS order_amount,
          o.recipient_phone,
          o.payment_status AS order_payment_status
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       WHERE p.checkout_request_id = $1
       FOR UPDATE OF p, o`,
      [checkoutRequestId]
    );

    if (!result.rows.length) {
      await client.query("ROLLBACK");
      return;
    }

    const payment = result.rows[0];

    // Never change an already confirmed payment.
    if (payment.payment_status === "SUCCESS") {
      await client.query("COMMIT");
      return;
    }

    if (newStatus === "SUCCESS") {
      if (!callbackMetadata) {
        await client.query("ROLLBACK");
        return;
      }

      const callbackAmount = Number(callbackMetadata.amount);
      const callbackPhone = normalizePhone(callbackMetadata.phone);
      const callbackReceipt = String(callbackMetadata.receipt || "").trim();

      const expectedPhone = normalizePhone(payment.payment_phone);
      const expectedAmount = Number(payment.payment_amount);
      const orderAmount = Number(payment.order_amount);

      if (
        !callbackReceipt ||
        !Number.isFinite(callbackAmount) ||
        callbackAmount !== expectedAmount ||
        callbackAmount !== orderAmount ||
        callbackPhone !== expectedPhone ||
        callbackPhone !== normalizePhone(payment.recipient_phone)
      ) {
        await client.query("ROLLBACK");
        console.error("M-Pesa verification mismatch:", checkoutRequestId);
        return;
      }

      await client.query(
        `UPDATE payments
         SET status = 'SUCCESS',
             mpesa_receipt_number = $1,
             result_code = '0',
             result_description = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [callbackReceipt, resultDescription || "Payment verified", payment.payment_id]
      );

      await client.query(
        `UPDATE orders
         SET payment_status = 'PAID',
             updated_at = NOW()
         WHERE id = $1`,
        [payment.order_id]
      );
    } else if (newStatus === "FAILED") {
      await client.query(
        `UPDATE payments
         SET status = 'FAILED',
             result_description = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [resultDescription || "Payment was not completed", payment.payment_id]
      );

      await client.query(
        `UPDATE orders
         SET payment_status = 'FAILED',
             updated_at = NOW()
         WHERE id = $1 AND payment_status <> 'PAID'`,
        [payment.order_id]
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function processCallback(callbackData) {
  const callback = callbackData?.Body?.stkCallback;

  if (!callback?.CheckoutRequestID) {
    console.error("Invalid M-Pesa callback received.");
    return;
  }

  const checkoutRequestId = callback.CheckoutRequestID;

  try {
    // The callback alone is not accepted as proof of payment.
    const verification = await stkQuery(checkoutRequestId);

    const responseCode = String(verification.ResponseCode ?? "");
    const resultCode = String(verification.ResultCode ?? "");

    if (responseCode !== "0" || resultCode === "") {
      console.log("M-Pesa verification still pending:", checkoutRequestId);
      return;
    }

    if (resultCode === "0") {
      const metadata = extractCallbackMetadata(callback);

      await updatePaymentStatus(
        checkoutRequestId,
        "SUCCESS",
        metadata,
        verification.ResultDesc
      );
    } else {
      await updatePaymentStatus(
        checkoutRequestId,
        "FAILED",
        null,
        verification.ResultDesc || callback.ResultDesc
      );
    }
  } catch (error) {
    console.error("M-Pesa callback verification error:", error.message);
  }
}

// 1. Initiate a live M-Pesa STK Push.
router.post("/stkpush", async (req, res) => {
  let client;
  let reference;

  try {
    const config = getMpesaConfig();
    const packageId = Number(req.body.packageId);
    const phone = normalizePhone(req.body.phone);

    if (!Number.isSafeInteger(packageId) || packageId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Select a valid package."
      });
    }

    client = await pool.connect();
    await client.query("BEGIN");

    const packageResult = await client.query(
      `SELECT id, network, service_type, name, price
       FROM packages
       WHERE id = $1 AND is_active = TRUE`,
      [packageId]
    );

    if (!packageResult.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        success: false,
        message: "This package is unavailable."
      });
    }

    const selectedPackage = packageResult.rows[0];
    const amount = Number(selectedPackage.price);

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        success: false,
        message: "This package has an invalid payment amount."
      });
    }

    await client.query(
      `INSERT INTO customers (phone)
       VALUES ($1)
       ON CONFLICT (phone) DO NOTHING`,
      [phone]
    );

    const customerResult = await client.query(
      "SELECT id FROM customers WHERE phone = $1",
      [phone]
    );

    reference = "PIX" + crypto.randomBytes(16).toString("hex").toUpperCase();

    const orderResult = await client.query(
      `INSERT INTO orders
       (reference, customer_id, package_id, recipient_phone,
        network, service_type, amount, payment_status, delivery_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', 'PENDING')
       RETURNING id`,
      [
        reference,
        customerResult.rows[0].id,
        selectedPackage.id,
        phone,
        selectedPackage.network,
        selectedPackage.service_type,
        amount
      ]
    );

    await client.query(
      `INSERT INTO payments
       (order_id, amount, phone, status)
       VALUES ($1, $2, $3, 'PENDING')`,
      [orderResult.rows[0].id, amount, phone]
    );

    await client.query("COMMIT");

    const token = await getAccessToken();
    const timestamp = getTimestamp();

    const stkResponse = await fetch(
      `${MPESA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          BusinessShortCode: config.shortcode,
          Password: createPassword(
            config.shortcode,
            config.passkey,
            timestamp
          ),
          Timestamp: timestamp,
          TransactionType: "CustomerBuyGoodsOnline",
          Amount: amount,
          PartyA: phone,
          PartyB: config.till,
          PhoneNumber: phone,
          CallBackURL: config.callbackUrl,
          AccountReference: reference,
          TransactionDesc: "PIXEL DIGITAL SOLUTIONS purchase"
        })
      }
    );

    const stkData = await stkResponse.json();

    if (
      !stkResponse.ok ||
      String(stkData.ResponseCode) !== "0" ||
      !stkData.CheckoutRequestID
    ) {
      console.error("Safaricom STK response:", stkData);

      return res.status(502).json({
        success: false,
        reference,
        message:
          stkData.CustomerMessage ||
          stkData.ResponseDescription ||
          "Safaricom did not accept the payment request. Check the order status before trying again."
      });
    }

    await pool.query(
      `UPDATE payments
       SET merchant_request_id = $1,
           checkout_request_id = $2,
           updated_at = NOW()
       WHERE order_id = (
         SELECT id FROM orders WHERE reference = $3
       )`,
      [
        stkData.MerchantRequestID,
        stkData.CheckoutRequestID,
        reference
      ]
    );

    return res.status(200).json({
      success: true,
      reference,
      message: "Payment request sent. Check your phone and complete the M-Pesa prompt."
    });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }

    console.error("STK Push error:", error.message);

    return res.status(500).json({
      success: false,
      reference: reference || null,
      message: "Could not complete the payment request. Check the order status before retrying."
    });
  } finally {
    if (client) client.release();
  }
});

// 2. Receive Safaricom callback.
// Acknowledge immediately, then verify in the background.
router.post("/callback", (req, res) => {
  res.status(200).json({
    ResultCode: 0,
    ResultDesc: "Accepted"
  });

  setImmediate(() => {
    processCallback(req.body).catch(error => {
      console.error("Callback processing failed:", error.message);
    });
  });
});

// 3. Check the status of an order using its reference.
router.get("/status/:reference", async (req, res) => {
  try {
    const reference = String(req.params.reference || "");

    if (!/^PIX[A-F0-9]{32}$/.test(reference)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order reference."
      });
    }

    const result = await pool.query(
      `SELECT
          o.reference,
          o.amount,
          o.payment_status,
          o.delivery_status,
          o.created_at,
          p.checkout_request_id
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.reference = $1
       LIMIT 1`,
      [reference]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Order not found."
      });
    }

    const order = result.rows[0];

    // A query can help reconcile a pending transaction.
    // It does not independently provide the callback metadata
    // needed by this implementation to confirm a successful payment.
    if (
      order.payment_status === "PENDING" &&
      order.checkout_request_id
    ) {
      try {
        const verification = await stkQuery(order.checkout_request_id);

        if (
          String(verification.ResponseCode ?? "") === "0" &&
          String(verification.ResultCode ?? "") !== "" &&
          String(verification.ResultCode) !== "0"
        ) {
          await updatePaymentStatus(
            order.checkout_request_id,
            "FAILED",
            null,
            verification.ResultDesc
          );
        }
      } catch (error) {
        console.error("Status query error:", error.message);
      }
    }

    const latest = await pool.query(
      `SELECT reference, amount, payment_status, delivery_status, created_at
       FROM orders
       WHERE reference = $1`,
      [reference]
    );

    const current = latest.rows[0];

    return res.json({
      success: true,
      order: {
        reference: current.reference,
        amount: current.amount,
        paymentStatus: current.payment_status,
        deliveryStatus: current.delivery_status,
        createdAt: current.created_at
      }
    });
  } catch (error) {
    console.error("Payment status error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Could not check order status."
    });
  }
});

module.exports = router;
