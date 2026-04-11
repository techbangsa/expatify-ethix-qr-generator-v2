const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');
const sharp = require('sharp');
const archiver = require('archiver');

// Vercel serverless functions receive body via busboy / formidable
// We use the built-in body parsing + multipart handling

const CONFIG = {
  maxItems: 20000,
  stickerTemplate: path.join(process.cwd(), 'sticker.png'),
  qrPlacement: { centerX: 865, centerY: 369, size: 490 },
  qrOptions: {
    errorCorrectionLevel: 'M',
    type: 'image/png',
    quality: 0.92,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
    width: 490
  },
  printSheet: {
    dpi: 300,
    pageWidthMM: 420,
    pageHeightMM: 297,
    marginMM: 10,
    gapMM: 2,
    stickerWidthMM: 20,
    stickerHeightMM: 12.5
  }
};

/**
 * Parse CSV content
 */
function parseCSV(content) {
  const lines = content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);

  if (lines.length > 0) {
    const firstLine = lines[0].toUpperCase();
    const headerKeywords = ['SERIAL', 'NUMBER', 'URL', 'DATA', 'TEXT', 'ID', 'CODE', 'VALUE', 'ITEM', 'NAME', 'LINK'];
    const looksLikeHeader = headerKeywords.some(kw => firstLine.includes(kw)) &&
                            !firstLine.match(/^[A-Z]{2,3}-\d/) &&
                            !firstLine.startsWith('HTTP');
    if (looksLikeHeader) return lines.slice(1);
  }
  return lines;
}

/**
 * Parse multipart form data manually (lightweight, no extra deps)
 */
function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const buffer = Buffer.concat(chunks);
      const contentType = req.headers['content-type'] || '';
      const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
      if (!boundaryMatch) return reject(new Error('No boundary found'));

      const boundary = boundaryMatch[1] || boundaryMatch[2];
      const boundaryBuffer = Buffer.from('--' + boundary);
      const raw = buffer.toString('binary');
      const parts = raw.split('--' + boundary).slice(1, -1); // skip preamble & epilogue

      for (const part of parts) {
        const headerEnd = part.indexOf('\r\n\r\n');
        if (headerEnd === -1) continue;
        const headers = part.substring(0, headerEnd);
        const body = part.substring(headerEnd + 4).replace(/\r\n$/, '');

        if (headers.includes('name="file"')) {
          // Extract filename
          const fnMatch = headers.match(/filename="([^"]+)"/);
          const filename = fnMatch ? fnMatch[1] : 'upload.csv';
          resolve({ filename, content: Buffer.from(body, 'binary').toString('utf-8') });
          return;
        }
      }
      reject(new Error('No file field found'));
    });
    req.on('error', reject);
  });
}

/**
 * Generate a single QR sticker
 */
async function generateQRSticker(data, stickerBuffer) {
  const { centerX, centerY, size } = CONFIG.qrPlacement;

  const qrBuffer = await QRCode.toBuffer(data, CONFIG.qrOptions);
  const qrResized = await sharp(qrBuffer)
    .resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .toBuffer();

  const left = Math.round(centerX - size / 2);
  const top = Math.round(centerY - size / 2);

  return sharp(stickerBuffer)
    .composite([{ input: qrResized, left, top }])
    .png()
    .toBuffer();
}

/**
 * Generate A3 print sheet
 */
async function generatePrintSheet(stickerBuffers, startIdx) {
  const ps = CONFIG.printSheet;
  const mmToPx = (mm) => Math.round(mm / 25.4 * ps.dpi);

  const stickerW = mmToPx(ps.stickerWidthMM);
  const stickerH = mmToPx(ps.stickerHeightMM);
  const pageW = mmToPx(ps.pageWidthMM);
  const pageH = mmToPx(ps.pageHeightMM);
  const margin = mmToPx(ps.marginMM);
  const gap = mmToPx(ps.gapMM);

  const usableW = pageW - 2 * margin;
  const usableH = pageH - 2 * margin;
  const cols = Math.floor((usableW + gap) / (stickerW + gap));
  const rows = Math.floor((usableH + gap) / (stickerH + gap));
  const perSheet = cols * rows;

  const gridW = cols * stickerW + (cols - 1) * gap;
  const gridH = rows * stickerH + (rows - 1) * gap;
  const offsetX = Math.round((pageW - gridW) / 2);
  const offsetY = Math.round((pageH - gridH) / 2);

  const composites = [];
  const count = Math.min(stickerBuffers.length - startIdx, perSheet);

  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = offsetX + col * (stickerW + gap);
    const y = offsetY + row * (stickerH + gap);

    const resized = await sharp(stickerBuffers[startIdx + i])
      .resize(stickerW, stickerH, { fit: 'fill' })
      .toBuffer();

    composites.push({ input: resized, left: x, top: y });
  }

  const sheetBuffer = await sharp({
    create: {
      width: pageW,
      height: pageH,
      channels: 3,
      background: { r: 255, g: 255, b: 255 }
    }
  })
    .composite(composites)
    .withMetadata({ density: ps.dpi })
    .png()
    .toBuffer();

  return { buffer: sheetBuffer, perSheet, cols, rows };
}

