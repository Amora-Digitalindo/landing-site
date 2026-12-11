/**
 * Amora.id — VIP Merchant Registration
 * Google Apps Script Web App backend.
 *
 * Deploy as Web App (Execute as: Me, Who has access: Anyone).
 * See README.md in this folder for full step-by-step deploy instructions.
 */

// Judul kolom yang dipakai script. Kolom dicari berdasarkan JUDUL di baris 1,
// bukan posisinya, jadi urutan kolom di sheet boleh diubah. Urutan di bawah
// hanya dipakai saat membuat sheet baru yang masih kosong.
var HEADERS = [
  "Timestamp",
  "Nama Toko",
  "Email",
  "WhatsApp",
  "Link Marketplace",
  "Status",
  "Catatan Amora",
  "Tidak Eligible",
  "Nama",
  "Link Social Media",
  "Sumber Iklan",
];

// Number of data rows to pre-format with the "Tidak Eligible" checkbox +
// red highlight when the sheet is first set up.
var CHECKBOX_FORMAT_ROWS = 500;

// reCAPTCHA v3 secret key — lihat README.md untuk cara dapatkan ini di google.com/recaptcha
var RECAPTCHA_SECRET = "YOUR_RECAPTCHA_SECRET_KEY";
var RECAPTCHA_MIN_SCORE = 0.5;

var MAX_FIELD_LENGTH = 200;
var MAX_SOURCE_LENGTH = 500;
var MIN_FILL_TIME_MS = 3000;

var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var WHATSAPP_RE = /^\+62\d{8,15}$/;
var LINK_RE = /^https?:\/\//i;

// ── GANTI nilai ini dengan ID Google Sheet kamu ──────────────────
// Cara ambil: buka Google Sheet kamu → lihat URL-nya:
// https://docs.google.com/spreadsheets/d/INI_ADALAH_SHEET_ID/edit
//                                         ^^^^^^^^^^^^^^^^^^^
var SHEET_ID = "1A8sPYCjdUikygf19UNwvKfkw4_5RbFVDh7b00FOa4v0";

/**
 * GET — used by the registration page on load to compute remaining slots.
 * Returns: { status: 'success', count: <number of registered rows> }
 */
function doGet(e) {
  try {
    var sheet = getSheet_();
    var cols = ensureHeader_(sheet);

    var lastRow = getLastDataRow_(sheet, cols);
    var count = countEligibleRows_(sheet, lastRow, cols);

    return jsonResponse_({ status: "success", count: count });
  } catch (err) {
    return jsonResponse_({ status: "error", message: err.message });
  }
}

/**
 * Last row containing an actual submission, based on the Timestamp column —
 * deliberately NOT sheet.getLastRow(), which also counts rows that only have
 * formatting/validation applied to other columns (e.g. the "Tidak Eligible"
 * checkbox range) and would otherwise inflate the slot count.
 */
function getLastDataRow_(sheet, cols) {
  cols = cols || getColumns_(sheet);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return lastRow;

  var timestamps = sheet.getRange(2, cols["Timestamp"], lastRow - 1, 1).getValues();
  for (var i = timestamps.length - 1; i >= 0; i--) {
    if (timestamps[i][0] !== "") return i + 2; // +2: 1-based + header row
  }
  return 1;
}

/**
 * Counts rows that have a real submission (non-blank Timestamp) and don't
 * have the "Tidak Eligible" checkbox checked. Deliberately does NOT assume
 * data rows are contiguous from row 2 to lastRow — leftover blank rows from
 * past data corruption (see repairStaleCheckboxRows) would otherwise be
 * miscounted as either present or absent depending on row gaps.
 */
function countEligibleRows_(sheet, lastRow, cols) {
  if (lastRow < 2) return 0;
  cols = cols || getColumns_(sheet);

  var tsCol = cols["Timestamp"];
  var flagCol = cols["Tidak Eligible"];
  var width = Math.max(tsCol, flagCol);
  var data = sheet.getRange(2, 1, lastRow - 1, width).getValues();

  var count = 0;
  for (var i = 0; i < data.length; i++) {
    var hasTimestamp = data[i][tsCol - 1] !== "";
    var flagged = data[i][flagCol - 1] === true;
    if (hasTimestamp && !flagged) count++;
  }
  return count;
}

