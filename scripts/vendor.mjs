/**
 * Copy the browser builds of our two frontend dependencies into public/vendor.
 *
 * The app is served as static assets with no bundler, so these files are
 * committed to the repository. Run `npm run vendor` after upgrading marked or
 * DOMPurify.
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vendorDir = join(root, 'public', 'vendor');

await mkdir(vendorDir, { recursive: true });
await copyFile(join(root, 'node_modules', 'marked', 'lib', 'marked.umd.js'), join(vendorDir, 'marked.umd.js'));
await copyFile(join(root, 'node_modules', 'dompurify', 'dist', 'purify.min.js'), join(vendorDir, 'purify.min.js'));

console.log('Vendored marked.umd.js and purify.min.js into public/vendor.');
