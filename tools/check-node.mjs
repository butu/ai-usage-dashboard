import {readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

function collectJavaScriptFiles(directory) {
    return readdirSync(directory, {withFileTypes: true})
        .sort((left, right) => left.name.localeCompare(right.name))
        .flatMap(entry => {
            const entryPath = path.join(directory, entry.name);

            if (entry.isDirectory())
                return collectJavaScriptFiles(entryPath);

            return entry.isFile() && entry.name.endsWith('.js') ? [entryPath] : [];
        });
}

const toolsDirectory = path.dirname(fileURLToPath(import.meta.url));
const collectorDirectory = path.resolve(toolsDirectory, '..', 'collector');
const files = collectJavaScriptFiles(collectorDirectory);
let failed = false;

for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], {stdio: 'inherit'});

    if (result.error) {
        console.error(`Unable to check ${file}: ${result.error.message}`);
        failed = true;
    } else if (result.status !== 0) {
        failed = true;
    }
}

if (failed)
    process.exitCode = 1;