/**
 * POST — receives form submissions as JSON and appends a row.
 * Expected payload: { nama, namaToko, email, whatsapp, linkMarketplace?, linkSocialMedia?, sumber? }
 * Minimal salah satu dari linkMarketplace / linkSocialMedia wajib diisi.
 * Returns: { status: 'success' } or { status: 'error', message }
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({
        status: "error",
        message: "Tidak ada data terkirim.",
      });
    }

    var data = JSON.parse(e.postData.contents);

    // Honeypot — field tersembunyi yang harus selalu kosong untuk manusia.
    var honeypot = (data.website || "").toString().trim();
    if (honeypot) {
      return jsonResponse_({ status: "success" });
    }

    // Submit instan (di bawah 3 detik) bukan perilaku manusia.
    var elapsedMs = Number(data.elapsedMs) || 0;
    if (elapsedMs < MIN_FILL_TIME_MS) {
      return jsonResponse_({
        status: "error",
        message: "Pendaftaran ditolak. Coba lagi.",
      });
    }

    var recaptchaCheck = verifyRecaptcha_(data.recaptchaToken);
    if (!recaptchaCheck.ok) {
      return jsonResponse_({
        status: "error",
        message: "Verifikasi keamanan gagal. Coba lagi.",
      });
    }

    var nama = (data.nama || "").toString().trim();
    var namaToko = (data.namaToko || "").toString().trim();
    var email = (data.email || "").toString().trim();
    var whatsapp = (data.whatsapp || "").toString().trim();
    var linkMarketplace = (data.linkMarketplace || "").toString().trim();
    var linkSocialMedia = (data.linkSocialMedia || "").toString().trim();
    var sumber = (data.sumber || "").toString().trim().slice(0, MAX_SOURCE_LENGTH);

    // "nama" wajib di form baru, tapi sengaja tidak diwajibkan di server supaya
    // halaman lama (yang belum mengirim nama) tetap bisa mendaftar selama transisi.
    if (!namaToko || !email || !whatsapp || (!linkMarketplace && !linkSocialMedia)) {
      return jsonResponse_({ status: "error", message: "Data tidak lengkap." });
    }

    if (
      nama.length > MAX_FIELD_LENGTH ||
      namaToko.length > MAX_FIELD_LENGTH ||
      email.length > MAX_FIELD_LENGTH ||
      linkMarketplace.length > MAX_FIELD_LENGTH ||
      linkSocialMedia.length > MAX_FIELD_LENGTH
    ) {
      return jsonResponse_({
        status: "error",
        message: "Data terlalu panjang.",
      });
    }

    if (!EMAIL_RE.test(email)) {
      return jsonResponse_({ status: "error", message: "Email tidak valid." });
    }

    if (!WHATSAPP_RE.test(whatsapp)) {
      return jsonResponse_({
        status: "error",
        message: "Nomor WhatsApp tidak valid.",
      });
    }

    if (
      (linkMarketplace && !LINK_RE.test(linkMarketplace)) ||
      (linkSocialMedia && !LINK_RE.test(linkSocialMedia))
    ) {
      return jsonResponse_({
        status: "error",
        message: "Link toko tidak valid.",
      });
    }

    var sheet = getSheet_();
    var cols = ensureHeader_(sheet);

    if (isDuplicate_(sheet, email, whatsapp, cols)) {
      return jsonResponse_({
        status: "error",
        message: "Email atau nomor WhatsApp ini sudah terdaftar.",
      });
    }

    // Write to the row right after the last real Timestamp instead of using
    // appendRow()/getLastRow() — those can be thrown off by stale formatting
    // or validation left behind after manually clearing cell content in the
    // Sheets UI (Delete key clears values but doesn't always reset Sheets'
    // internal "last used row" tracking).
    var targetRow = getLastDataRow_(sheet, cols) + 1;

    // Tulis tiap nilai ke kolom dengan judul yang cocok. Kolom lain di baris
    // ini (misalnya kolom tambahan buatan tim) tidak disentuh.
    var values = {
      "Timestamp": new Date(),
      "Nama": safeCell_(nama),
      "Nama Toko": safeCell_(namaToko),
      "Email": safeCell_(email),
      "WhatsApp": whatsapp,
      "Link Marketplace": linkMarketplace,
      "Link Social Media": linkSocialMedia,
      "Status": "Pending Review",
      "Catatan Amora": "",
      "Sumber Iklan": safeCell_(sumber),
      "Tidak Eligible": false,
    };
    Object.keys(values).forEach(function (name) {
      sheet.getRange(targetRow, cols[name]).setValue(values[name]);
    });

    // Re-apply checkbox validation to this exact row in case it was lost —
    // deleting rows in the Sheets UI can leave the row that shifts into this
    // position without the "Tidak Eligible" checkbox, rendering as plain
    // TRUE/FALSE text instead.
    sheet
      .getRange(targetRow, cols["Tidak Eligible"])
      .setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());

    // =========================================================================
    // KIRIM EMAIL KONFIRMASI OTOMATIS SETELAH DATA MASUK KE SHEET
    // (Gagal kirim email tidak membatalkan pendaftaran.)
    // =========================================================================
    try {
      var subject = "Pendaftaran VIP Merchant Diterima - " + namaToko;
      var htmlMessage = `
        <div style="font-family: Arial, sans-serif; color: #333333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
          <div style="background-color: #ffffff; padding: 30px 20px; text-align: center; border-bottom: 2px solid #f5f5f5;">
            <!-- Logo dari landing page: assets/logo/amora-email.png (PNG transparan, 2x untuk layar retina). -->
            <img src="https://landing.amora.id/assets/logo/amora-email.png" alt="Amora" width="160" height="40" style="display: block; margin: 0 auto; width: 160px; height: 40px; border: 0;">
          </div>
          <div style="padding: 30px; background-color: #ffffff;">
            <h2 style="color: #111111; font-size: 20px; margin-top: 0;">Halo, ${escapeHtml_(namaToko)}!</h2>
            <p style="font-size: 15px; line-height: 1.6;">Terima kasih telah mendaftar sebagai VIP Merchant. Data Anda telah kami terima dan saat ini berstatus <strong>Pending Review</strong>.</p>
            <p style="font-size: 15px; line-height: 1.6;">Tim kami akan segera memvalidasi pendaftaran Anda dan menghubungi kembali untuk informasi akses selanjutnya.</p>
            <br>
            <p style="font-size: 15px; line-height: 1.6; margin-bottom: 5px;">Salam hangat,</p>
            <p style="font-size: 15px; font-weight: bold; color: #111111; margin-top: 0;">Tim Amora</p>
          </div>
          <div style="background-color: #fafafa; padding: 20px; text-align: center; font-size: 12px; color: #888888; border-top: 1px solid #e0e0e0;">
            &copy; 2026 Amora. All rights reserved.
          </div>
        </div>
      `;
      
      GmailApp.sendEmail(email, subject, "", {
        name: "VIP Merchant Team Amora",
        htmlBody: htmlMessage 
      });
    } catch (emailErr) {
      console.error("Gagal mengirim email: " + emailErr.message);
    }
    // =========================================================================

    return jsonResponse_({ status: "success" });
  } catch (err) {
    return jsonResponse_({ status: "error", message: err.message });
  }
}

/**
 * Verifies a reCAPTCHA v3 token against Google's siteverify endpoint.
 */
