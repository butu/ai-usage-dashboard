// Guards lib/model/*.js against accidentally gaining a GJS/GNOME runtime
// dependency or a dependency on lib/runtime or lib/ui. lib/model must stay
// importable from plain Node (tests) as well as GJS (the extension), so it
// may only depend on other pure modules (e.g. the generated provider
// catalog).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const toolsDirectory = path.dirname(fileURLToPath(import.meta.url));
const modelDirectory = path.resolve(toolsDirectory, '..', 'lib', 'model');

const FORBIDDEN_PATTERNS = [
    /\bgi:\/\//,
    /\bresource:\/\/\//,
    /from\s+['"][^'"]*\/(lib\/)?runtime\/[^'"]*['"]/,
    /from\s+['"][^'"]*\/(lib\/)?ui\/[^'"]*['"]/,
    /require\(\s*['"][^'"]*\/(lib\/)?runtime\/[^'"]*['"]\s*\)/,
    /require\(\s*['"][^'"]*\/(lib\/)?ui\/[^'"]*['"]\s*\)/,
];

const files = fs.readdirSync(modelDirectory, {withFileTypes: true})
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.join(modelDirectory, entry.name))
    .sort();

let failed = false;

for (const file of files) {
    const contents = fs.readFileSync(file, 'utf8');
    const relativePath = path.relative(process.cwd(), file);

    for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(contents)) {
            console.error(`lib/model purity violation in ${relativePath}: matches ${pattern}`);
            failed = true;
        }
    }
}

if (failed)
    process.exitCode = 1;
