import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { validatePath } from "./continuity.js";
export function fileHash(workspace, relative) {
    validatePath(relative);
    let cursor = path.resolve(workspace);
    // Refuse symlinks at every component, including workspace ancestors.
    const absolute = path.resolve(cursor, relative.replaceAll('\\', '/'));
    if (!absolute.startsWith(cursor + path.sep))
        throw Error('Path is outside workspace.');
    cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep)) {
        cursor = path.join(cursor, part);
        if (fs.lstatSync(cursor).isSymbolicLink())
            throw Error('Symlink baseline is not supported.');
    }
    const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.size > 8 * 1024 * 1024)
            throw Error('Baseline requires a regular file of at most 8 MiB.');
        const data = fs.readFileSync(fd), after = fs.fstatSync(fd);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
            throw Error('File changed while checking baseline.');
        return createHash('sha256').update(data).digest('hex');
    }
    finally {
        fs.closeSync(fd);
    }
}
export function checkBaseline(workspace, baseline) {
    if (baseline.sha256 === null)
        return { ...baseline, status: 'unknown', current_sha256: null };
    try {
        const current = fileHash(workspace, baseline.path);
        return { ...baseline, status: current === baseline.sha256 ? 'unchanged' : 'changed', current_sha256: current };
    }
    catch {
        return { ...baseline, status: 'unavailable', current_sha256: null };
    }
}
//# sourceMappingURL=code-baseline.js.map