function verifyRecaptcha_(token) {
  if (!RECAPTCHA_SECRET || RECAPTCHA_SECRET.indexOf("[REPLACE") === 0) {
    return { ok: true };
  }

  if (!token) {
    return { ok: false };
  }

  try {
    var response = UrlFetchApp.fetch(
      "https://www.google.com/recaptcha/api/siteverify",
      {
        method: "post",
        payload: { secret: RECAPTCHA_SECRET, response: token },
      },
    );
    var result = JSON.parse(response.getContentText());
    return {
      ok:
        !!result.success &&
        (typeof result.score !== "number" ||
          result.score >= RECAPTCHA_MIN_SCORE),
    };
  } catch (err) {
    return { ok: false };
  }
}

/**
 * Checks existing rows for a matching email or WhatsApp number (normalized).
 */
function isDuplicate_(sheet, email, whatsapp, cols) {
  cols = cols || getColumns_(sheet);
  var lastRow = getLastDataRow_(sheet, cols);
  if (lastRow < 2) return false;

  var emailCol = cols["Email"];
  var waCol = cols["WhatsApp"];
  var data = sheet.getRange(2, 1, lastRow - 1, Math.max(emailCol, waCol)).getValues();
  var normalizedEmail = email.toLowerCase().trim();
  var normalizedWhatsapp = whatsapp.replace(/\D/g, "");

  for (var i = 0; i < data.length; i++) {
    var existingEmail = (data[i][emailCol - 1] || "").toString().toLowerCase().trim();
    var existingWhatsapp = (data[i][waCol - 1] || "").toString().replace(/\D/g, "");
    if (
      (normalizedEmail && existingEmail === normalizedEmail) ||
      existingWhatsapp === normalizedWhatsapp
    ) {
      return true;
    }
  }
  return false;
}

