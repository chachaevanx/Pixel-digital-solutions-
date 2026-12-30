const express = require("express");
const crypto = require("crypto");
const pool = require("../config/database");

const router = express.Router();

const MPESA_BASE_URL = "https://api.safaricom.co.ke";

function getTimestamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const values = {};
  parts.forEach(p => values[p.type] = p.value);

  return values.year + values.month + values.day +
    values.hour + values.minute + values.second;
}

function normalizePhone(phone) {
  let value = String(phone || "").replace(/\D/g, "");

  if (value.startsWith("0")) {
    value = "254" + value.substring(1);
  } else if (value.startsWith("7") || value.startsWith("1")) {
    value = "254" + value;
  }

  if (!/^254[71]\d{8}$/.test(value)) {
    return null;
  }

  return value;
}

function checkConfig() {
  const required = [
    "MPESA_CONSUMER_KEY",
    "MPESA_CONSUMER_SECRET",
    "MPESA_BUSINESS_SHORT_CODE",
    "MPESA_TILL_NUMBER",
    "MPESA_PASSKEY",
    "MPESA_CALLBACK_URL"
  ];

  return required.filter(key => !process.env[key]);
}

async function getAccessToken() {
  const credentials = Buffer.from(
    `${process.env.MPESA_CONSUMER_KEY}:${process.env.MPESA_CONSUMER_SECRET}`
  ).toString("base64");

  const response = await fetch(
    `${MPESA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: {
        Authorization: `Basic ${credentials}`
      }
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error("Could not authenticate with Safaricom");
  }

  return data.access_token;
}

// START STK PUSH
router.post("/stkpush", async (req, res) => {
  const missing = checkConfig();

  if (missing.length) {
    return res.status(503).json({
      success: false,
      message: "M-Pesa production configuration is incomplete"
    });
  }

  const packageId = Number(req.body.packageId);
  const phone = normalizePhone(req.body.phone);

  if (!Number.isSafeInteger(packageId) || packageId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid package"
    });
  }

  if (!phone) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid Kenyan phone number"
    });
  }

  const client = await pool.connect();

  let orderId;
  let paymentId;
  let reference;

  try {
    await client.query("BEGIN");

    const packageResult = await client.query(
      `SELECT id, network, service_type, name, price
       FROM packages
       WHERE id = $1 AND is_active = TRUE`,
      [packageId]
    );

    if (!packageResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Selected package is unavailable"
      });
    }

    const selectedPackage = packageResult.rows[0];
    const amount = Number(selectedPackage.price);

    if (!Number.isSafeInteger(amount) || amount < 1) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Package price must be a whole number of Kenya shillings"
      });
    }

    const customerResult = await client.query(
      `INSERT INTO customers (phone)
       VALUES ($1)
       ON CONFLICT (phone)
       DO UPDATE SET phone = EXCLUDED.phone
       RETURNING id`,
      [phone]
    );

    reference = "PDS" + crypto.randomBytes(4).toString("hex").toUpperCase();

    const orderResult = await client.query(
      `INSERT INTO orders
       (reference, customer_id, package_id, recipient_phone,
        network, service_type, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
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

    orderId = orderResult.rows[0].id;

    const paymentResult = await client.query(
      `INSERT INTO payments
       (order_id, amount, phone, status)
       VALUES ($1, $2, $3, 'PENDING')
       RETURNING id`,
      [orderId, amount, phone]
    );

    paymentId = paymentResult.rows[0].id;

    await client.query("COMMIT");

    const timestamp = getTimestamp();
    const shortcode = process.env.MPESA_BUSINESS_SHORT_CODE;

    const password = Buffer.from(
      shortcode + process.env.MPESA_PASSKEY + timestamp
    ).toString("base64");

    const token = await getAccessToken();

    const stkResponse = await fetch(
      `${MPESA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          BusinessShortCode: shortcode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: "CustomerBuyGoodsOnline",
          Amount: amount,
          PartyA: phone,
          PartyB: process.env.MPESA_TILL_NUMBER,
          PhoneNumber: phone,
          CallBackURL: process.env.MPESA_CALLBACK_URL,
          AccountReference: reference.substring(0, 12),
          TransactionDesc: "Pixel payment"
        })
      }
    );

    const stkData = await stkResponse.json();

    if (!stkResponse.ok || stkData.ResponseCode !== "0") {
      await pool.query(
        `UPDATE payments
         SET status = 'FAILED',
             result_description = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [
          stkData.errorMessage || stkData.ResponseDescription || "STK request failed",
          paymentId
        ]
      );

      await pool.query(
        `UPDATE orders
         SET payment_status = 'FAILED',
             updated_at = NOW()
         WHERE id = $1`,
        [orderId]
      );

      return res.status(400).json({
        success: false,
        message: stkData.errorMessage ||
          stkData.ResponseDescription ||
          "Could not initiate M-Pesa payment"
      });
    }

    await pool.query(
      `UPDATE payments
       SET merchant_request_id = $1,
           checkout_request_id = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [
        stkData.MerchantRequestID,
        stkData.CheckoutRequestID,
        paymentId
      ]
    );

    return res.json({
      success: true,
      message: "Payment prompt sent. Check your phone and enter your M-Pesa PIN.",
      reference,
      checkoutRequestId: stkData.CheckoutRequestID
    });

  } catch (error) {
    console.error("STK Push error:", error.message);

    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }

    return res.status(500).json({
      success: false,
      message: "Payment request could not be completed. Check your order status before trying again."
    });
  } finally {
    client.release();
  }
});

// SAFARICOM PAYMENT CALLBACK
router.post("/callback", async (req, res) => {
  try {
    const callback = req.body?.Body?.stkCallback;

    if (!callback || !callback.CheckoutRequestID) {
      return res.json({
        ResultCode: 0,
        ResultDesc: "Callback received"
      });
    }

    const checkoutId = callback.CheckoutRequestID;
    const resultCode = String(callback.ResultCode);

    const metadata = {};

    const items = callback.CallbackMetadata?.Item || [];

    for (const item of items) {
      metadata[item.Name] = item.Value;
    }

    const paymentResult = await pool.query(
      `SELECT id, order_id, amount, phone, status
       FROM payments
       WHERE checkout_request_id = $1`,
      [checkoutId]
    );

    if (!paymentResult.rowCount) {
      console.error("Unknown M-Pesa CheckoutRequestID:", checkoutId);

      return res.json({
        ResultCode: 0,
        ResultDesc: "Callback received"
      });
    }

    const payment = paymentResult.rows[0];

    if (payment.status === "SUCCESS" || payment.status === "FAILED") {
      return res.json({
        ResultCode: 0,
        ResultDesc: "Callback already processed"
      });
    }

    if (resultCode === "0") {
      const receipt = metadata.MpesaReceiptNumber;
      const paidAmount = Number(metadata.Amount);
      const paidPhone = normalizePhone(metadata.PhoneNumber);

      if (
        !receipt ||
        paidAmount !== Number(payment.amount) ||
        !paidPhone ||
        paidPhone !== payment.phone
      ) {
        console.error("M-Pesa callback verification mismatch:", checkoutId);

        return res.json({
          ResultCode: 0,
          ResultDesc: "Callback received for verification"
        });
      }

      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        const update = await client.query(
          `UPDATE payments
           SET status = 'SUCCESS',
               mpesa_receipt_number = $1,
               result_code = $2,
               result_description = $3,
               updated_at = NOW()
           WHERE id = $4 AND status = 'PENDING'`,
          [
            receipt,
            resultCode,
            callback.ResultDesc || "Payment successful",
            payment.id
          ]
        );

        if (update.rowCount) {
          await client.query(
            `UPDATE orders
             SET payment_status = 'PAID',
                 updated_at = NOW()
             WHERE id = $1`,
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

      console.log("M-Pesa payment confirmed:", receipt);

    } else {
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        const update = await client.query(
          `UPDATE payments
           SET status = 'FAILED',
               result_code = $1,
               result_description = $2,
               updated_at = NOW()
           WHERE id = $3 AND status = 'PENDING'`,
          [
            resultCode,
            callback.ResultDesc || "Payment failed",
            payment.id
          ]
        );

        if (update.rowCount) {
          await client.query(
            `UPDATE orders
             SET payment_status = 'FAILED',
                 updated_at = NOW()
             WHERE id = $1`,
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

      console.log("M-Pesa payment failed:", checkoutId);
    }

    return res.json({
      ResultCode: 0,
      ResultDesc: "Callback processed"
    });

  } catch (error) {
    console.error("M-Pesa callback error:", error.message);

    return res.status(500).json({
      ResultCode: 1,
      ResultDesc: "Callback processing failed"
    });
  }
});

module.exports = router;
