/**
 * Upload Kitaab branding icons to Cloudinary (ledger has no profile photos).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v2 as cloudinary } from 'cloudinary';
import { config } from '../src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htdocs = path.join(__dirname, '..', '..', 'htdocs');

cloudinary.config({
  cloud_name: config.cloudinary.cloudName,
  api_key: config.cloudinary.apiKey,
  api_secret: config.cloudinary.apiSecret,
  secure: true,
});

const assets = [
  'android-chrome-512x512.png',
  'android-chrome-192x192.png',
  'apple-touch-icon.png',
  'favicon-32x32.png',
  'favicon-16x16.png',
];

const urls = {};
for (const name of assets) {
  const full = path.join(htdocs, name);
  if (!fs.existsSync(full)) {
    console.warn('missing', name);
    continue;
  }
  const result = await cloudinary.uploader.upload(full, {
    folder: `${config.cloudinary.folder}/brand`,
    public_id: path.parse(name).name,
    overwrite: true,
    resource_type: 'image',
  });
  urls[name] = result.secure_url;
  console.log('OK', name, result.secure_url);
}

const out = path.join(__dirname, '..', '..', 'docs', 'cloudinary-brand-urls.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(urls, null, 2));
console.log('Wrote', out);