// FIX: pakai openById() bukan getActiveSpreadsheet()
// getActiveSpreadsheet() hanya bekerja kalau script dibuat dari dalam Sheet itu sendiri.
// Karena ini standalone script, harus pakai SHEET_ID secara eksplisit.
function getSheet_() {
  return SpreadsheetApp.openById(SHEET_ID).getActiveSheet();
}

/**
 * Pastikan baris judul ada, lalu kembalikan peta judul -> nomor kolom.
 * Sheet kosong: tulis semua judul. Sheet berisi: judul yang belum ada
 * ditambahkan di kolom kosong paling kanan, tanpa memindah kolom lain.
 */
function ensureHeader_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    var fresh = getColumns_(sheet);
    setupNotEligibleColumn_(sheet, fresh);
    return fresh;
  }
  return getColumns_(sheet);
}

/**
 * Peta judul kolom (baris 1) -> nomor kolom 1-based, misalnya
 * { "Timestamp": 1, "Nama": 2, ..., "Tidak Eligible": 11 }.
 * Judul dari HEADERS yang belum ada ditambahkan di kanan.
 */
function getColumns_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var cols = {};
  var lastUsed = 0;
  for (var i = 0; i < header.length; i++) {
    var name = String(header[i]).trim();
    if (name) {
      if (!cols[name]) cols[name] = i + 1;
      lastUsed = i + 1;
    }
  }
  var addedFlag = false;
  for (var j = 0; j < HEADERS.length; j++) {
    if (!cols[HEADERS[j]]) {
      lastUsed++;
      sheet.getRange(1, lastUsed).setValue(HEADERS[j]);
      cols[HEADERS[j]] = lastUsed;
      if (HEADERS[j] === "Tidak Eligible") addedFlag = true;
    }
  }
  if (addedFlag) setupNotEligibleColumn_(sheet, cols);
  return cols;
}

/**
 * One-time manual setup for a sheet that already has data (created before the
 * "Tidak Eligible" column existed). Run this once from the Apps Script editor
 * (select this function in the dropdown next to "Run", then click Run).
 * Adds the header + checkbox + red conditional formatting without touching
 * existing rows' other columns.
 */
function setupExistingSheet() {
  var sheet = getSheet_();
  var cols = ensureHeader_(sheet);
  setupNotEligibleColumn_(sheet, cols);
}

/**
 * One-time repair for sheets that already ran the old setupExistingSheet,
 * which used insertCheckboxes() and wrote stray FALSE values past the real
 * data rows (inflating sheet.getLastRow() and breaking the slot count). Run
 * this once from the Apps Script editor, then redeploy. Safe to run even if
 * the sheet was never affected — it's a no-op in that case.
 */
