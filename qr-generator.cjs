#!/usr/bin/env node

/**
 * QRWeaver Demo - Standalone QR Code Generator
 * 
 * Generate QR codes from CSV without database or external services
 * Usage: node demo-qr-generator.js input.csv [output-folder]
 */

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const sharp = require('sharp');

// Configuration
const CONFIG = {
  maxItems: 30000,
  outputFormat: 'png',
  stickerTemplate: path.join(__dirname, 'sticker.png'),
  // White rectangle region in sticker.png where QR code is placed
  qrPlacement: {
    centerX: 865,
    centerY: 369,
    size: 490  // QR code size with padding inside the 549x550 white area
  },
  qrOptions: {
    errorCorrectionLevel: 'M',
    type: 'image/png',
    quality: 0.92,
    margin: 1,
    color: {
      dark: '#000000',
      light: '#FFFFFF'
    },
    width: 490
  },
  // A3 print sheet layout (300 DPI)
  printSheet: {
    dpi: 300,
    pageWidthMM: 420,   // A3 landscape
    pageHeightMM: 297,
    marginMM: 10,
    gapMM: 2,
    stickerWidthMM: 20,
    stickerHeightMM: 12.5
  }
};

// Parse command line arguments
const args = process.argv.slice(2);
if (args.length === 0) {
  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║           QRWeaver Demo - Bulk QR Code Generator             ║
╚═══════════════════════════════════════════════════════════════╝

Usage:
  node demo-qr-generator.js <input.csv> [output-folder]

Arguments:
  input.csv       Path to CSV file (max 5000 rows)
  output-folder   Optional. Output folder (default: qr-output)

CSV Format:
  - One value per line (no headers required)
  - Each line will generate one QR code
  - Can be URLs, serial numbers, or any text

Example:
  node demo-qr-generator.js serial-numbers.csv ./qr-codes

Features:
  ✓ Process up to 5000 items
  ✓ QR codes placed on sticker template (sticker.png)
  ✓ A3 print sheets with sticker grid layout
  ✓ High quality PNG output
  ✓ No database required
  ✓ No external services
  ✓ Creates ZIP archive automatically

`);
  process.exit(0);
}

const inputFile = args[0];
const outputFolder = args[1] || 'qr-output';

// Validate input file
if (!fs.existsSync(inputFile)) {
  console.error(`❌ Error: Input file not found: ${inputFile}`);
  process.exit(1);
}

// Create output folder
if (!fs.existsSync(outputFolder)) {
  fs.mkdirSync(outputFolder, { recursive: true });
}

/**
 * Parse CSV file
 */
function parseCSV(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  
  // Auto-detect and skip header row if it looks like a header
  // Common headers: "SERIAL NUMBER", "URL", "DATA", "TEXT", "ID", etc.
  if (lines.length > 0) {
    const firstLine = lines[0].toUpperCase();
    const headerKeywords = [
      'SERIAL', 'NUMBER', 'URL', 'DATA', 'TEXT', 'ID', 
      'CODE', 'VALUE', 'ITEM', 'NAME', 'LINK'
    ];
    
    // Check if first line contains header keywords and no typical data patterns
    const looksLikeHeader = headerKeywords.some(keyword => firstLine.includes(keyword)) &&
                           !firstLine.match(/^[A-Z]{2,3}-\d/) && // Not like "SN-01-0000001"
                           !firstLine.startsWith('HTTP'); // Not a URL
    
    if (looksLikeHeader) {
      console.log(`   ℹ️  Detected header row: "${lines[0]}" - skipping it`);
      return lines.slice(1); // Skip first line
    }
  }
  
  return lines;
}

// Pre-load the sticker template into memory once
let stickerBuffer = null;
async function loadStickerTemplate() {
  if (!stickerBuffer) {
    if (!fs.existsSync(CONFIG.stickerTemplate)) {
      throw new Error(`Sticker template not found: ${CONFIG.stickerTemplate}`);
    }
    stickerBuffer = await sharp(CONFIG.stickerTemplate).toBuffer();
  }
  return stickerBuffer;
}

/**
 * Generate QR code and composite it onto the sticker template
 */
async function generateQRCode(data, index, outputPath) {
  try {
    const template = await loadStickerTemplate();
    const { centerX, centerY, size } = CONFIG.qrPlacement;

    // Generate QR code as a PNG buffer
    const qrBuffer = await QRCode.toBuffer(data, CONFIG.qrOptions);

    // Resize QR code to fit the placement area
    const qrResized = await sharp(qrBuffer)
      .resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .toBuffer();

    // Composite QR code onto sticker template
    const left = Math.round(centerX - size / 2);
    const top = Math.round(centerY - size / 2);

    await sharp(template)
      .composite([{ input: qrResized, left, top }])
      .png()
      .toFile(outputPath);

    return { success: true, index, data };
  } catch (error) {
    return { success: false, index, data, error: error.message };
  }
}

/**
 * Generate QR codes in batches
 */
async function generateBatch(items, startIndex, batchSize) {
  const batch = items.slice(startIndex, startIndex + batchSize);
  const promises = batch.map((item, i) => {
    const index = startIndex + i;
    const filename = `qr-${String(index + 1).padStart(5, '0')}.png`;
    const outputPath = path.join(outputFolder, filename);
    return generateQRCode(item, index + 1, outputPath);
  });
  
  return Promise.all(promises);
}

/**
 * Create manifest file
 */
function createManifest(items, results) {
  const manifest = {
    generatedAt: new Date().toISOString(),
    totalItems: items.length,
    successCount: results.filter(r => r.success).length,
    failedCount: results.filter(r => !r.success).length,
    items: items.map((data, index) => ({
      index: index + 1,
      data,
      filename: `qr-${String(index + 1).padStart(5, '0')}.png`,
      status: results[index].success ? 'success' : 'failed',
      error: results[index].error || null
    }))
  };
  
  const manifestPath = path.join(outputFolder, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  
  // Also create a simple CSV mapping
  const csvMapping = ['Index,Data,Filename,Status\n'];
  manifest.items.forEach(item => {
    csvMapping.push(`${item.index},"${item.data}",${item.filename},${item.status}\n`);
  });
  const csvPath = path.join(outputFolder, 'mapping.csv');
  fs.writeFileSync(csvPath, csvMapping.join(''));
  
  return manifest;
}

/**
 * Generate A3 print sheets with stickers arranged in a grid
 */
async function generatePrintSheets(itemCount) {
  const ps = CONFIG.printSheet;
  const mmToPx = (mm) => Math.round(mm / 25.4 * ps.dpi);

  // Sticker pixel dimensions from config (2cm × 1.25cm)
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

  // Center the grid on the page
  const gridW = cols * stickerW + (cols - 1) * gap;
  const gridH = rows * stickerH + (rows - 1) * gap;
  const offsetX = Math.round((pageW - gridW) / 2);
  const offsetY = Math.round((pageH - gridH) / 2);

  const totalSheets = Math.ceil(itemCount / perSheet);
  const sheetsFolder = path.join(outputFolder, 'print-sheets');
  if (!fs.existsSync(sheetsFolder)) {
    fs.mkdirSync(sheetsFolder, { recursive: true });
  }

  console.log(`   Layout: ${cols}×${rows} = ${perSheet} stickers/sheet, ${totalSheets} sheet(s)`);

  for (let s = 0; s < totalSheets; s++) {
    const composites = [];
    const startIdx = s * perSheet;
    const endIdx = Math.min(startIdx + perSheet, itemCount);

    for (let i = startIdx; i < endIdx; i++) {
      const pos = i - startIdx;
      const col = pos % cols;
      const row = Math.floor(pos / cols);
      const x = offsetX + col * (stickerW + gap);
      const y = offsetY + row * (stickerH + gap);

      const stickerFile = path.join(outputFolder, `qr-${String(i + 1).padStart(5, '0')}.png`);
      if (!fs.existsSync(stickerFile)) continue;

      const resized = await sharp(stickerFile)
        .resize(stickerW, stickerH, { fit: 'fill' })
        .toBuffer();

      composites.push({ input: resized, left: x, top: y });
    }

    const sheetPath = path.join(sheetsFolder, `sheet-${String(s + 1).padStart(3, '0')}.png`);
    await sharp({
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
      .toFile(sheetPath);

    process.stdout.write(`\r   Sheet ${s + 1}/${totalSheets} created`);
  }

  console.log('');
  return { totalSheets, perSheet, cols, rows, sheetsFolder };
}

/**
 * Create ZIP archive
 */
async function createZipArchive() {
  try {
    const archiver = require('archiver');
    const output = fs.createWriteStream(path.join(outputFolder, '../qr-codes.zip'));
    const archive = archiver('zip', { zlib: { level: 9 } });
    
    return new Promise((resolve, reject) => {
      output.on('close', () => {
        resolve(archive.pointer());
      });
      
      archive.on('error', (err) => {
        reject(err);
      });
      
      archive.pipe(output);
      archive.directory(outputFolder, false);
      archive.finalize();
    });
  } catch (error) {
    // If archiver is not installed, skip ZIP creation
    console.log('\n⚠️  ZIP archive creation skipped (install archiver: npm install archiver)');
    return null;
  }
}

/**
 * Format bytes to human readable
 */
function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

/**
 * Main execution
 */
async function main() {
  console.log('\n╔═══════════════════════════════════════════════════════════════╗');
  console.log('║           Expatify Custom - Bulk QR Code Generator            ║');
  console.log('╚═══════════════════════════════════════════════════════════════╝\n');
  
  // Parse CSV
  console.log('📄 Parsing CSV file...');
  const items = parseCSV(inputFile);
  console.log(`✓ Found ${items.length} items`);
  
  // Validate count
  if (items.length === 0) {
    console.error('❌ Error: CSV file is empty');
    process.exit(1);
  }
  
  if (items.length > CONFIG.maxItems) {
    console.error(`❌ Error: Too many items (${items.length}). Maximum is ${CONFIG.maxItems}`);
    console.log('   Consider splitting your CSV into smaller files');
    process.exit(1);
  }
  
  // Show preview
  console.log('\n📋 Preview (first 5 items):');
  items.slice(0, 5).forEach((item, i) => {
    console.log(`   ${i + 1}. ${item.substring(0, 50)}${item.length > 50 ? '...' : ''}`);
  });
  if (items.length > 5) {
    console.log(`   ... and ${items.length - 5} more\n`);
  }
  
  // Generate QR codes
  console.log(`🔄 Generating ${items.length} QR codes...\n`);
  const startTime = Date.now();
  
  const batchSize = 50; // Process 50 at a time
  const totalBatches = Math.ceil(items.length / batchSize);
  const results = [];
  
  for (let i = 0; i < totalBatches; i++) {
    const batchResults = await generateBatch(items, i * batchSize, batchSize);
    results.push(...batchResults);
    
    const progress = Math.round(((i + 1) / totalBatches) * 100);
    const currentItem = Math.min((i + 1) * batchSize, items.length);
    process.stdout.write(`\r   Progress: ${progress}% (${currentItem}/${items.length})`);
  }
  
  console.log('\n');
  
  const endTime = Date.now();
  const duration = ((endTime - startTime) / 1000).toFixed(2);
  
  // Create manifest
  console.log('📝 Creating manifest files...');
  const manifest = createManifest(items, results);

  // Generate A3 print sheets
  console.log('🖨️  Generating A3 print sheets...');
  const sheetInfo = await generatePrintSheets(items.length);
  
  // Calculate output size (including print-sheets subfolder)
  let totalSize = 0;
  function calcDirSize(dir) {
    const entries = fs.readdirSync(dir);
    entries.forEach(entry => {
      const full = path.join(dir, entry);
      const stats = fs.statSync(full);
      if (stats.isDirectory()) {
        calcDirSize(full);
      } else {
        totalSize += stats.size;
      }
    });
  }
  calcDirSize(outputFolder);
  
  // Create ZIP archive
  console.log('📦 Creating ZIP archive...');
  const zipSize = await createZipArchive();
  
  // Summary
  console.log('\n╔═══════════════════════════════════════════════════════════════╗');
  console.log('║                        Summary                                ║');
  console.log('╚═══════════════════════════════════════════════════════════════╝\n');
  console.log(`✓ Total items processed:  ${items.length}`);
  console.log(`✓ Successfully generated: ${manifest.successCount}`);
  if (manifest.failedCount > 0) {
    console.log(`✗ Failed:                 ${manifest.failedCount}`);
  }
  console.log(`✓ Processing time:        ${duration} seconds`);
  console.log(`✓ Average per QR code:    ${(duration / items.length).toFixed(3)} seconds`);
  console.log(`✓ Output folder:          ${outputFolder}`);
  console.log(`✓ Total size:             ${formatBytes(totalSize)}`);
  if (zipSize) {
    console.log(`✓ ZIP archive:            qr-codes.zip (${formatBytes(zipSize)})`);
  }
  
  console.log('\n📁 Output files:');
  console.log(`   • ${manifest.successCount} PNG files (qr-00001.png to qr-${String(items.length).padStart(5, '0')}.png)`);
  console.log('   • manifest.json (detailed generation report)');
  console.log('   • mapping.csv (index, data, filename mapping)');
  if (zipSize) {
    console.log('   • qr-codes.zip (all files compressed)');
  }
  console.log(`   • print-sheets/ (${sheetInfo.totalSheets} A3 sheet(s), ${sheetInfo.cols}×${sheetInfo.rows} per sheet)`);
  
  if (manifest.failedCount > 0) {
    console.log('\n⚠️  Some QR codes failed to generate. Check manifest.json for details.');
  } else {
    console.log('\n🎉 All QR codes generated successfully!');
  }
  
  console.log('');
}

// Run
main().catch(error => {
  console.error('\n❌ Fatal error:', error.message);
  process.exit(1);
});
