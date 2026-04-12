const path = require('path');
const QRCode = require('qrcode');
const archiver = require('archiver');

// Lazy-load sharp only when sticker mode is used
let sharp;

const CONFIG = {
  stickerTemplate: path.join(process.cwd(), 'sticker.png'),
  qrPlacement: { centerX: 865, centerY: 369, size: 490 },
  qrOnlyOptions: {
    errorCorrectionLevel: 'M',
    type: 'image/png',
    quality: 0.92,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
    width: 300
  },
  stickerQrOptions: {
    errorCorrectionLevel: 'M',
    type: 'image/png',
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
  },
  limits: { 'qr-only': 20000, 'sticker': 5000 },
  batchLimits: { 'qr-only': 2500, 'sticker': 500 }
};

/**
 * Parse CSV content
 */
function parseCSV(content) {
  const lines = content.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length > 0) {
    const f = lines[0].toUpperCase();
    const kw = ['SERIAL','NUMBER','URL','DATA','TEXT','ID','CODE','VALUE','ITEM','NAME','LINK'];
    if (kw.some(k => f.includes(k)) && !f.match(/^[A-Z]{2,3}-\d/) && !f.startsWith('HTTP'))
      return lines.slice(1);
  }
  return lines;
}

/**
 * Parse multipart form data — extracts file + mode field
 */
function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buffer = Buffer.concat(chunks);
      const ct = req.headers['content-type'] || '';
      const bm = ct.match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
      if (!bm) return reject(new Error('No boundary'));

      const boundary = bm[1] || bm[2];
      const raw = buffer.toString('binary');
      const parts = raw.split('--' + boundary).slice(1, -1);
      const result = { mode: 'sticker' };

      for (const part of parts) {
        const hEnd = part.indexOf('\r\n\r\n');
        if (hEnd === -1) continue;
        const hdrs = part.substring(0, hEnd);
        const body = part.substring(hEnd + 4).replace(/\r\n$/, '');

        if (hdrs.includes('name="file"')) {
          result.content = Buffer.from(body, 'binary').toString('utf-8');
        } else if (hdrs.includes('name="mode"')) {
          result.mode = Buffer.from(body, 'binary').toString('utf-8').trim();
        }
      }
      if (!result.content) return reject(new Error('No file found'));
      resolve(result);
    });
    req.on('error', reject);
  });
}

/**
 * Parse JSON body from request (for batch mode)
 */
function parseJSON(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Generate a single QR sticker — composite QR onto template
 * Optimized: skip redundant resize, low compression (re-compressed in ZIP)
 */
async function generateQRSticker(data, templateBuffer) {
  const { centerX, centerY, size } = CONFIG.qrPlacement;
  const qrBuf = await QRCode.toBuffer(data, CONFIG.stickerQrOptions);
  return sharp(templateBuffer)
    .composite([{
      input: qrBuf,
      left: Math.round(centerX - size / 2),
      top: Math.round(centerY - size / 2)
    }])
    .png({ compressionLevel: 1 })
    .toBuffer();
}

/**
 * Generate A3 print sheet from sticker buffers
 */
async function generatePrintSheet(buffers, startIdx) {
  const ps = CONFIG.printSheet;
  const px = mm => Math.round(mm / 25.4 * ps.dpi);
  const sw = px(ps.stickerWidthMM), sh = px(ps.stickerHeightMM);
  const pw = px(ps.pageWidthMM), ph = px(ps.pageHeightMM);
  const mg = px(ps.marginMM), gp = px(ps.gapMM);
  const cols = Math.floor((pw - 2 * mg + gp) / (sw + gp));
  const rows = Math.floor((ph - 2 * mg + gp) / (sh + gp));
  const perSheet = cols * rows;
  const gw = cols * sw + (cols - 1) * gp;
  const gh = rows * sh + (rows - 1) * gp;
  const ox = Math.round((pw - gw) / 2);
  const oy = Math.round((ph - gh) / 2);

  const count = Math.min(buffers.length - startIdx, perSheet);
  const composites = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols, r = Math.floor(i / cols);
    const resized = await sharp(buffers[startIdx + i])
      .resize(sw, sh, { fit: 'fill' })
      .toBuffer();
    composites.push({
      input: resized,
      left: ox + c * (sw + gp),
      top: oy + r * (sh + gp)
    });
  }

  const buf = await sharp({
    create: { width: pw, height: ph, channels: 3, background: { r: 255, g: 255, b: 255 } }
  })
    .composite(composites)
    .withMetadata({ density: ps.dpi })
    .png({ compressionLevel: 2 })
    .toBuffer();

  return { buffer: buf, perSheet, cols, rows };
}

