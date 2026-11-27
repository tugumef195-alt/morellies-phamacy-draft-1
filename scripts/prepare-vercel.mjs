import { mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const copy = async (source, destination) => {
  const target = path.join(root, 'public', destination);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(root, source), target);
};

await Promise.all([
  copy('frontend/Morellies_Pharmacy.html', 'index.html'),
  copy('frontend/Morellies_Pharmacy.html', 'Morellies_Pharmacy.html'),
  copy('frontend/morellies-pharmacy-logo.png', 'morellies-pharmacy-logo.png'),
  copy('node_modules/dexie/dist/dexie.min.js', 'vendor/dexie.min.js'),
  copy('node_modules/chart.js/dist/chart.umd.js', 'vendor/chart.umd.js'),
  copy('node_modules/@fortawesome/fontawesome-free/css/all.min.css', 'vendor/fontawesome/css/all.min.css'),
  copy(
    'node_modules/@fortawesome/fontawesome-free/webfonts/fa-solid-900.woff2',
    'vendor/fontawesome/webfonts/fa-solid-900.woff2',
  ),
  copy(
    'node_modules/@fortawesome/fontawesome-free/webfonts/fa-regular-400.woff2',
    'vendor/fontawesome/webfonts/fa-regular-400.woff2',
  ),
  copy(
    'node_modules/@fortawesome/fontawesome-free/webfonts/fa-brands-400.woff2',
    'vendor/fontawesome/webfonts/fa-brands-400.woff2',
  ),
]);

console.log('Prepared Vercel static assets in public/.');