module.exports = async (req, res) => {
  // Polyfill res.status() and res.json() for plain Node http module
  if (!res.status) {
    res.status = (code) => { res.statusCode = code; return res; };
  }
  if (!res.json) {
    res.json = (obj) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
    };
  }
  if (!res.send) {
    res.send = (data) => { res.end(data); };
  }

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Total-Items, X-Success-Count, X-Total-Sheets');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    // Parse uploaded file
    const { content } = await parseMultipart(req);
    const items = parseCSV(content);

    if (items.length === 0) {
      return res.status(400).json({ error: 'CSV kosong atau hanya berisi header.' });
    }
    if (items.length > CONFIG.maxItems) {
      return res.status(400).json({ error: `Terlalu banyak data (${items.length}). Maks ${CONFIG.maxItems}.` });
    }

    // Load sticker template
    let stickerBuffer;
    try {
      stickerBuffer = await sharp(CONFIG.stickerTemplate).toBuffer();
    } catch {
      return res.status(500).json({ error: 'Sticker template (sticker.png) not found on server.' });
    }

    // Pre-calculate print sheet layout
    const ps = CONFIG.printSheet;
    const mmToPx = (mm) => Math.round(mm / 25.4 * ps.dpi);
    const stickerW = mmToPx(ps.stickerWidthMM);
    const stickerH = mmToPx(ps.stickerHeightMM);
    const pageW = mmToPx(ps.pageWidthMM);
    const pageH = mmToPx(ps.pageHeightMM);
    const marginPx = mmToPx(ps.marginMM);
    const gap = mmToPx(ps.gapMM);
    const usableW = pageW - 2 * marginPx;
    const usableH = pageH - 2 * marginPx;
    const cols = Math.floor((usableW + gap) / (stickerW + gap));
    const rows = Math.floor((usableH + gap) / (stickerH + gap));
    const perSheet = cols * rows;
    const totalSheets = Math.ceil(items.length / perSheet);

    // ── Stream-based processing: per-sheet batch ──
    // Instead of holding ALL sticker buffers in memory, process one sheet's
    // worth of stickers at a time, append to ZIP, then release.
    const results = new Array(items.length);
    let successCount = 0;
    const CONCURRENCY = 20;

    const zipChunks = [];
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('data', chunk => zipChunks.push(chunk));
    const archiveFinished = new Promise((resolve, reject) => {
      archive.on('end', resolve);
      archive.on('error', reject);
    });

    let sheetNum = 0;

    for (let batchStart = 0; batchStart < items.length; batchStart += perSheet) {
      const batchEnd = Math.min(batchStart + perSheet, items.length);
      const batchItems = items.slice(batchStart, batchEnd);
      const batchStickerBuffers = new Array(batchItems.length);

      // Generate QR stickers for this sheet's batch with limited concurrency
      for (let c = 0; c < batchItems.length; c += CONCURRENCY) {
        const chunk = batchItems.slice(c, c + CONCURRENCY);
        const chunkResults = await Promise.all(
          chunk.map(async (data, j) => {
            const localIdx = c + j;
            const globalIdx = batchStart + localIdx;
            try {
              const buf = await generateQRSticker(data, stickerBuffer);
              return { localIdx, globalIdx, buf, success: true };
            } catch (err) {
              return { localIdx, globalIdx, buf: null, success: false, error: err.message };
            }
          })
        );
        for (const r of chunkResults) {
          results[r.globalIdx] = { success: r.success };
          batchStickerBuffers[r.localIdx] = r.buf;
          if (r.success) successCount++;
          // Append individual sticker to ZIP immediately
          if (r.buf) {
            archive.append(r.buf, { name: `qr-${String(r.globalIdx + 1).padStart(5, '0')}.png` });
          }
        }
      }

      // Generate print sheet from this batch's stickers
      const validBatchBuffers = batchStickerBuffers.filter(b => b !== null);
      if (validBatchBuffers.length > 0) {
        try {
          const sheetResult = await generatePrintSheet(validBatchBuffers, 0);
          sheetNum++;
          archive.append(sheetResult.buffer, {
            name: `print-sheets/sheet-${String(sheetNum).padStart(3, '0')}.png`
          });
        } catch {
          sheetNum++;
        }
      }
      // Release batch buffers — let GC reclaim memory
      batchStickerBuffers.length = 0;
    }

    // Release sticker template
    stickerBuffer = null;

    // Add manifest
    const manifest = {
      generatedAt: new Date().toISOString(),
      totalItems: items.length,
      successCount,
      failedCount: items.length - successCount,
      printSheets: totalSheets,
      items: items.map((data, i) => ({
        index: i + 1,
        data,
        filename: `qr-${String(i + 1).padStart(5, '0')}.png`,
        status: results[i] && results[i].success ? 'success' : 'failed'
      }))
    };
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });

    // Add CSV mapping
    const csvLines = ['Index,Data,Filename,Status'];
    manifest.items.forEach(item => {
      csvLines.push(`${item.index},"${item.data}",${item.filename},${item.status}`);
    });
    archive.append(csvLines.join('\n'), { name: 'mapping.csv' });

    archive.finalize();
    await archiveFinished;

    const zipBuffer = Buffer.concat(zipChunks);

    // Send response
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="qr-codes.zip"');
    res.setHeader('X-Total-Items', String(items.length));
    res.setHeader('X-Success-Count', String(successCount));
    res.setHeader('X-Total-Sheets', String(totalSheets));

    return res.status(200).send(zipBuffer);

  } catch (err) {
    console.error('Generate error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
};
