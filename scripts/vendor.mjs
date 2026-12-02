// node_modules の supabase-js（UMD版）を vendor/ にコピーする。
// CDN に頼らず、オフラインでも同じファイルを Service Worker から読めるようにするため。
import { copyFileSync, readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync('node_modules/@supabase/supabase-js/package.json', 'utf8'));
copyFileSync('node_modules/@supabase/supabase-js/dist/umd/supabase.js', 'vendor/supabase.js');
console.log(`vendor/supabase.js <- @supabase/supabase-js ${pkg.version}`);
