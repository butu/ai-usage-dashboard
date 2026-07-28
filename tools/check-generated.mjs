import fs from 'node:fs';
import {generateCatalog, outputPaths} from './gen-provider-catalog.mjs';

const generated = generateCatalog();
let stale = false;

for (const [format, expected] of Object.entries(generated)) {
    const actual = fs.existsSync(outputPaths[format])
        ? fs.readFileSync(outputPaths[format], 'utf8') : null;

    if (actual !== expected) {
        process.stderr.write(`Generated provider catalog is stale: ${outputPaths[format]}\n`);
        stale = true;
    }
}

if (stale)
    process.exitCode = 1;
