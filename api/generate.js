const QRCode = require('qrcode');
const archiver = require('archiver');

const CONFIG = {
  maxItems: 20000,
  qrOptions: {
    errorCorrectionLevel: 'M',
    type: 'image/png',
    quality: 0.92,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
    width: 300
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
      const raw = buffer.toString('binary');
      const parts = raw.split('--' + boundary).slice(1, -1);

      for (const part of parts) {
        const headerEnd = part.indexOf('\r\n\r\n');
        if (headerEnd === -1) continue;
        const headers = part.substring(0, headerEnd);
        const body = part.substring(headerEnd + 4).replace(/\r\n$/, '');

        if (headers.includes('name="file"')) {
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

module.exports = async (req, res) => {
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
  res.setHeader('Access-Control-Expose-Headers', 'X-Total-Items, X-Success-Count');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { content } = await parseMultipart(req);
    const items = parseCSV(content);

    if (items.length === 0) {
      return res.status(400).json({ error: 'CSV kosong atau hanya berisi header.' });
    }
    if (items.length > CONFIG.maxItems) {
      return res.status(400).json({ error: `Terlalu banyak data (${items.length}). Maks ${CONFIG.maxItems}.` });
    }

    // ── Generate QR codes directly (no sharp, no sticker template) ──
    // Same approach as qr-generator-only-qr-image-no-a3.cjs
    const results = new Array(items.length);
    let successCount = 0;
    const CONCURRENCY = 100;

    const zipChunks = [];
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('data', chunk => zipChunks.push(chunk));
    const archiveFinished = new Promise((resolve, reject) => {
      archive.on('end', resolve);
      archive.on('error', reject);
    });

    // Process in concurrent batches
    for (let i = 0; i < items.length; i += CONCURRENCY) {
      const chunk = items.slice(i, i + CONCURRENCY);
      const chunkResults = await Promise.all(
        chunk.map(async (data, j) => {
          const globalIdx = i + j;
          try {
            const buf = await QRCode.toBuffer(data, CONFIG.qrOptions);
            return { globalIdx, buf, success: true };
          } catch (err) {
            return { globalIdx, buf: null, success: false, error: err.message };
          }
        })
      );

      for (const r of chunkResults) {
        results[r.globalIdx] = { success: r.success };
        if (r.success) {
          successCount++;
          archive.append(r.buf, { name: `qr-${String(r.globalIdx + 1).padStart(5, '0')}.png` });
        }
      }
    }

    // Add manifest
    const manifest = {
      generatedAt: new Date().toISOString(),
      totalItems: items.length,
      successCount,
      failedCount: items.length - successCount,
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

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="qr-codes.zip"');
    res.setHeader('X-Total-Items', String(items.length));
    res.setHeader('X-Success-Count', String(successCount));

    return res.status(200).send(zipBuffer);

  } catch (err) {
    console.error('Generate error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
};
