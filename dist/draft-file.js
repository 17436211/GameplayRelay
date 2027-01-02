import * as fs from 'node:fs';
import { basename, dirname, extname, join, parse, resolve, sep } from 'node:path';
import { REQUEST_BYTES } from "./limits.js";
import { RelayError } from "./model.js";
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
function unsafe(field) {
    const outside = field === '--out' ? 'Memory and all registered primary and evidence workspaces' : 'Memory';
    throw new RelayError('UNSAFE_PATH', `Use a regular .json file in an existing directory outside ${outside}. Links, devices and aliases are not allowed.`, { field });
}
function checkSize(bytes, field) {
    if (!Number.isSafeInteger(bytes) || bytes > REQUEST_BYTES)
        throw new RelayError('REQUEST_TOO_LARGE', 'Draft exceeds the JSON request limit.', { field, max_bytes: REQUEST_BYTES });
}
// Recognize an alternative store even when --store points elsewhere. Only
// inspect directory entries and markers, never open another project's files.
function memoryDirectory(dir) {
    if (stat(join(dir, 'memory.db')) || stat(join(dir, 'binding.json')) && stat(join(dir, 'CURRENT')))
        return true;
    const projects = join(dir, 'projects');
    if (!stat(projects)?.isDirectory())
        return false;
    const listing = fs.opendirSync(projects);
    try {
        for (let entry; (entry = listing.readSync());) {
            if (!entry.isDirectory())
                continue;
            const project = join(projects, entry.name);
            if (stat(join(project, 'binding.json')) || stat(join(project, 'memory.db')))
                return true;
        }
    }
    finally {
        listing.closeSync();
    }
    return false;
}
// Reject names with platform-dependent interpretation before normalization,
// including NT device namespaces, drive-relative paths and alternate streams.
function checkName(raw, field) {
    const windows = process.platform === 'win32';
    const local = windows ? raw.replace(/^[a-z]:(?=[\\/])/i, '') : raw;
    if (/^[\\/]{2}/.test(raw) || !windows && raw.includes('\\') || /[<>:"|?*\x00-\x1f]/.test(local) ||
        /[\\/]$/.test(raw) || extname(raw).toLowerCase() !== '.json')
        unsafe(field);
    for (const part of local.split(/[\\/]/)) {
        if (part === '.' || part === '..')
            continue;
        if (/[. ]$/.test(part) || /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part))
            unsafe(field);
    }
}
function location(root, raw, field, projects = []) {
    checkName(raw, field);
    const file = resolve(raw), parent = dirname(file);
    const identity = (entry) => entry.dev + ':' + entry.ino;
    const blocked = new Set([identity(fs.statSync(root, { bigint: true }))]);
    // Only output is restricted by workspace bindings. An offline workspace
    // cannot be an ancestor of an existing output parent.
    for (const project of projects)
        for (const { workspace } of [project, ...(project.evidence_workspaces ?? [])]) {
            const entry = fs.statSync(workspace, { bigint: true, throwIfNoEntry: false });
            if (entry)
                blocked.add(identity(entry));
        }
    // Walk the original spelling first, before realpath can hide junctions.
    // Directory identity also covers case variants, 8.3 names and bind aliases.
    let dir = parse(parent).root;
    for (const part of ['', ...parent.slice(dir.length).split(sep)]) {
        if (part)
            dir = join(dir, part);
        const entry = stat(dir);
        if (!entry?.isDirectory() || entry.isSymbolicLink() || blocked.has(identity(entry)))
            unsafe(field);
    }
    const real = fs.realpathSync.native(parent);
    for (dir = real;; dir = dirname(dir)) {
        if (blocked.has(identity(fs.statSync(dir, { bigint: true }))) || memoryDirectory(dir))
            unsafe(field);
        if (dirname(dir) === dir)
            break;
    }
    return join(real, basename(file));
}
function verifyOpen(fd, file, field) {
    const opened = fs.fstatSync(fd, { bigint: true }), named = stat(file);
    if (!opened.isFile() || opened.nlink !== 1n || !named?.isFile() || !same(opened, named))
        unsafe(field);
    return opened;
}
export function readDraftFile(root, input) {
    if (/^\s*[\[{]/.test(input) && !input.toLowerCase().endsWith('.json'))
        throw new RelayError('invalid_input', 'Pass a JSON file path, not a serialized value.', { field: '--input', format: 'inline_json' });
    const file = location(root, input, '--input'), before = stat(file);
    if (!before?.isFile() || before.nlink !== 1n)
        unsafe('--input');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const opened = verifyOpen(fd, file, '--input');
        if (!same(before, opened) || location(root, input, '--input') !== file)
            unsafe('--input');
        checkSize(Number(opened.size), '--input');
        // Bound the actual read even if the file is concurrently extended.
        const contents = Buffer.alloc(Number(opened.size));
        for (let pos = 0; pos < contents.length;) {
            const n = fs.readSync(fd, contents, pos, contents.length - pos, pos);
            if (!n)
                unsafe('--input');
            pos += n;
        }
        const after = verifyOpen(fd, file, '--input');
        if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs)
            unsafe('--input');
        return contents;
    }
    finally {
        fs.closeSync(fd);
    }
}
export function writeDraftFile(store, output, text) {
    checkSize(Buffer.byteLength(text), '--out');
    // Re-read active bindings before opening and before writing any bytes.
    // list() reads registry metadata, never another project's event database.
    const destination = () => location(store.root, output, '--out', store.list());
    const file = destination(), existing = stat(file);
    if (existing && (!existing.isFile() || existing.nlink !== 1n))
        unsafe('--out');
    if (existing)
        throw new RelayError('EEXIST', 'Draft output already exists. Choose a new file.', { field: '--out' });
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
        verifyOpen(fd, file, '--out');
        if (destination() !== file)
            unsafe('--out');
        fs.writeFileSync(fd, text, 'utf8');
        fs.fsyncSync(fd);
        return file;
    }
    catch (error) {
        // Only discard the file we created. Never delete a replacement.
        const entry = stat(file);
        if (entry?.isFile() && same(entry, fs.fstatSync(fd, { bigint: true })))
            fs.unlinkSync(file);
        throw error;
    }
    finally {
        fs.closeSync(fd);
    }
}
//# sourceMappingURL=draft-file.js.map