const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { MAX_FILE_SIZE } = require('../config/constants');

const uploadDirectory = path.join(__dirname, '../../uploads');
const maxPhotoPixels = 50_000_000;
const maxPhotoSide = 1600;
const photoModulesWithoutMime = new Set([
  'BMP', 'DDS', 'DNG', 'DPX', 'EXR', 'FARBFELD', 'HDR', 'HEIC', 'ICON', 'JNX', 'MIFF',
  'PCX', 'PNM', 'PSD', 'QOI', 'RAS', 'SGI', 'TGA', 'TIFF', 'WBMP', 'XCF', 'XPM', 'XWD',
]);
let imageEngine;
let svgEngine;

class CadetPhotoError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function validateCadetPhotoSize(file) {
  if (!file?.buffer?.length) throw new CadetPhotoError('This image file is empty. Choose another photo.');
  if (file.buffer.length > MAX_FILE_SIZE.CADET_PHOTO) {
    throw new CadetPhotoError('Cadet photo exceeds the 2 MB limit. Choose a smaller image or resize it and try again.', 413);
  }
}

async function getImageEngine() {
  imageEngine ??= (async () => {
    const magick = await import('@imagemagick/magick-wasm');
    await magick.initializeImageMagick(await fs.readFile(require.resolve('@imagemagick/magick-wasm/magick.wasm')));
    magick.ResourceLimits.width = 16_000n;
    magick.ResourceLimits.height = 16_000n;
    magick.ResourceLimits.area = BigInt(maxPhotoPixels);
    magick.ResourceLimits.memory = 256n * 1024n * 1024n;
    magick.ResourceLimits.disk = 0n;
    const formats = new Set(magick.Magick.supportedFormats.filter((format) =>
      format.supportsReading && (format.mimeType?.startsWith('image/') || photoModulesWithoutMime.has(format.moduleFormat)),
    ).map(({ format }) => format));
    return { ...magick, formats };
  })().catch((error) => {
    imageEngine = undefined;
    throw error;
  });
  return imageEngine;
}

async function rasterizeSvg(buffer) {
  const source = buffer[0] === 0x1f && buffer[1] === 0x8b
    ? gunzipSync(buffer, { maxOutputLength: 16 * 1024 * 1024 })
    : buffer;
  svgEngine ??= (async () => {
    const svg = require('@resvg/resvg-wasm');
    await svg.initWasm(await fs.readFile(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
    return svg.Resvg;
  })().catch((error) => {
    svgEngine = undefined;
    throw error;
  });
  const Resvg = await svgEngine;
  let svg;
  try {
    const options = { background: 'white' };
    svg = new Resvg(source, options);
    const longestSide = Math.max(svg.width, svg.height);
    if (longestSide > maxPhotoSide) {
      svg.free();
      svg = null;
      svg = new Resvg(source, { ...options, fitTo: { mode: 'zoom', value: maxPhotoSide / longestSide } });
    }
    const rendered = svg.render();
    try { return Buffer.from(rendered.asPng()); } finally { rendered.free(); }
  } finally {
    svg?.free();
  }
}

async function renderCadetPhoto(file) {
  const { formats, ImageMagick, MagickReadSettings, MagickGeometry, MagickColors, MagickFormat } = await getImageEngine();
  const settings = new MagickReadSettings({ frameIndex: 0, frameCount: 1 });
  const render = (image) => {
    if (!formats.has(image.format)) throw new CadetPhotoError('Choose an image file for the cadet photo.');
    if (image.width * image.height > maxPhotoPixels) {
      throw new CadetPhotoError('The photo resolution is too large. Resize the image and try again.');
    }
    image.autoOrient();
    if (image.width > maxPhotoSide || image.height > maxPhotoSide) {
      image.resize(new MagickGeometry(maxPhotoSide, maxPhotoSide));
    }
    if (image.hasAlpha) image.colorAlpha(MagickColors.White);
    image.strip();
    image.quality = 88;
    return image.write(MagickFormat.Jpeg, (data) => Buffer.from(data));
  };

  const extension = path.extname(file.originalname || '').slice(1).toUpperCase();
  const isSvg = ['SVG', 'SVGZ'].includes(extension) || /<svg[\s>]/i.test(file.buffer.toString('utf8', 0, 4096));
  try {
    const buffer = isSvg ? await rasterizeSvg(file.buffer) : file.buffer;
    return ImageMagick.read(buffer, settings, render);
  } catch (error) {
    if (error instanceof CadetPhotoError) throw error;
    if (!isSvg && formats.has(extension)) {
      try {
        settings.format = extension;
        return ImageMagick.read(file.buffer, settings, render);
      } catch (fallbackError) {
        if (fallbackError instanceof CadetPhotoError) throw fallbackError;
      }
    }
    throw new CadetPhotoError('This photo could not be opened. Select another image or export it as JPG and try again.');
  }
}

async function normalizeCadetPhoto(file) {
  validateCadetPhotoSize(file);
  return renderCadetPhoto(file);
}

async function readCadetUploadPhoto(photoPath) {
  if (!photoPath) return null;
  const pathname = URL.canParse(photoPath, 'http://localhost')
    ? new URL(photoPath, 'http://localhost').pathname
    : '';
  const filename = /^\/uploads\/([a-z0-9_-]+\.[a-z0-9]+)$/i.exec(pathname)?.[1];
  if (!filename) return null;
  try {
    const buffer = await fs.readFile(path.join(uploadDirectory, filename));
    return { buffer, originalname: filename };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function withCadetPhoto(file, save) {
  if (!file) return save({});
  const jpeg = await normalizeCadetPhoto(file);
  const filename = `${randomUUID()}.jpg`;
  const destination = path.join(uploadDirectory, filename);
  const handle = await fs.open(destination, 'wx');
  try {
    try { await handle.writeFile(jpeg); } finally { await handle.close(); }
    return await save({
      photo_path: `/uploads/${filename}`,
      photo_data: null,
      photo_mime_type: 'image/jpeg',
      photo_name: file.originalname,
    });
  } catch (error) {
    await fs.rm(destination, { force: true }).catch((cleanupError) => {
      console.error('Failed to clean up unsubmitted cadet photo:', cleanupError);
    });
    throw error;
  }
}

module.exports = { CadetPhotoError, normalizeCadetPhoto, validateCadetPhotoSize, withCadetPhoto, readCadetUploadPhoto, renderCadetPhoto };