/**
 * TEMPORARY DEBUG HELPER — run this directly from the Apps Script editor
 * (select it in the function dropdown, click Run), then check the logged
 * output via View > Logs (or Executions). Delete once the slot count is
 * confirmed correct.
 */
function debugSlotCount() {
  var sheet = getSheet_();
  Logger.log("Sheet name: " + sheet.getName());
  Logger.log("sheet.getLastRow(): " + sheet.getLastRow());
  var cols = getColumns_(sheet);
  Logger.log("Kolom: " + JSON.stringify(cols));
  Logger.log("getLastDataRow_: " + getLastDataRow_(sheet, cols));
  Logger.log("countEligibleRows_: " + countEligibleRows_(sheet, getLastDataRow_(sheet, cols), cols));
}

/**
 * One-time cleanup: deletes blank rows left over between row 2 and the last
 * real row (leftover gaps from the insertCheckboxes() data-corruption bug).
 * Run once from the Apps Script editor after confirming the slot count is
 * correct. Safe to re-run — it's a no-op once there are no blank gaps left.
 */
function compactBlankRows() {
  var sheet = getSheet_();
  var cols = getColumns_(sheet);
  var lastRow = getLastDataRow_(sheet, cols);
  if (lastRow < 2) return;

  var timestamps = sheet.getRange(2, cols["Timestamp"], lastRow - 1, 1).getValues();
  // Delete from the bottom up so row indices above the deletion point don't shift.
  for (var i = timestamps.length - 1; i >= 0; i--) {
    if (timestamps[i][0] === "") {
      sheet.deleteRow(i + 2);
    }
  }
}

function repairStaleCheckboxRows() {
  var sheet = getSheet_();
  var cols = getColumns_(sheet);
  var realLastRow = getLastDataRow_(sheet, cols);
  var sheetLastRow = sheet.getLastRow();

  if (sheetLastRow > realLastRow) {
    // Clear the phantom values written into rows past the real data.
    sheet
      .getRange(realLastRow + 1, 1, sheetLastRow - realLastRow, sheet.getLastColumn())
      .clearContent();
  }

  // Re-apply validation-only (no stray values) to a fresh range.
  setupNotEligibleColumn_(sheet, cols);
}

/**
 * Turns the "Tidak Eligible" column into a checkbox with conditional
 * formatting — checking it highlights the row's flag cell red.
 *
 * Uses setDataValidation(requireCheckbox()) rather than insertCheckboxes(),
 * because insertCheckboxes() writes a literal FALSE into every blank cell in
 * the range — which would make Sheets think the data extends through row
 * 2+CHECKBOX_FORMAT_ROWS and corrupt getLastRow()-based row counting.
 * Validation-only leaves untouched cells genuinely blank.
 */
function setupNotEligibleColumn_(sheet, cols) {
  cols = cols || getColumns_(sheet);
  var flagColIndex = cols["Tidak Eligible"];
  var range = sheet.getRange(2, flagColIndex, CHECKBOX_FORMAT_ROWS, 1);

  range.setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());

  var rule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied("=" + range.getCell(1, 1).getA1Notation() + "=TRUE")
    .setBackground("#E0584F")
    .setFontColor("#FFFFFF")
    .setRanges([range])
    .build();

  // Drop any rule already targeting this column before adding the fresh one,
  // so re-running setup (e.g. via repairStaleCheckboxRows) doesn't stack dupes.
  var rules = sheet.getConditionalFormatRules().filter(function (existing) {
    return !existing.getRanges().some(function (r) {
      return r.getColumn() === flagColIndex;
    });
  });
  rules.push(rule);
  sheet.setConditionalFormatRules(rules);
}

/**
 * Teks bebas dari pengunjung yang diawali = + - @ akan dibaca Sheets sebagai
 * formula. Awali dengan apostrof supaya tetap tersimpan sebagai teks biasa.
 */
function safeCell_(value) {
  return /^[=+\-@]/.test(value) ? "'" + value : value;
}

/** Escape teks dari pengunjung sebelum dimasukkan ke HTML email. */
function escapeHtml_(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}