// ═══════════════════════════════════════════════════════
// Serverless handler — supports 'qr-only' and 'sticker' modes
// ═══════════════════════════════════════════════════════
module.exports = async (req, res) => {
  if (!res.status) res.status = c => { res.statusCode = c; return res; };
  if (!res.json) res.json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
  if (!res.send) res.send = d => res.end(d);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Total-Items, X-Success-Count, X-Total-Sheets, X-Mode');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const ct = req.headers['content-type'] || '';
    let items, m, globalStartIndex = 0, sheetStartIndex = 0, isBatch = false;

    if (ct.includes('application/json')) {
      // Batch mode — JSON body with items array
      const body = await parseJSON(req);
      items = body.items || [];
      m = body.mode || 'sticker';
      globalStartIndex = body.globalStartIndex || 0;
      sheetStartIndex = body.sheetStartIndex || 0;
      isBatch = true;
    } else {
      // Legacy mode — multipart form data
      const { content, mode } = await parseMultipart(req);
      items = parseCSV(content);
      m = mode;
    }

    m = (m === 'sticker' || m === 'qr-only') ? m : 'sticker';
    const maxItems = isBatch ? (CONFIG.batchLimits[m] || 500) : CONFIG.limits[m];

    if (!items.length) return res.status(400).json({ error: 'CSV kosong atau hanya berisi header.' });
    if (items.length > maxItems) {
      return res.status(400).json({
        error: `Terlalu banyak data (${items.length}). Maks ${maxItems.toLocaleString('id')} ${isBatch ? 'per batch' : 'total'}.`
      });
    }

    const results = new Array(items.length);
    let successCount = 0;
    let totalSheets = 0;

    const zipChunks = [];
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('data', chunk => zipChunks.push(chunk));
    const done = new Promise((ok, fail) => { archive.on('end', ok); archive.on('error', fail); });

    if (m === 'qr-only') {
      // ══════════════════════════════════════════════════
      // QR Only — fast, no sharp, up to 20K items
      // ══════════════════════════════════════════════════
      const C = 100;
      for (let i = 0; i < items.length; i += C) {
        const batch = items.slice(i, i + C);
        const br = await Promise.all(batch.map(async (data, j) => {
          const idx = i + j;
          try {
            const buf = await QRCode.toBuffer(data, CONFIG.qrOnlyOptions);
            return { idx, buf, ok: true };
          } catch {
            return { idx, buf: null, ok: false };
          }
        }));
        for (const r of br) {
          results[r.idx] = { success: r.ok };
          if (r.ok) { successCount++; archive.append(r.buf, { name: `qr-${String(globalStartIndex + r.idx + 1).padStart(5, '0')}.png` }); }
        }
      }

    } else {
      // ══════════════════════════════════════════════════
      // Sticker mode — sharp composite + print sheets, up to 5K items
      // ══════════════════════════════════════════════════
      if (!sharp) sharp = require('sharp');

      let tpl;
      try { tpl = await sharp(CONFIG.stickerTemplate).toBuffer(); }
      catch { return res.status(500).json({ error: 'Sticker template (sticker.png) not found on server.' }); }

      // Calculate print sheet layout
      const ps = CONFIG.printSheet;
      const px = mm => Math.round(mm / 25.4 * ps.dpi);
      const sw = px(ps.stickerWidthMM), sh = px(ps.stickerHeightMM);
      const pw = px(ps.pageWidthMM), ph = px(ps.pageHeightMM);
      const mg = px(ps.marginMM), gp = px(ps.gapMM);
      const cols = Math.floor((pw - 2 * mg + gp) / (sw + gp));
      const rows = Math.floor((ph - 2 * mg + gp) / (sh + gp));
      const perSheet = cols * rows;

      const C = 50;
      let sheetNum = sheetStartIndex;

      // Process in sheet-sized batches for memory efficiency
      for (let bs = 0; bs < items.length; bs += perSheet) {
        const be = Math.min(bs + perSheet, items.length);
        const batch = items.slice(bs, be);
        const bufs = new Array(batch.length);

        // Generate stickers with limited concurrency
        for (let c = 0; c < batch.length; c += C) {
          const chunk = batch.slice(c, c + C);
          const cr = await Promise.all(chunk.map(async (data, j) => {
            const li = c + j, gi = bs + li;
            try {
              const buf = await generateQRSticker(data, tpl);
              return { li, gi, buf, ok: true };
            } catch {
              return { li, gi, buf: null, ok: false };
            }
          }));
          for (const r of cr) {
            results[r.gi] = { success: r.ok };
            bufs[r.li] = r.buf;
            if (r.ok) {
              successCount++;
              archive.append(r.buf, { name: `qr-${String(globalStartIndex + r.gi + 1).padStart(5, '0')}.png` });
            }
          }
        }

        // Generate print sheet from this batch
        const valid = bufs.filter(b => b !== null);
        if (valid.length) {
          try {
            const s = await generatePrintSheet(valid, 0);
            sheetNum++;
            totalSheets++;
            archive.append(s.buffer, { name: `print-sheets/sheet-${String(sheetNum).padStart(3, '0')}.png` });
          } catch { sheetNum++; totalSheets++; }
        }
        bufs.length = 0; // release for GC
      }
      tpl = null;
    }

    // Add manifest (skip in batch mode — client generates it)
    if (!isBatch) {
      const manifest = {
        generatedAt: new Date().toISOString(),
        mode: m,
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

      const csv = ['Index,Data,Filename,Status'];
      manifest.items.forEach(it => csv.push(`${it.index},"${it.data}",${it.filename},${it.status}`));
      archive.append(csv.join('\n'), { name: 'mapping.csv' });
    }

    archive.finalize();
    await done;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="qr-codes.zip"');
    res.setHeader('X-Total-Items', String(items.length));
    res.setHeader('X-Success-Count', String(successCount));
    res.setHeader('X-Total-Sheets', String(totalSheets));
    res.setHeader('X-Mode', m);
    return res.status(200).send(Buffer.concat(zipChunks));

  } catch (err) {
    console.error('Generate error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
};
